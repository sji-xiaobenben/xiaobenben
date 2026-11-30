// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 「这次启动要不要把管理页打开」的**唯一判定处**。
 *
 * ## 为什么单独一个模块
 *
 * 此前这件事散在 `index.ts` 的三个分支里，三处各自成说：
 *  · `serve` 里一句 `if (!noOpen) openInBrowser(url)`；
 *  · `detachedServeArgs` 里**硬补** `--no-open`（后台常驻一律安静）；
 *  · 双击图标那条路只发一条通知、不开页。
 *
 * 合起来的结果就是用户说的那两句话：**「装完了没看见任何东西」**和**「开机之后也没看见」**。
 * 判定集中到一处之后，"什么时候该开"变成一张真值表，能被单测钉住，也不会再被某个分支
 * 顺手改掉。
 *
 * ## 真值表（顺序即优先级）
 *
 * | 条件 | 开不开 | 为什么 |
 * |---|---|---|
 * | `--headless`（CI / 无显示） | 不开 | 那儿没有浏览器 |
 * | `--no-open`（调用方要求安静） | 不开 | 如 `xbb start` 已用通知代替、`--detach` 的脚本用法 |
 * | `--on-boot` 且用户关掉了 `openOnBoot` | 不开 | 用户的开关优先于默认值 |
 * | 其余 | **开** | 手动前台、安装后首次、登录自启 —— 人都在机器前 |
 *
 * ## "首次启动"的口径
 *
 * 真源是 `config.json` 的 `firstBootAt`：`serve` 起来后认领一次、写一次，之后永不算首次。
 * 刻意**不**用"启动项在不在""库里有没有数据"这类间接信号 —— 那些都会在老用户升级、
 * 用户清库、换机器这些场景下给出错误答案。写不进去也不阻断启动：代价只是下次再开一次页。
 */
import { readHomeConfig, writeHomeConfig } from "./home";

export interface OpenDecision {
  headless?: boolean;
  noOpen?: boolean;
  /** 这一次是系统登录项拉起来的（`serve --on-boot`） */
  onBoot?: boolean;
  /** 用户偏好；缺省按开 */
  openOnBoot?: "on" | "off";
}

export function shouldOpenAdminPage(o: OpenDecision): boolean {
  if (o.headless || o.noOpen) return false;
  if (o.onBoot && o.openOnBoot === "off") return false;
  return true;
}

/** 用户偏好。缺省 `on`：装好就该看得见，不想看的自己关。 */
export function readOpenOnBootPref(): "on" | "off" {
  return readHomeConfig()?.openOnBoot ?? "on";
}

/** 只读：这台机器是不是还从来没成功起过服务（"安装刚成功"的判据）。 */
export function isFirstBoot(): boolean {
  return !readHomeConfig()?.firstBootAt;
}

/**
 * 认领「第一次启动」：返回 true 表示这次就是，并立刻把标记写下。
 *
 * 调用方分工：`serve` 与双击入口都可以认领 —— 谁先到谁算。两个进程同时认领的窗口
 * 在真实世界里不存在（同一端口只能有一个 serve 在听），所以不需要文件锁。
 */
export function claimFirstBoot(now: () => string = () => new Date().toISOString()): boolean {
  if (!isFirstBoot()) return false;
  try {
    writeHomeConfig({ firstBootAt: now() }, "serve");
  } catch {
    // 配置写不进去不该让"第一次"变成一次启动失败；代价只是下次再开一次页
  }
  return true;
}
