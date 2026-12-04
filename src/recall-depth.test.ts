// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 连锁回忆纵深账本单测。
 *
 * 这套逻辑的关键不是"能不能算 +1"，而是**边界不许含糊**：
 *  - 第 3 跳照常返回（标记而非硬拒），第 4 跳才拒绝；
 *  - 条数逐层降档（3/2/2），否则 3 跳会变成 125 条；
 *  - 不认识的 fromId 按 1 跳算，不能成为绕开上限的后门；
 *  - 窗口过期后回第 0 层，否则昨天的链会劫持今天的提问。
 */
import { describe, expect, test } from "bun:test";
import { createDepthTracker, DEPTH_MAX, depthBlocked, depthMeta } from "./recall-depth";

describe("连锁回忆纵深", () => {
  test("不传 fromId = 第 0 层，limit 原样返回", () => {
    const t = createDepthTracker();
    expect(t.depthOf(undefined, 10, 5)).toEqual({ hop: 0, limit: 10, blocked: false });
    expect(t.depthOf(undefined, undefined, 5)).toEqual({ hop: 0, limit: 5, blocked: false });
  });

  test("从第 0 层命中出发 = 第 1 层，条数收窄到 3（调用方要 10 也只给 3）", () => {
    const t = createDepthTracker();
    t.mark(["a"], 0);
    expect(t.depthOf("a", undefined, 5)).toEqual({ hop: 1, limit: 3, blocked: false });
    expect(t.depthOf("a", 10, 5)).toEqual({ hop: 1, limit: 3, blocked: false });
    // 要比上限小则尊重调用方：只为收敛，不为凑数
    expect(t.depthOf("a", 1, 5)).toEqual({ hop: 1, limit: 1, blocked: false });
  });

  test("逐层递增 1→2→3；第 3 层照常可用，第 4 层才拒绝", () => {
    const t = createDepthTracker();
    t.mark(["a"], 0);
    const h1 = t.depthOf("a", undefined, 5);
    t.mark(["b"], h1.hop);
    const h2 = t.depthOf("b", undefined, 5);
    t.mark(["c"], h2.hop);
    const h3 = t.depthOf("c", undefined, 5);
    t.mark(["d"], h3.hop);

    expect([h1.hop, h2.hop, h3.hop]).toEqual([1, 2, 3]);
    expect([h1.limit, h2.limit, h3.limit]).toEqual([3, 2, 2]);
    // 第 3 跳不是错误：结果照常给，只是带 atDepthLimit（由 depthMeta 负责）
    expect(h3.blocked).toBe(false);
    expect(t.depthOf("d", undefined, 5)).toEqual({ hop: DEPTH_MAX, limit: 0, blocked: true });
  });

  test("不认识的 fromId 按一次深入算（hop 1），不能当成 hop 0 绕开上限", () => {
    const t = createDepthTracker();
    expect(t.depthOf("never-seen", undefined, 5)).toEqual({ hop: 1, limit: 3, blocked: false });
  });

  test("窗口过期后回到第 0 层（旧的链不许劫持新的提问）", () => {
    let clock = 1_000_000;
    const t = createDepthTracker(() => clock, 180_000);
    t.mark(["a"], DEPTH_MAX);
    expect(t.depthOf("a", undefined, 5).blocked).toBe(true);
    clock += 180_001;
    expect(t.depthOf("a", undefined, 5)).toEqual({ hop: 1, limit: 3, blocked: false });
  });

  test("不同 id 各自独立计数", () => {
    const t = createDepthTracker();
    t.mark(["a"], 2);
    t.mark(["b"], 0);
    expect(t.depthOf("a", undefined, 5).hop).toBe(3);
    expect(t.depthOf("b", undefined, 5).hop).toBe(1);
  });

  test("mark 忽略空 id（云端字段偶尔缺 id，不该污染账本）", () => {
    const t = createDepthTracker();
    t.mark(["", "x"], 1);
    expect(t.peek("")).toBeUndefined();
    expect(t.peek("x")).toBe(1);
  });

  test("depthMeta：0 层不加字段，1~2 层只回 hop，3 层带 atDepthLimit", () => {
    expect(depthMeta(0)).toEqual({});
    expect(depthMeta(1)).toEqual({ hop: 1 });
    expect(depthMeta(2)).toEqual({ hop: 2 });
    expect(depthMeta(3)).toMatchObject({ hop: 3, atDepthLimit: true });
    expect(String(depthMeta(3).depthNote)).toContain("最后一层");
  });

  test("depthBlocked 说清「没执行」而不是「出错了」", () => {
    const b = depthBlocked(DEPTH_MAX);
    expect(b).toMatchObject({ hop: 3, atDepthLimit: true });
    expect(String(b.depthNote)).toContain("没有执行新的深入");
  });
});
