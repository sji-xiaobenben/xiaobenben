// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 「这次启动要不要打开管理页」的判定 + 「首次安装」标记。
 *
 * 守的是两条用户能直接感知的行为（2026-11-30 定的）：
 *  ① 装完之后第一次启动，必须**看见**管理页 —— 否则装完什么都没发生；
 *  ② 开机自启拉起服务后，也要打开管理页 —— 否则过几天就忘了自己装过。
 *
 * 这两条都只在 `boot-open.ts` 里判定，所以这里测的就是那两条路径本身；
 * 变异点（把 `--on-boot` 当普通后台启动、把 firstBootAt 写成别的名字）都会让它们变红。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimFirstBoot, isFirstBoot, readOpenOnBootPref, shouldOpenAdminPage } from "./boot-open";

let dir = "";
const prevHome = process.env.XBB_HOME;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "xbb-boot-open-"));
  process.env.XBB_HOME = dir; // 隔离 config.json，绝不碰真实 ~/.xiaobenben
});

afterAll(() => {
  if (prevHome === undefined) delete process.env.XBB_HOME;
  else process.env.XBB_HOME = prevHome;
  rmSync(dir, { recursive: true, force: true });
});

describe("判定表：谁该看见管理页", () => {
  test("手动前台 serve：开（老行为不能退化）", () => {
    expect(shouldOpenAdminPage({})).toBe(true);
  });

  test("开机自启（--on-boot）：开", () => {
    expect(shouldOpenAdminPage({ onBoot: true, openOnBoot: "on" })).toBe(true);
  });

  test("用户把 openOnBoot 关了：自启不开，但手动 serve 照开", () => {
    expect(shouldOpenAdminPage({ onBoot: true, openOnBoot: "off" })).toBe(false);
    // 偏好只约束"开机那一刻"，不该顺手把手动启动也弄哑
    expect(shouldOpenAdminPage({ onBoot: false, openOnBoot: "off" })).toBe(true);
  });

  test("--no-open / --headless 一票否决（CI 与脚本不能被弹窗污染）", () => {
    expect(shouldOpenAdminPage({ noOpen: true, onBoot: true })).toBe(false);
    expect(shouldOpenAdminPage({ headless: true, onBoot: true })).toBe(false);
    expect(shouldOpenAdminPage({ headless: true, noOpen: true })).toBe(false);
  });
});

describe("首次安装：认领一次，之后永不算新装", () => {
  test("初始就是首次", () => {
    expect(isFirstBoot()).toBe(true);
  });

  test("认领后落地 firstBootAt，且再问就不是首次", () => {
    expect(claimFirstBoot(() => "2026-11-30T04:00:00.000Z")).toBe(true);
    expect(isFirstBoot()).toBe(false);
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { firstBootAt?: string };
    expect(cfg.firstBootAt).toBe("2026-11-30T04:00:00.000Z");
  });

  test("第二次认领返回 false，且标记不被覆盖", () => {
    expect(claimFirstBoot(() => "2027-01-01T00:00:00.000Z")).toBe(false);
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { firstBootAt?: string };
    expect(cfg.firstBootAt).toBe("2026-11-30T04:00:00.000Z");
  });

  test("偏好缺省是 on（装好就该看得见）", () => {
    expect(readOpenOnBootPref()).toBe("on");
  });
});
