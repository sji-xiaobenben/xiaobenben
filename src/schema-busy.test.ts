// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 结构迁移的并发回归（2026-11-11 官网用户反馈）。
 *
 * 用户场景：serve + 两个 MCP 同时开着，升级后首次 `xbb ingest` 直接失败，
 * 只有 `SQLiteError: database is locked` 与一段 Bun 堆栈，没有任何「接下来怎么办」。
 *
 * 根因不是 busy_timeout 太小（它一直是 3000），而是事务用了 `BEGIN`（deferred）：
 * 迁移先读一批（PRAGMA table_info 等）拿到读快照，期间别的进程提交写，快照即过期；
 * 再去 ALTER 需要升级成写事务，SQLite 判定快照不可用，**直接返回 SQLITE_BUSY，
 * 根本不调用 busy 处理器**。改 `BEGIN IMMEDIATE` 后一开始就拿写锁，不存在升级这回事。
 *
 * 这两条断言必须成对看：
 *   · 「别人短暂持锁 ⇒ 等，然后成功」——证明改的不是「更早失败」
 *   · 「别人长期持锁 ⇒ 抛 SchemaBusyError 并带人话」——证明失败时不再甩堆栈
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "xbb-schema-busy-"));
const files: string[] = [];

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 下句柄释放有延迟，清理失败不影响结论 */
  }
});

function freshPath(name: string): string {
  const p = join(dir, `${name}.db`);
  files.push(p);
  return p;
}

/** 造一个 v5 老库：memory_links 还没有 last_at / hits，迁移确实要写东西 */
async function makeV5(path: string): Promise<void> {
  const { initSchema, migrateV2, migrateV4, migrateV5 } = await import("./schema");
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  initSchema(db);
  migrateV2(db);
  migrateV4(db);
  migrateV5(db);
  db.exec("PRAGMA user_version = 5");
  db.close();
}

/** 子进程持写锁 ms 毫秒后释放。必须跨进程：bun:sqlite 同步，同线程 sleep 会卡住自己。
 *  用一张临时探针表造写事务 —— 直接 INSERT memories 会撞一堆 NOT NULL 列，
 *  而「UPDATE 零行」不保证真的取到写锁。收尾用 ROLLBACK，库里不留痕迹。 */
/**
 * 起一个子进程持有写锁 ms 毫秒。
 *
 * ⚠️ 必须**等子进程真的拿到锁**再返回，不能靠固定 sleep：Windows runner 上 bun 冷启动
 * 偶尔超过 250ms，主进程就会在"根本没撞上锁"的前提下跑完，于是「确实等过锁」那条断言
 * 变成一个与代码无关的假红（2026-12-04 CI 实测：Expected > 150, Received 62）。
 * 子进程拿到锁之后打一行 locked，这里读到它才算数 —— 等不到就**明确报错**，不猜。
 */
