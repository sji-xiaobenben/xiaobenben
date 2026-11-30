// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * `xbb models` 单测 —— 内网离线导入那条路。
 *
 * 全部用**注入的小清单**（两个几十字节的假文件）跑：真实清单要求 24MB 真模型，
 * 而这里要验的是「摆位/校验/标记」三条逻辑，与文件多大无关。
 * 每个用例都对应 2026-11-30 那次真实客服里的一个现场（见各 test 名）。
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inspectModels, importModels, exportModels } from "./models-cli";
import type { ModelManifest } from "./models";

const A = Buffer.from("onnx-weights-placeholder::".repeat(16));
const B = Buffer.from("tokenizer-vocab-placeholder::".repeat(8));
const sha = (b: Buffer) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

const MANIFEST: ModelManifest = {
  name: "test-model-int8",
  version: "1",
  files: [
    { name: "model_quantized.onnx", sha256: sha(A), size: A.length, urls: ["https://example.invalid/a"] },
    { name: "tokenizer.json", sha256: sha(B), size: B.length, urls: ["https://example.invalid/b"] },
  ],
};

let root = "";
let dest = "";
const p = (...parts: string[]) => join(root, ...parts);

function writePair(dir: string, opts: { a?: Buffer; b?: Buffer } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "model_quantized.onnx"), opts.a ?? A);
  writeFileSync(join(dir, "tokenizer.json"), opts.b ?? B);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xbb-models-cli-"));
  dest = p("models", MANIFEST.name);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("inspectModels", () => {
  test("目录不存在：exists=false、marker=absent、ready=false", async () => {
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.exists).toBe(false);
    expect(r.marker).toBe("absent");
    expect(r.ready).toBe(false);
    expect(r.files.every((f) => !f.present)).toBe(true);
    // 报错要用得上：缺失时也要能说出「本该多大」
    expect(r.files[0]!.want).toBe(A.length);
  });

  test("文件齐 + .ok 正确 → ready，sha 也算过了", async () => {
    writePair(dest);
    writeFileSync(join(dest, ".ok"), JSON.stringify(MANIFEST));
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.marker).toBe("ok");
    expect(r.ready).toBe(true);
    expect(r.files.every((f) => f.shaOk === true)).toBe(true);
  });

  test("文件齐但 .ok 缺失 → 仍然可用（引擎会按内容认领，别让标记卡住用户）", async () => {
    writePair(dest);
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.marker).toBe("absent");
    expect(r.files.every((f) => f.sizeOk)).toBe(true);
    expect(r.ready).toBe(true);
  });

  test(".ok 带 BOM（记事本另存为 UTF-8）→ 标记判 corrupt，但不否决可用性", async () => {
    writePair(dest);
    writeFileSync(join(dest, ".ok"), "\uFEFF" + JSON.stringify(MANIFEST));
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.marker).toBe("corrupt");
    expect(r.ready).toBe(true);
  });

  test(".ok 是别的清单 → 标记判 stale，文件内容对就照样可用", async () => {
    writePair(dest);
    writeFileSync(join(dest, ".ok"), JSON.stringify({ ...MANIFEST, version: "0" }));
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.marker).toBe("stale");
    expect(r.ready).toBe(true);
  });

  test("尺寸对但内容被改过 → shaOk=false，不算 ready", async () => {
    writePair(dest, { a: Buffer.alloc(A.length, 7) });
    writeFileSync(join(dest, ".ok"), JSON.stringify(MANIFEST));
    const r = await inspectModels(dest, { manifest: MANIFEST });
    expect(r.files[0]!.sizeOk).toBe(true);
    expect(r.files[0]!.shaOk).toBe(false);
    expect(r.ready).toBe(false);
  });

  test("deep=false 不读内容（省一次哈希），但仍能靠尺寸 + 标记判可用", async () => {
    writePair(dest);
    writeFileSync(join(dest, ".ok"), JSON.stringify(MANIFEST));
    const r = await inspectModels(dest, { manifest: MANIFEST, deep: false });
    expect(r.files.every((f) => f.shaOk === null)).toBe(true);
    expect(r.ready).toBe(true);
  });
});

