// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 连锁回忆的纵深账本（2026-12-04）。
 *
 * 规则是「广度不限、横切 3 入口、纵深 3 跳」。这里面唯一不能交给 AI 的是**层数**：
 * 它跨工具、跨轮次数不清自己在第几层，但它准确知道另一件事——「我是看到 A 才去查 B 的」。
 * 所以深度从「谁带出来的」推出来（fromId → 上一条命中的 hop + 1），不由次数累加。
 *
 * 四条设计约束：
 *  1. **只记在进程内**：这是"这一次思考链"的上下文。持久化会让第二天的第一句提问
 *     莫名从第 3 层开始 —— 把一个会话内的结构变成了跨会话的诅咒。
 *  2. **窗口 3 分钟**：更早的 fromId 已经不在同一条链上，按第 0 层起算。
 *  3. **降档而不是均分**：1 跳 3 条、2~3 跳 2 条。按 5 条/跳算，3 跳最坏 125 条，
 *     那是把「收敛」做成了「另一种爆发」；降档后最坏 5+3+2+2 = 12 条。
 *  4. **标记而不硬拒**：第 3 跳的结果照常返回，只是带 atDepthLimit；只有「从第 3 跳
 *     再往下」才真的不执行。需要记忆的时候拿不到，比多查一次伤害大。
 *
 * 不认识的 fromId 按 hop 1 算（不是 0）：它确实是"从某条记忆追出来的"，只是那条不在
 * 窗口内。若按 0 算，随便编一个 id 就能无限绕开上限。
 */

export const DEPTH_MAX = 3;
export const DEPTH_WINDOW_MS = 180_000;
/** hop → 本次最多返回几条（hop 0 用调用方自己的 limit） */
export const DEPTH_LIMIT: Record<number, number> = { 1: 3, 2: 2, 3: 2 };

export interface DepthStep {
  hop: number;
  limit: number;
  /** 起点已在顶层：本次一律不执行新的深入（软拒绝，不报错） */
  blocked: boolean;
}

export interface DepthTracker {
  /** @param dflt 该工具的默认条数（不传 limit 时用它） */
  depthOf: (fromId: string | undefined, limit: number | undefined, dflt: number) => DepthStep;
  /** 把本轮命中的 id 记成第 hop 层，供下一跳查 */
  mark: (ids: readonly string[], hop: number) => void;
  /** 排障/测试用：某条 id 现在记在第几层（过期即 undefined） */
  peek: (id: string) => number | undefined;
}

export function createDepthTracker(now: () => number = Date.now, windowMs = DEPTH_WINDOW_MS): DepthTracker {
  const seen = new Map<string, { hop: number; at: number }>();
  /** 惰性清理即可：调用频率是"每次检索一次"，不值得起定时器 */
  const prune = () => {
    const cut = now() - windowMs;
    for (const [id, v] of seen) if (v.at < cut) seen.delete(id);
  };
  return {
    depthOf(fromId, limit, dflt) {
      if (!fromId) return { hop: 0, limit: limit ?? dflt, blocked: false };
      prune();
      const base = seen.get(fromId)?.hop ?? 0;
      if (base >= DEPTH_MAX) return { hop: DEPTH_MAX, limit: 0, blocked: true };
      const hop = base + 1;
      const cap = DEPTH_LIMIT[hop] ?? dflt;
      return { hop, limit: Math.min(limit ?? cap, cap), blocked: false };
    },
    mark(ids, hop) {
      const at = now();
      for (const id of ids) if (id) seen.set(id, { hop, at });
    },
    peek(id) {
      prune();
      return seen.get(id)?.hop;
    },
  };
}

/**
 * 纵深附加字段：hop 0（直接疑问）不加任何噪音，只有真的深入才带。
 * 文案是给 AI 读的（MCP 响应），按 i18n 判据不进双语字典。
 */
export function depthMeta(hop: number): Record<string, unknown> {
  if (hop === 0) return {};
  if (hop < DEPTH_MAX) return { hop };
  return {
    hop,
    atDepthLimit: true,
    depthNote: `已到第 ${DEPTH_MAX} 跳纵深上限（这部分是最后一层，可以照常用）：不要再从本批条目继续深入，基于已有结果作答。`,
  };
}

/** 第 4 跳的软拒绝：不是错误，是"到此为止"。 */
export function depthBlocked(hop: number): Record<string, unknown> {
  return {
    hop,
    atDepthLimit: true,
    depthNote: `已达 ${DEPTH_MAX} 跳纵深上限，本次没有执行新的深入。请基于已经拿到的结果作答；确实还没有就如实说没记到。`,
  };
}
