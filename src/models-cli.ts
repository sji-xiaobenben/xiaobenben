// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * `xbb models` 的三件操作：体检（status）/ 离线导入（import）/ 打包带走（export）。
 *
 * 为什么需要它（2026-11-30 真实客服）：内网部署的用户把模型文件解压到了
 * `~/.xiaobenben/models/` **根下**，而引擎只认 `models/bge-small-zh-v1.5-int8/`；
 * 而且光有文件还不够，目录里缺 `.ok` 校验标记时引擎会当作「没有模型」去联网下载，
 * 内网必失败，最后静默降级成纯词法检索 —— 用户看到的只有「搜索好像变笨了」。
 * 让用户背这层目录规则和 `.ok` 是不合理的，所以给命令：他只需要说「模型在哪」。
 *
 * 三条纪律与 `models.ts` 一致：
 * - 永不 throw：所有失败都是带 code 的结果对象，调用方负责翻译成人话
 * - 校验通过才落盘：staging 目录 → 原子 rename，绝不留半截模型
 * - `.ok` 只有一种写法：`JSON.stringify(BGE_MANIFEST)`，否则运行时比不过就会重下
 */
import { mkdirSync, existsSync, readFileSync, readdirSync, statSync, copyFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { BGE_MANIFEST, defaultModelDir } from "./embedder";
import { sha256File, parseManifest, type ModelManifest } from "./models";

const OK_MARKER = ".ok";

export type ModelFileState = {
  name: string;
  present: boolean;
  size: number;
  /** 清单要求的大小（报错时要说「应该是多少」，不能让用户自己去查） */
  want: number;
  sizeOk: boolean;
  /** null = 没算（deep 关闭时省一次 24MB 哈希） */
  shaOk: boolean | null;
};

/**
 * `.ok` 的四种状态：
 * - absent  没有标记 → 引擎会去联网下载（内网必挂）
 * - ok      存在且与内置清单一致 → 运行时直接 cached
 * - corrupt 解析不了（手滑写成别的编码、或 BOM）→ 同样按需重下
 * - stale   是旧版清单（文件集/大小对不上）→ 会重下
 */
export type MarkerState = "absent" | "ok" | "corrupt" | "stale";

export type ModelsInspect = {
  dir: string;
  exists: boolean;
  files: ModelFileState[];
  marker: MarkerState;
  /** 全部文件尺寸对 + 标记 ok —— 运行时不会再碰网络 */
  ready: boolean;
};

/**
 * 体检。`deep` 默认 true：24MB 哈希约百毫秒，换来「文件是不是传坏了」这个答案。
 *
 * `manifest` 可注入是**为了测试**：真实清单要求 24MB 真文件，测试不可能带着它跑 CI。
 * 注入一份两个几十字节小文件的清单，导入/校验/标记三条逻辑就能被完整覆盖。
 */
export async function inspectModels(
  dir: string = defaultModelDir(),
  opts: { deep?: boolean; manifest?: ModelManifest } = {},
): Promise<ModelsInspect> {
  const deep = opts.deep ?? true;
  const manifest = opts.manifest ?? BGE_MANIFEST;
  const files: ModelFileState[] = [];
  for (const spec of manifest.files) {
    const p = join(dir, spec.name);
    const present = existsSync(p);
    const size = present ? safeSize(p) : 0;
    const sizeOk = present && size === spec.size;
    // 尺寸不对就别浪费时间算哈希了（传坏的典型症状是截断）
    const shaOk = !deep || !sizeOk ? null : (await safeSha(p)) === spec.sha256;
    files.push({ name: spec.name, present, size, want: spec.size, sizeOk, shaOk });
  }
  const marker = markerState(dir, manifest);
  return {
    dir,
    exists: existsSync(dir),
    files,
    marker,
    // 判定的是「引擎最终能不能用」，不是「现在满不满足全部缓存前置」：
    // 文件对、内容对，就算没有 `.ok` 也照样可用 —— `ensureModel` 会按内容认领并补写标记。
    // （sha 只在**明确不符**时否决；`null` = 没算，deep=false 的调用方不该被动降级结论）
    ready: files.every((f) => f.sizeOk && f.shaOk !== false),
  };
}

function safeSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

async function safeSha(p: string): Promise<string> {
  try {
    return await sha256File(p);
  } catch {
    return "";
  }
}

function markerState(dir: string, manifest: ModelManifest): MarkerState {
  const p = join(dir, OK_MARKER);
  if (!existsSync(p)) return "absent";
  let prev: ModelManifest | null = null;
  try {
    // 手工写的 .ok 最常见的坏法：记事本「另存为 UTF-8」带 BOM，
    // 而 JSON.parse 不认 BOM —— 那会让标记整个失效，用户却以为文件都在。
    prev = parseManifest(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return "corrupt";
  }
  if (prev === null) return "corrupt";
  if (JSON.stringify(prev) !== JSON.stringify(manifest)) return "stale";
  return "ok";
}

export type ImportErrorCode = "src-missing" | "file-missing" | "size-mismatch" | "sha-mismatch" | "exists" | "write-failed";

export type ModelsImportResult =
  | { ok: true; dir: string; from: string; layout: "flat" | "nested"; bytes: number; overwritten: boolean }
  | { ok: false; code: ImportErrorCode; path?: string; name?: string; got?: number; want?: number; detail?: string };

/**
 * 离线导入：把「手上那堆模型文件」摆成引擎认识的形状。
 *
 * 两种来源都认：
 *  - flat   目录里直接躺着 model_quantized.onnx / tokenizer.json（用户最常见的现场）
 *  - nested 目录下有 bge-small-zh-v1.5-int8/（从另一台机器整目录拷来的）
 *
 * 目标已可用且没给 force 时**拒绝覆盖**（别让人一激动把好的弄坏）；
 * 目标存在但不可用时直接修 —— 那种目录本来就不可用，覆盖只会变好。
 */
export async function importModels(
  src: string,
  opts: { dest?: string; force?: boolean; verifySha?: boolean; manifest?: ModelManifest } = {},
): Promise<ModelsImportResult> {
  const manifest = opts.manifest ?? BGE_MANIFEST;
  if (!existsSync(src)) return { ok: false, code: "src-missing", path: src };

  const nested = join(src, manifest.name);
  const layout: "flat" | "nested" = existsSync(nested) && safeIsDir(nested) ? "nested" : "flat";
  const from = layout === "nested" ? nested : src;

  // 先校验，后落盘 —— 校验不过时用户的源目录一个字节都不会被动
  let bytes = 0;
  for (const spec of manifest.files) {
    const p = join(from, spec.name);
    if (!existsSync(p)) return { ok: false, code: "file-missing", name: spec.name, path: from };
    const size = safeSize(p);
    if (size !== spec.size) return { ok: false, code: "size-mismatch", name: spec.name, got: size, want: spec.size };
    if (opts.verifySha ?? true) {
      const sha = await safeSha(p);
      if (sha !== spec.sha256) return { ok: false, code: "sha-mismatch", name: spec.name };
    }
    bytes += spec.size;
  }

  const dest = opts.dest ?? defaultModelDir();
  const overwritten = existsSync(dest);
  // 判「已可用」要**深校验**：只比尺寸的话，一个尺寸对但内容坏的目录会被当成好的，
  // 于是用户想修它反而被 exists 拦住，还得去学 --force。这里多算一次哈希换掉那个坑。
  if (overwritten && !opts.force && (await inspectModels(dest, { manifest })).ready) {
    return { ok: false, code: "exists", path: dest };
  }

  const staging = `${dest}.staging-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    mkdirSync(staging, { recursive: true });
    for (const spec of manifest.files) copyFileSync(join(from, spec.name), join(staging, spec.name));
    writeFileSync(join(staging, OK_MARKER), JSON.stringify(manifest));
    // Windows 的 rename 不覆盖已存在目录，先删再换（与 models.ts 同一做法）
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(staging, dest);
    return { ok: true, dir: dest, from, layout, bytes, overwritten };
  } catch (e) {
    return { ok: false, code: "write-failed", detail: e instanceof Error ? e.message : String(e) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function safeIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export type ModelsExportResult =
  | { ok: true; to: string; bytes: number }
  | { ok: false; code: "model-missing" | "dest-exists" | "write-failed"; path?: string; detail?: string };

/**
 * 打包带走：把**当前可用的模型目录**（含 `.ok`）原样复制出去，供拷进内网。
 *
 * 这是内网部署的正路：联网机器 `xbb models export D:\xb-models` → 拷过去
 * `xbb models import D:\xb-models`。比自己记三个文件名、自己造 `.ok` 可靠得多。
 */
export function exportModels(dest: string, src: string = defaultModelDir(), manifest: ModelManifest = BGE_MANIFEST): ModelsExportResult {
  if (!existsSync(join(src, OK_MARKER))) return { ok: false, code: "model-missing", path: src };
  // 只拒绝「非空目录」：允许用户给一个已存在但空的目标（资源管理器新建文件夹很自然）
  if (existsSync(dest) && !isEmptyDir(dest)) return { ok: false, code: "dest-exists", path: dest };
  try {
    mkdirSync(dest, { recursive: true });
    let bytes = 0;
    for (const spec of manifest.files) {
      const p = join(src, spec.name);
      if (!existsSync(p)) continue;
      copyFileSync(p, join(dest, spec.name));
      bytes += safeSize(p);
    }
    copyFileSync(join(src, OK_MARKER), join(dest, OK_MARKER));
    return { ok: true, to: dest, bytes };
  } catch (e) {
    return { ok: false, code: "write-failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

function isEmptyDir(p: string): boolean {
  try {
    return statSync(p).isDirectory() && readdirSync(p).length === 0;
  } catch {
    return false;
  }
}