describe("importModels", () => {
  test("平铺来源（用户现场）：摆到 <dest>/ 并写入可用的 .ok", async () => {
    const src = p("downloads");
    writePair(src);
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.layout).toBe("flat");
    expect(r.dir).toBe(dest);
    expect(existsSync(join(dest, "model_quantized.onnx"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dest, ".ok"), "utf8"))).toEqual(MANIFEST as unknown as object);
    expect((await inspectModels(dest, { manifest: MANIFEST })).ready).toBe(true);
  });

  test("整目录来源（含 <name>/ 子目录）：自动下钻，不当成缺文件", async () => {
    const src = p("usb", "models");
    writePair(join(src, MANIFEST.name));
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.layout).toBe("nested");
    expect((await inspectModels(dest, { manifest: MANIFEST })).ready).toBe(true);
  });

  test("源目录不存在 → src-missing", async () => {
    const r = await importModels(p("nope"), { dest, manifest: MANIFEST });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("src-missing");
  });

  test("少一个文件 → file-missing 且指出是哪个", async () => {
    const src = p("partial");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "model_quantized.onnx"), A);
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("file-missing");
    expect(r.name).toBe("tokenizer.json");
  });

  test("尺寸不对（下错模型/截断）→ size-mismatch 且给出应有字节数", async () => {
    const src = p("wrongsize");
    writePair(src, { a: Buffer.from("tiny") });
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("size-mismatch");
    expect(r.got).toBe(4);
    expect(r.want).toBe(A.length);
  });

  test("尺寸对内容坏（传输损坏）→ sha-mismatch，且**坚决不落盘**", async () => {
    const src = p("corrupt");
    writePair(src, { b: Buffer.alloc(B.length, 9) });
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("sha-mismatch");
    expect(existsSync(dest)).toBe(false); // 校验不过 = 目标目录一个字节都没写
  });

  test("目标已可用且没给 --force → 拒绝覆盖（不能一激动把好的弄坏）", async () => {
    const src = p("src");
    writePair(src);
    expect((await importModels(src, { dest, manifest: MANIFEST })).ok).toBe(true);
    const again = await importModels(src, { dest, manifest: MANIFEST });
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.code).toBe("exists");
  });

  test("目标已可用 + --force → 覆盖成功，且 overwritten=true", async () => {
    const src = p("src");
    writePair(src);
    await importModels(src, { dest, manifest: MANIFEST });
    const r = await importModels(src, { dest, manifest: MANIFEST, force: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.overwritten).toBe(true);
  });

  test("目标存在但不可用（半截目录）→ 直接修，不需要 --force", async () => {
    const src = p("src");
    writePair(src);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "model_quantized.onnx"), Buffer.from("junk"));
    const r = await importModels(src, { dest, manifest: MANIFEST });
    expect(r.ok).toBe(true);
    expect((await inspectModels(dest, { manifest: MANIFEST })).ready).toBe(true);
    // 半截目录里的垃圾文件应该被整目录换掉，而不是残留在里面
    expect(statSync(join(dest, "model_quantized.onnx")).size).toBe(A.length);
  });
});

describe("exportModels", () => {
  test("导出→导入闭环：搬过去的目录能直接变成可用模型", async () => {
    const src = p("src");
    writePair(src);
    await importModels(src, { dest, manifest: MANIFEST });

    const out = p("usb-out");
    const e = exportModels(out, dest, MANIFEST);
    expect(e.ok).toBe(true);
    expect(existsSync(join(out, ".ok"))).toBe(true);

    const dest2 = join(p("other-machine"), MANIFEST.name);
    const r = await importModels(out, { dest: dest2, manifest: MANIFEST });
    expect(r.ok).toBe(true);
    expect((await inspectModels(dest2, { manifest: MANIFEST })).ready).toBe(true);
  });

  test("源目录没有 .ok → model-missing（没模型的机器不该假装导出成功）", () => {
    const e = exportModels(p("out"), p("empty-src"), MANIFEST);
    expect(e.ok).toBe(false);
    if (e.ok) return;
    expect(e.code).toBe("model-missing");
  });

  test("目标目录非空 → dest-exists（不往里混文件）", async () => {
    const src = p("src");
    writePair(src);
    await importModels(src, { dest, manifest: MANIFEST });
    const out = p("busy");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "keep-me.txt"), "x");
    const e = exportModels(out, dest, MANIFEST);
    expect(e.ok).toBe(false);
    if (e.ok) return;
    expect(e.code).toBe("dest-exists");
  });
});
