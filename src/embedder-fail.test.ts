// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 向量通道**失败时的可诊断性** —— 这条测试守的是一个曾经真实存在的死代码：
 *
 *   const ok = await ensureModel(...);   // 返回的是 {status:"failed",reason} 对象
 *   if (!ok) { ... }                     // 对象永远为真 ⇒ 永远不进这个分支 ⇒ reason 全丢
 *
 * 现场后果（2026-11-30 真实客服）：内网部署的用户只看到一句「向量不可用，纯词法检索」，
 * 分不清是运行时坏了还是模型文件没摆对，只能来问。
 *
 * 判定方式：让模型取不到（fetch 打桩成离线），断言 `failReason` 里**必须**有原因。
 * 把 `m.status === "failed"` 改回 `!m`，这条立刻变红 —— 这就是它存在的意义。
 */
import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Embedder } from "./embedder";

const saved: Array<() => void> = [];
afterEach(() => {
  while (saved.length) saved.pop()!();
});

describe("Embedder 失败原因", () => {
  test("模型取不到 → status=failed 且 failReason 说明是模型（不是静默吞掉）", async () => {
    // 隔离的真实目录：XBB_HOME 决定 ORT 解压位置，测试绝不碰 ~/.xiaobenben
    const home = mkdtempSync(join(tmpdir(), "xbb-embed-home-"));
    const modelDir = mkdtempSync(join(tmpdir(), "xbb-embed-empty-"));
    const prevHome = process.env.XBB_HOME;
    const prevFetch = globalThis.fetch;
    process.env.XBB_HOME = home;
    // 打桩成「内网」：任何下载尝试都直接失败，且不会真的发出流量
    globalThis.fetch = (() => Promise.reject(new Error("offline: ENOTFOUND"))) as unknown as typeof fetch;
    saved.push(() => {
      globalThis.fetch = prevFetch;
      if (prevHome === undefined) delete process.env.XBB_HOME;
      else process.env.XBB_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
      rmSync(modelDir, { recursive: true, force: true });
    });

    const e = new Embedder();
    const ok = await e.load(modelDir);

    expect(ok).toBe(false);
    expect(e.status).toBe("failed");
    expect(e.failReason).not.toBeNull();
    expect(e.failReason!.startsWith("MODEL ")).toBe(true);
    // 诊断行要能报出目录，否则用户还得自己猜模型该放哪
    expect(e.modelDir).toBe(modelDir);
  }, 20_000);
});