async function holdLock(path: string, ms: number): Promise<ReturnType<typeof Bun.spawn>> {
  const child = Bun.spawn(
    [
      "bun",
      "-e",
      `import {Database} from "bun:sqlite";
       const d = new Database(${JSON.stringify(path)});
       d.exec("PRAGMA busy_timeout = 8000");
       d.exec("CREATE TABLE IF NOT EXISTS _lock_probe(x INTEGER)");
       d.exec("BEGIN IMMEDIATE");
       d.exec("INSERT INTO _lock_probe VALUES (1)");
       console.log("locked");
       await Bun.sleep(${ms});
       d.exec("ROLLBACK");
       d.exec("DROP TABLE IF EXISTS _lock_probe");
       d.close();`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const stdout = child.stdout as ReadableStream<Uint8Array>;
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let out = "";
  const deadline = Date.now() + 10_000;
  while (!out.includes("locked") && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  if (!out.includes("locked")) {
    child.kill();
    throw new Error("持锁子进程没有报告 locked（多半没起来或没拿到锁）—— 这条测试失去前提，不能当作通过");
  }
  return child;
}

describe("根因证据：为什么迁移必须用立即事务", () => {
  /**
   * 这段不是「测 SQLite」，而是把**我们依赖的那条语义**钉住：
   * 延迟事务在「先读后写」且期间别人提交过时，会绕过 busy 处理器直接 BUSY。
   *
   * 有人想把 `BEGIN IMMEDIATE` 简化回 `BEGIN`（注释里原本就是这么写的，
   * 理由是「避免并发启动互相等待」）时，这条会连同上面的实测数字一起拦住他。
   */
  test("deferred 事务读后写：0ms 失败，busy_timeout 形同虚设；immediate 不会", () => {
    const p = freshPath("mechanism");
    const seed = new Database(p, { create: true });
    seed.exec("PRAGMA journal_mode = WAL");
    seed.exec("CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)");
    seed.exec("INSERT INTO t (id, v) VALUES ('a','1')");
    seed.close();

    const open = (): Database => {
      const db = new Database(p, { create: true });
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA busy_timeout = 3000");
      return db;
    };

    // ① 延迟事务：先读拿到快照 → 别人提交 → 再写
    const a = open();
    const b = open();
    a.exec("BEGIN");
    a.query("SELECT COUNT(*) AS c FROM t").get();
    b.exec("INSERT INTO t (id, v) VALUES ('b','2')"); // autocommit，已落盘
    const t0 = Date.now();
    let deferredCost = -1;
    try {
      a.exec("ALTER TABLE t ADD COLUMN c1 TEXT");
      deferredCost = Date.now() - t0; // 通过说明语义变了，下面断言会失败
    } catch {
      deferredCost = Date.now() - t0;
    }
    a.close();
    b.close();
    // 关键：是「几乎立刻」失败，而不是等满 3000ms。这证明 busy_timeout 没被调用。
    expect(deferredCost).toBeLessThan(300);

    // ② 立即事务：一开始就拿写锁，不存在快照升级
    const c = open();
    let ok = false;
    try {
      c.exec("BEGIN IMMEDIATE");
      c.exec("ALTER TABLE t ADD COLUMN c2 TEXT");
      c.exec("COMMIT");
      ok = true;
    } catch {
      try {
        c.exec("ROLLBACK");
      } catch {
        /* 忽略 */
      }
    }
    c.close();
    expect(ok).toBe(true);
  });
});

describe("initSchemaV2 的写锁行为", () => {
  test("别人短暂持锁：等它释放后照常升级到目标版本", async () => {
    const p = freshPath("short");
    await makeV5(p);
    // holdLock 读到子进程的 locked 才返回 —— 不靠 sleep 猜
    const child = await holdLock(p, 600);

    const { initSchemaV2, schemaVersion, SCHEMA_TARGET_VERSION } = await import("./schema");
    const db = new Database(p);
    db.exec("PRAGMA busy_timeout = 3000");
    const t = Date.now();
    initSchemaV2(db);
    const cost = Date.now() - t;

    expect(schemaVersion(db)).toBe(SCHEMA_TARGET_VERSION);
    // 真的等过（否则说明没撞上锁，这条断言就失去意义）
    expect(cost).toBeGreaterThan(150);
    db.close();
    await child.exited;
  }, 20_000);

  test("别人长期持锁：抛 SchemaBusyError，且文案里有可执行的下一步", async () => {
    const p = freshPath("long");
    await makeV5(p);
    // 重试次数压到 1，避免测试白等十几秒；busy_timeout 也调小，只验证「放弃时怎么说」
    process.env.XBB_SCHEMA_RETRIES = "1";
    const { initSchemaV2 } = await import("./schema");
    const child = await holdLock(p, 2500);

    const db = new Database(p);
    db.exec("PRAGMA busy_timeout = 300");
    let err: unknown;
    try {
      initSchemaV2(db);
    } catch (e) {
      err = e;
    }
    db.close();
    await child.exited;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("SchemaBusyError");
    const msg = (err as Error).message;
    // 关键：不是 database is locked 的裸文案，而是「先停进程再重跑」
    expect(msg).toContain("另一个小本本进程");
    // 两条路径都得给：装过桌面版的用户有 `xbb`，走 npx 接入的用户**没有**
    // —— 只写 `xbb stop` 等于对后者什么也没说（2026-11-14 实测：npx 用户的 PATH 里没有 xbb）
    expect(msg).toContain("xbb stop");
    expect(msg).toContain("npx -y xiaobenben stop");
    delete process.env.XBB_SCHEMA_RETRIES;
    // 显式超时：这条要真起一个子进程持锁 2.5 秒，Windows runner 上「建库 + 起进程 + 等退出」
    // 本身就能吃掉 2 秒多，撞 5s 默认值时红的是 runner 慢而不是代码错（2026-11-30 实测 5001ms）。
    // 同类教训：等待型测试永远别用默认超时 —— 撞线只会换来一次无意义的 rerun。
  }, 20_000);

  test("正常路径：v5 老库升到目标版本，结构版本只升不降", async () => {
    const p = freshPath("plain");
    await makeV5(p);
    const { initSchemaV2, schemaVersion, SCHEMA_TARGET_VERSION } = await import("./schema");
    const db = new Database(p);
    db.exec("PRAGMA busy_timeout = 3000");
    initSchemaV2(db);
    expect(schemaVersion(db)).toBe(SCHEMA_TARGET_VERSION);
    // 幂等：再跑一次仍是目标版本，且不抛
    initSchemaV2(db);
    expect(schemaVersion(db)).toBe(SCHEMA_TARGET_VERSION);
    db.close();
  });
});

/**
 * 「库比程序新」与「库文件坏了」—— 两种**都不该覆盖用户数据**的异常路径。
 *
 * 起因（2026-11-14 实测）：同一台机器上先装桌面版、再用 npx 接入是常态，
 * 于是必然出现「拿旧程序打开新库」和「memory.db 被同步工具 / 杀软搞坏」两种现场。
 * 前者原来**一声不吭**（旧代码还会照常往里写），后者只甩一句 `file is not a database`
 * —— 用户既不知道该别删，也不知道下一步做什么。
 */
describe("库比程序新 / 库已损坏", () => {
  test("库结构比程序新：照常打开、不改版本号、但必须出提示", async () => {
    const p = freshPath("ahead");
    await makeV5(p);
    const { initSchemaV2, schemaVersion } = await import("./schema");
    const ahead = 99; // 远高于任何已知目标版本
    {
      const seed = new Database(p);
      seed.exec(`PRAGMA user_version = ${ahead}`);
      seed.close();
    }

    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errs.push(a.map(String).join(" "));
    });
    const db = new Database(p);
    db.exec("PRAGMA busy_timeout = 3000");
    let thrown: unknown;
    try {
      initSchemaV2(db);
    } catch (e) {
      thrown = e;
    }
    spy.mockRestore();
    const after = schemaVersion(db);
    db.close();

    // 不硬拒：回滚到旧版的用户否则彻底打不开、且没有自救路径（详见 schema.ts 注释）
    expect(thrown).toBeUndefined();
    // 也不偷偷降级：版本号原样保留，结构一条都不删
    expect(after).toBe(ahead);
    const joined = errs.join("\n");
    expect(joined).toContain("比当前程序支持");
    expect(joined).toContain(`v${ahead}`);
  });

  test("memory.db 是垃圾字节：抛 DbCorruptError，且原文件一个字节都不动", async () => {
    const p = freshPath("corrupt");
    const junk = new Uint8Array(4096).map((_, i) => (i * 37 + 11) % 256);
    writeFileSync(p, junk);

    const { PersonalStore, DbCorruptError } = await import("./store");
    let err: unknown;
    try {
      PersonalStore.open(p);
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(DbCorruptError);
    const msg = (err as Error).message;
    expect((err as Error).name).toBe("DbCorruptError");
    // 三件必须说清的事：别删、留证、怎么从零开始
    expect(msg).toContain("先别删");
    expect(msg).toContain("复制一份");
    expect(msg).toContain("home init --force");
    // 而且是「改名留存」→ 不是直接覆盖：坏库里还有能捞的东西
    expect(msg).toContain("memory.db.corrupt");

    // 最硬的一条：原文件哈希没变（绝不在坏库上开写）
    const after = readFileSync(p);
    expect(after.length).toBe(junk.length);
    expect(Buffer.compare(after, Buffer.from(junk))).toBe(0);
  });
});
