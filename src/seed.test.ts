// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 默认约束播种单测。
 *
 * 为什么值得单独测：播种去重按「terms 集合与**任一条**已播种约束重合过半」判定，
 * **撞词多了会被静默判成"库里已有"而永不入库**，代码不报错、日志不响，
 * 只有数一下行数才看得出来。2026-12-04 加第 12 条（用户提的系统级长期约束）时
 * 就有这个风险 —— 现有 11 条已经占满了「检索/约束/写入/记录」这些高频词。
 *
 * ⚠️ 关键在**升级路径**而不是空库：判定只看库里已有的条目。空库时 12 条全是 missing，
 * 无论 terms 怎么写都能全播进去 —— 那种测试是绿的但什么都没守住。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { PersonalStore } from "./store";
import { writeMemory } from "./memory-write";
import { DEFAULT_CONSTRAINTS, DEFAULT_DOMAIN, seedDefaultConstraints } from "./seed";

const dir = mkdtempSync(join(tmpdir(), "xbb-seed-test-"));
const store = PersonalStore.open(join(dir, "seed.db"));
const db = store.db;

/** Windows 上 WAL 句柄有时晚一拍释放（EBUSY）。临时目录留在 tmp 无害，但不许清理失败冒充测试失败。 */
function cleanup(d: string) {
  try {
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 见上 */
  }
}

const countSystem = (s: PersonalStore) =>
  (s.db.prepare("SELECT COUNT(*) AS c FROM memories WHERE system = 1 AND deleted_at IS NULL").get() as { c: number }).c;

afterAll(() => {
  db.close();
  cleanup(dir);
});

describe("默认约束播种", () => {
  test("第 12 条的 terms 与其余各条零重合", () => {
    expect(DEFAULT_CONSTRAINTS.length).toBe(12);
    const last = DEFAULT_CONSTRAINTS[DEFAULT_CONSTRAINTS.length - 1]!;
    for (const c of DEFAULT_CONSTRAINTS.slice(0, -1)) {
      const shared = c.terms.filter((t) => last.terms.includes(t));
      // 零重合是刻意选的：与**同一条**撞 3 个（过半）就会被去重判定吞掉
      expect(shared).toEqual([]);
    }
  });

  test("第 12 条讲的是「先回忆 + 连锁 3 跳」，且把机制名写进正文", () => {
    const last = DEFAULT_CONSTRAINTS[DEFAULT_CONSTRAINTS.length - 1]!;
    expect(last.content).toContain("不可跳过");
    expect(last.content).toContain("3 跳");
    expect(last.content).toContain("fromId");
    expect(last.content).toContain("atDepthLimit");
  });

  test("升级路径：库里已有旧 11 条时，只补第 12 条（真实发版场景）", async () => {
    const d2 = mkdtempSync(join(tmpdir(), "xbb-seed-up-"));
    const s2 = PersonalStore.open(join(d2, "up.db"));
    try {
      // 模拟 0.4.64 及以前的库：只有前 11 条
      for (const c of DEFAULT_CONSTRAINTS.slice(0, 11)) {
        const r = await writeMemory(
          s2,
          { content: c.content, type: "procedure", kind: "constraint", domain: DEFAULT_DOMAIN, terms: c.terms, tags: ["小本本默认约束"], raw: true },
          { actor: "xiaobenben@engine" },
        );
        s2.db.prepare("UPDATE memories SET system = 1 WHERE id = ?").run(r.id);
      }
      expect(countSystem(s2)).toBe(11);

      // 一次真实启动：恰好补 1 条。若 terms 与某条旧约束撞了 3 个词，这里会是 0。
      expect(await seedDefaultConstraints(s2)).toBe(1);
      expect(countSystem(s2)).toBe(12);

      // 补进来的必须是第 12 条本身，而不是别的条目被重复计数
      const hit = s2.db
        .prepare("SELECT id FROM memories WHERE system = 1 AND content LIKE '%连锁最多 3 跳%' AND deleted_at IS NULL")
        .get();
      expect(hit).toBeTruthy();
    } finally {
      s2.db.close();
      cleanup(d2);
    }
  });

  test("空库一次播满 12 条，再播一次是 0 条（幂等）", async () => {
    expect(await seedDefaultConstraints(store)).toBe(12);
    expect(countSystem(store)).toBe(12);
    expect(await seedDefaultConstraints(store)).toBe(0);
  });
});
