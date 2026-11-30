// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 小本本 web 管理后台（serve 模式）
 * 零依赖：HTML 内嵌字符串 + Bun.serve API 路由
 * 功能：列表 / 搜索 / 查看 / 编辑 / 删除（软删除墓碑）
 */
/**
 * 管理后台（浅色暖调）。
 * 适配点（全部注释在案）：
 *  1. id INTEGER→UUIDv7 字符串（memories；secrets 保留 INTEGER——占位符格式兼容存量文案）
 *  2. recorded_at→created_at（SELECT 别名保持前端字段名不变；purge 时间窗改 ISO）
 *  3. FTS：触发器自动同步 → 删手动 ftsDelete/ftsInsert（防双写）
 *  4. 软删除双列：deleted_at + status='forgotten'（触发器据 status 同步 FTS）
 *  5. 存活过滤补 status!='forgotten'（双保险）
 *  6. 增量端点（memories、sessions、secrets 系列）仍并存于 serve.ts，本文件接管 / 与 /api/*
 */
import type { Database } from "bun:sqlite";
import { ORG_PERSONAL } from "../schema";
import { payloadHash } from "@xbb/core";
import type { PersonalStore } from "../store";
import { searchMemory } from "../memory-search";
import { localNow } from "../memory-write";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
// 产品元数据单一来源（此前此处硬编码 VERSION = "0.2.0"，与 build-meta 漂移）
import { PRODUCT_NAME, PRODUCT_EN, VERSION, OFFICIAL_SITE } from "../build-meta";
import { distillHint } from "./distill";
import { dict, currentLang, refreshLang, applyLangPreference, normalizeLang } from "../i18n";
import type { Lang } from "../i18n";
// 语言偏好写配置文件、不写库：换库不该换语言。写入失败（配置损坏且备份不成）会抛
// ConfigCorruptError，那里面的 message 已经是完整人话，可以原样交给页面。
import { writeHomeConfig, ConfigCorruptError } from "../home";

type AnyDb = Database;

// ── FTS 同步（外部内容表必须手动维护索引） ──

function ftsDelete(db: AnyDb, id: number, content: string) {
  db.prepare(
    "INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', ?, ?)"
  ).run(id, content);
}
function ftsInsert(db: AnyDb, id: number, content: string) {
  db.prepare("INSERT INTO memories_fts (rowid, content) VALUES (?, ?)").run(id, content);
}

// ── API 处理 ──

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readBody(req: Request): Promise<any> {
  try { return await req.json(); } catch { return {}; }
}

/** 本机来源白名单：Host 防 DNS rebinding（恶意域名解析到 127.0.0.1 伪装同源），
 *  Origin 防 CSRF（恶意网页跨站 POST；浏览器对同源 POST 会带 Origin=本机来源，curl 不带）。
 *  将来若支持 --host 局域网访问，必须配套开机一次性令牌鉴权，仅放开绑定不够。 */
/** 回环主机名（端口无关——serve 支持 PORT 覆盖冒烟；过去写死 17630，已适配） */
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function localGuard(req: Request): Response | null {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const hostName = host.replace(/:\d+$/, "");
  if (!LOOPBACK_NAMES.has(hostName)) {
    return new Response(JSON.stringify({ error: "forbidden host" }), { status: 403, headers: { "content-type": "application/json" } });
  }
  const origin = req.headers.get("origin");
  if (origin) {
    const o = origin.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "").replace(/:\d+$/, "");
    if (!LOOPBACK_NAMES.has(o)) {
      return new Response(JSON.stringify({ error: "forbidden origin" }), { status: 403, headers: { "content-type": "application/json" } });
    }
  }
  return null;
}

export async function handleServe(store: PersonalStore, req: Request): Promise<Response> {
  const db = store.db;
  const guard = localGuard(req);
  if (guard) return guard;
  // 语言跟着配置文件走。两条路径都会改到它：用户在另一个终端敲 `xbb lang en`，
  // 或者刚点了本页右上角的开关。`dict()` 默认是进程内缓存的（CLI 每个命令一个新进程，
  // 缓存本来也命中不了第二次），只有长期驻留的 serve 需要这次比对 —— 没变化时只是一次 stat。
  refreshLang();
  const url = new URL(req.url);
  const p = url.pathname;
  // 这些串会原样进 toast / 预览区，所以是**给用户看的话**，不是错误码。
  const api = dict().admin.api;

  // 页面文案要在**请求时**求值：`xbb lang` 改过之后不重启服务，刷新就该是新语言。
  if (p === "/" || p === "/ui" || p === "/index.html") return new Response(adminHtml(), { headers: { "content-type": "text/html; charset=utf-8" } });

  // GET /api/list —— 最近记忆（分页 + kind 类型筛选 + session 会话检索）
  if (p === "/api/list") {
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
    const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);
    const kind = url.searchParams.get("kind") ?? "all";
    const KINDS = ["memory", "directive", "habit", "constraint"];
    const kindOn = KINDS.includes(kind);
    const session = (url.searchParams.get("session") ?? "").trim();
    const where = session
      ? "m.session_id = ?"
      : kindOn ? "m.kind = ?" : "1=1";
    const params = session ? [session] : kindOn ? [kind] : [];
    const rows = db.prepare(`
      SELECT m.id, m.kind, m.type, m.dscope, m.domain, m.starts_at, m.expires_at, m.status, m.system, m.similar_sessions, m.hit_count, m.superseded_by,
             m.session_id, m.content, m.tags, m.entities, m.occurred_at, m.created_at AS recorded_at, m.device_id,
             d.name AS device
      FROM memories m LEFT JOIN devices d ON d.id = m.device_id
      WHERE m.deleted_at IS NULL AND m.status != 'forgotten' AND ${where}
      ORDER BY ${session ? "m.created_at ASC" : "COALESCE(m.occurred_at, m.created_at) DESC"}
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as any[];
    const total = (db.prepare(
      `SELECT COUNT(*) AS c FROM memories m WHERE m.deleted_at IS NULL AND m.status != 'forgotten' AND ${where}`
    ).get(...params) as any).c;
    return json({ total, items: rows.map(prettyRow), session });
  }

  // GET /api/search —— 词群检索（空格分词）
  if (p === "/api/search") {
    const q = (url.searchParams.get("q") ?? "").trim();
    if (!q) return json({ hits: [], tokensUsed: 0 });
    const terms = q.split(/\s+/).filter(Boolean);
    const r = searchMemory(db, { terms, limit: 20 });
    return json({ hits: r.hits, tokensUsed: r.tokensUsed, relatedTags: r.relatedTags });
  }

  // GET /api/get —— 单条 + 链接全景
  if (p === "/api/get") {
    const id = String(url.searchParams.get("id") ?? "");
    const row = db.prepare(`
      SELECT m.*, d.name AS device FROM memories m LEFT JOIN devices d ON d.id = m.device_id
      WHERE m.id = ? AND m.deleted_at IS NULL
    `).get(id) as any;
    if (!row) return json({ error: "not found" }, 404);
    const terms = db.prepare("SELECT term, source FROM memory_terms WHERE memory_id = ?").all(id) as any[];
    const linksOut = db.prepare(`
      SELECT l.to_id AS id, l.relation, l.eff AS weight, l.hits, m.content
      FROM memory_links_eff l JOIN memories m ON m.id = l.to_id
      WHERE l.from_id = ?
      ORDER BY l.eff DESC
    `).all(id) as any[];
    const linksIn = db.prepare(`
      SELECT l.from_id AS id, l.relation, l.eff AS weight, l.hits, m.content
      FROM memory_links_eff l JOIN memories m ON m.id = l.from_id
      WHERE l.to_id = ?
      ORDER BY l.eff DESC
    `).all(id) as any[];
    const { resolveChain } = await import("../memory-search");
    const { getRelated } = await import("../memory-tools");
    // 整条链都返回（含旁支）；只有异常长链才会被 limit 裁，此时把真实条数一并交给页面，
    // 免得管理员把「看到的最早那条」当成这条记忆的起点。
    const chainRes = resolveChain(db, id);
    return json({
      memory: prettyRow(row), terms, linksOut, linksIn,
      chain: chainRes.links.filter((l) => l.id !== id), // 延续链（不含自身；链头 current=true）
      chainTotal: chainRes.total,                      // 真实条数（含链头）
      chainTruncated: chainRes.truncated,
      related: getRelated(db, id),                            // 赫布邻居（有效权重 ÷ √度）
    });
  }

  // POST /api/update —— 编辑内容（同步 FTS + content_hash）
  // POST /api/lang —— 从页面右上角切界面语言。写的是**配置文件**（跟着程序目录走），不是库：
  // 换库不该换语言，同一台机器上两份数据用两种语言也没有意义。
  // 这条接口存在的唯一理由是「不会敲命令的用户也得能切」。
  if (p === "/api/lang" && req.method === "POST") {
    const body = await readBody(req);
    // 用 normalizeLang 而不是 isLang：`en-US` 这种也放行，跟 `xbb lang` 的宽容度保持一致。
    const target = normalizeLang(String(body.lang ?? ""));
    if (!target) return json({ error: api.badLang }, 400);
    // 旧结论必须在写盘**之前**取：写完之后再读，缓存还是旧的能读到旧值，
    // 但万一缓存已被别处清过，就会读到新值、误判成"没变化"、托盘不重建。
    const before = currentLang();
    try {
      writeHomeConfig({ lang: target }, "web.lang");
    } catch (e) {
      // 配置损坏且连备份都做不成时 home.ts 会**拒绝写入**（绝不拿原内容冒险），
      // 它的 message 已经是完整人话，直接给页面显示。
      if (e instanceof ConfigCorruptError) return json({ error: e.message }, 500);
      throw e;
    }
    // **写完自己失效一次缓存**，别指望下一请求靠 mtime 察觉：
    // 从 `en` 切到 `zh` 字节数一模一样，如果这次写和上一次落在同一毫秒里，
    // `configKey()` 分辨不出来 —— 用户点「中文」，页面重载后还是英文。
    // （CI 的 Windows 上真红过一次，本地因为机器快慢不同恰好没撞上。）
    //
    // 用 `applyLangPreference` 而不是裸 `resetLangCache`：语言真变了还要
    // **通知系统托盘重建子进程** —— 菜单只在 spawn 时下发一次，不重建就还是旧文案。
    applyLangPreference(before);
    return json({ ok: true, lang: target });
  }

  if (p === "/api/update" && req.method === "POST") {
    const body = await readBody(req);
    const id = String(body.id ?? "");
    const content = String(body.content ?? "").trim();
    if (!id || !content) return json({ error: "id and content required" }, 400);
    const old = db.prepare("SELECT content FROM memories WHERE id = ? AND deleted_at IS NULL").get(id) as any;
    if (!old) return json({ error: "not found" }, 404);
    const hash = createHash("sha256").update(content).digest("hex");
    const dup = db.prepare("SELECT id FROM memories WHERE content_hash = ? AND id != ? AND deleted_at IS NULL").get(hash, id) as any;
    if (dup) return json({ error: api.dupContent(dup.id) }, 409);
    // FTS 由触发器 AFTER UPDATE OF content 自动同步（手动维护已删）
    db.prepare("UPDATE memories SET content = ?, content_hash = ?, updated_at = ? WHERE id = ?").run(content, hash, new Date().toISOString(), id);
    // 审计纪律：管理台编辑也落哈希链（payload 只记 id，零内容）
    await store.appendEvent({ orgId: ORG_PERSONAL, actor: "admin-ui", type: "memory.update", payloadHash: await payloadHash({ id }) });
    // 向量重嵌（fire-and-forget：旧向量对应旧文案，不更新会语义漂移）
    void (async () => {
      try {
        const { embedder, VEC_MODEL } = await import("../embedder");
        if ((await embedder.load()) !== true) return;
        const vec = await embedder.embed(content);
        if (vec) db.prepare("UPDATE memories SET embedding = ?, vec_model = ? WHERE id = ?").run(Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), VEC_MODEL, id);
      } catch { /* 双降级：模型故障不影响编辑 */ }
    })();
    return json({ ok: true });
  }

  // POST /api/delete —— 软删除（墓碑）+ FTS 清理；system=1 默认约束受引擎保护不可删
  if (p === "/api/delete" && req.method === "POST") {
    const body = await readBody(req);
    const id = String(body.id ?? "");
    const old = db.prepare("SELECT content, system FROM memories WHERE id = ? AND deleted_at IS NULL").get(id) as any;
    if (!old) return json({ error: "not found" }, 404);
    if (old.system) return json({ error: api.systemProtected }, 403);
    // 双列同步：deleted_at + status（触发器据 status 同步 FTS）
    const nowIsoDel = new Date().toISOString();
    db.prepare("UPDATE memories SET deleted_at = ?, status = 'forgotten', updated_at = ? WHERE id = ?").run(nowIsoDel, nowIsoDel, id);
    // 审计纪律：墓碑事件与 store.forget 同构（可审计）
    await store.appendEvent({ orgId: ORG_PERSONAL, actor: "admin-ui", type: "memory.forget", payloadHash: await payloadHash({ id }) });
    return json({ ok: true });
  }

  // ── 批量物理删除（后台专属危险操作；MCP 层无此能力，AI 永远够不到）──
  // system=1 默认约束一律豁免（引擎保护，删除后下次启动也会重播种）

  function purgeWhere(mode: string, body: any): { where: string; params: any[]; desc: string } | null {
    if (mode === "session") {
      const s = String(body.sessionId ?? "").trim();
      if (!s) return null;
      return { where: "session_id = ?", params: [s], desc: api.purgeDescSession(s) };
    }
    if (mode === "time") {
      const from = String(body.from ?? ""), to = String(body.to ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
      return { where: "created_at >= ? AND created_at <= ?", params: [from + "T00:00:00", to + "T23:59:59"], desc: api.purgeDescTime(from, to) };
    }
    if (mode === "domain") {
      const d = String(body.domain ?? "").trim();
      if (!d) return null;
      return { where: "domain = ?", params: [d], desc: api.purgeDescDomain(d) };
    }
    if (mode === "hits") {
      const n = Number(body.maxHits);
      if (!Number.isInteger(n) || n < 0) return null;
      return { where: "COALESCE(hit_count, 0) <= ?", params: [n], desc: api.purgeDescHits(n) };
    }
    if (mode === "all") return { where: "1=1", params: [], desc: api.purgeDescAll };
    return null;
  }

  // POST /api/purge/preview —— 预览：只统计和抽样，不动任何数据
  if (p === "/api/purge/preview" && req.method === "POST") {
    const body = await readBody(req);
    const w = purgeWhere(String(body.mode ?? ""), body);
    if (!w) return json({ error: api.badParams }, 400);
    const total = (db.prepare(
      `SELECT COUNT(*) AS c FROM memories WHERE deleted_at IS NULL AND system = 0 AND ${w.where}`
    ).get(...w.params) as any).c;
    const sample = db.prepare(
      `SELECT id, content, created_at AS recorded_at, session_id, COALESCE(hit_count, 0) AS hit_count
       FROM memories WHERE deleted_at IS NULL AND system = 0 AND ${w.where} ORDER BY created_at LIMIT 10`
    ).all(...w.params) as any[];
    return json({ total, sample, desc: w.desc });
  }

  // POST /api/purge —— 执行物理删除：含 terms/links/entity 卫星表 + FTS 索引 + 孤儿实体清理
  if (p === "/api/purge" && req.method === "POST") {
    const body = await readBody(req);
    if (body.confirm !== "DELETE") return json({ error: api.noConfirm }, 400);
    const w = purgeWhere(String(body.mode ?? ""), body);
    if (!w) return json({ error: api.badParams }, 400);
    // 通行词跟着界面语言走：写死中文的话，英文界面会要求用户键入一句中文。
    // 词在 `html` 段而不是 `api` 段，因为它同时是页面上那个 input 的 placeholder。
    const word = dict().admin.html.purgeTypeWord;
    if (w.where === "1=1" && String(body.typeText ?? "").trim() !== word)
      return json({ error: api.purgeTypeMismatch(word) }, 400);
    const rows = db.prepare(
      `SELECT id, content FROM memories WHERE deleted_at IS NULL AND system = 0 AND ${w.where}`
    ).all(...w.params) as any[];
    if (!rows.length) return json({ ok: true, deleted: 0 });
    // FTS 清理由 AFTER DELETE 触发器接管
    db.prepare(`DELETE FROM memory_terms WHERE memory_id IN (SELECT id FROM memories WHERE system = 0 AND ${w.where})`).run(...w.params);
    db.prepare(`DELETE FROM memory_entity WHERE memory_id IN (SELECT id FROM memories WHERE system = 0 AND ${w.where})`).run(...w.params);
    db.prepare(`DELETE FROM memory_links WHERE from_id IN (SELECT id FROM memories WHERE system = 0 AND ${w.where}) OR to_id IN (SELECT id FROM memories WHERE system = 0 AND ${w.where})`).run(...w.params, ...w.params);
    db.prepare(`DELETE FROM memories WHERE deleted_at IS NULL AND system = 0 AND ${w.where}`).run(...w.params);
    db.prepare("DELETE FROM entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM memory_entity)").run();
    return json({ ok: true, deleted: rows.length, desc: w.desc });
  }

  // GET /api/vault —— 密钥保险箱列表（值掩码展示 + 引用计数）
  if (p === "/api/vault") {
    const rows = db.prepare(`
      SELECT s.id, s.value, s.label, s.created_at, s.updated_at,
             (SELECT COUNT(*) FROM memories m
              WHERE m.deleted_at IS NULL AND instr(m.content, '[[xbb_secret_id:' || s.id || ']]') > 0) AS refs
      FROM secrets s ORDER BY s.id
    `).all() as any[];
    return json({
      total: rows.length,
      items: rows.map((r) => ({
        id: r.id, label: r.label ?? null, refs: r.refs,
        created_at: r.created_at, updated_at: r.updated_at,
        mask: String(r.value).length <= 4 ? "••••" : String(r.value).slice(0, 1) + "••••" + String(r.value).slice(-1),
      })),
    });
  }

  // POST /api/vault/update —— 编辑凭据值（改密）或用途标签
  if (p === "/api/vault/update" && req.method === "POST") {
    const { id, value, label } = await readBody(req);
    const sid = Number(id);
    if (!sid) return json({ error: api.idRequired }, 400);
    const row = db.prepare("SELECT id FROM secrets WHERE id = ?").get(sid) as any;
    if (!row) return json({ error: api.vaultMissing }, 404);
    if (typeof value === "string" && value.trim()) {
      db.prepare("UPDATE secrets SET value = ?, value_hash = ?, updated_at = datetime('now','localtime') WHERE id = ?")
        .run(value.trim(), createHash("sha256").update(value.trim()).digest("hex"), sid);
    }
    if (typeof label === "string") {
      db.prepare("UPDATE secrets SET label = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(label.trim() || null, sid);
    }
    return json({ ok: true });
  }

  // POST /api/vault/delete —— 删除箱条目（悬空编号在页面上显示为"已失效"）
  if (p === "/api/vault/delete" && req.method === "POST") {
    const { id } = await readBody(req);
    const sid = Number(id);
    if (!sid) return json({ error: api.idRequired }, 400);
    db.prepare("DELETE FROM secrets WHERE id = ?").run(sid);
    return json({ ok: true });
  }

  // GET /api/home —— 数据位置：管理页顶部常驻展示，用户永远能在 GUI 里看见库在哪
  if (p === "/api/home") {
    const H = await import("../home");
    const { dir, source } = H.resolveDataDirWithSource();
    const presence = H.dbPresence();
    const modelPath = H.modelsDir();
    let counts: { memories: number; episodes: number; events: number } | null = null;
    try {
      // 只读、只数 3 张表：不给管理页开第二条写路径。
      // 用 readRowCounts 而不是 readDbCounts —— 后者带 integrity_check，会逐页校验整库
      // （110MB 实测冷 7.0 秒 / 热 1.5 秒），这正是「打开页面列表先空白几秒」的真凶。
      counts = H.readRowCounts(presence.dbPath);
    } catch {
      /* 打不开就不报数，页面仍要能渲染 */
    }
    return json({
      ok: true,
      programDir: H.programDir(),
      dataDir: dir,
      source,
      dbPath: presence.dbPath,
      dbExists: presence.exists,
      dbBytes: presence.sizeBytes,
      dbMtime: presence.mtime,
      configPath: H.homeConfigPath(),
      config: H.readHomeConfig(),
      modelsDir: modelPath,
      modelsExists: existsSync(modelPath),
      counts,
    });
  }

  // GET /api/ledger —— 账本：这些记忆到底有没有被用上。
  // 刻意与 /api/home 分成两个接口：home 的口径是「库有多大」，这里的口径是「有多少真的动过」。
  // 混在一个响应里，早晚会被拿去互相比较（`记忆 550 / 被召回 342` 会被读成矛盾）。
  // 也不复用 /api/home 那条已经修过的快路径：这里要的是聚合，不是行数，本来就不同源。
  if (p === "/api/ledger") {
    const H = await import("../home");
    const presence = H.dbPresence();
    if (!presence.exists) return json({ ok: true, dbExists: false, usage: null });
    try {
      return json({ ok: true, dbExists: true, usage: H.readUsageCounts(presence.dbPath) });
    } catch {
      return json({ ok: true, dbExists: true, usage: null }); // 打不开就显示「—」，页面照常渲染
    }
  }

  // POST /api/home/reveal —— 在文件管理器里打开**当前数据目录**。
  // 刻意不接受任何参数：这不是"打开任意路径"的通用能力，只是把已经在页面上显示出来的那个目录指给用户看。
  if (p === "/api/home/reveal" && req.method === "POST") {
    const H = await import("../home");
    const { openInBrowser } = await import("../open");
    const dir = H.resolveDataDir();
    openInBrowser(dir);
    return json({ ok: true, dir });
  }

  // GET /api/stats —— 统计
  if (p === "/api/stats") {
    const total = (db.prepare("SELECT COUNT(*) AS c FROM memories WHERE deleted_at IS NULL AND status != 'forgotten'").get() as any).c;
    const byType = db.prepare("SELECT type, COUNT(*) AS c FROM memories WHERE deleted_at IS NULL AND status != 'forgotten' AND kind = 'memory' GROUP BY type").all() as any[];
    const byKind = db.prepare("SELECT kind, COUNT(*) AS c FROM memories WHERE deleted_at IS NULL AND status != 'forgotten' GROUP BY kind").all() as any[];
    const domains = db.prepare("SELECT domain, COUNT(*) AS c FROM memories WHERE deleted_at IS NULL AND status != 'forgotten' AND kind = 'constraint' GROUP BY domain ORDER BY c DESC").all() as any[];
    const devices = db.prepare("SELECT name FROM devices").all() as any[];
    // 原话层（episodes）单独成域：它是采集器冷存档，与 memories 不是同一回事，
    // 页面上必须分开计数——否则「共 369 条」会被误读成"整个小本本只有 369 条"。
    const ep = db.prepare(
      "SELECT COUNT(*) AS c, COUNT(DISTINCT session_id) AS s, MIN(recorded_at) AS first, MAX(recorded_at) AS last FROM episodes"
    ).get() as any;
    const epSources = db.prepare(
      "SELECT COALESCE(source,'unknown') AS source, COUNT(*) AS c FROM episodes GROUP BY 1 ORDER BY c DESC"
    ).all() as any[];

    // ── 蒸馏状态：记忆层 vs 原话层 ──────────────────────────────────────
    // memories 只能由 AI 主动 write_memory 产生，episodes 由采集器自动写。于是必然
    // 出现「原话一直在涨、记忆层原地不动」——数据一条没丢，但 AI 检索只翻记忆层
    // （memory-search.ts 不引用 episodes），用户看到的就是「它把我这几天说的忘了」。
    // 2026-11-14 老板问「这几天的记忆哪去了」就是这个：记忆停在 11-10、原话攒到 11-14。
    //
    // ⚠️ 两列时间格式不同，**不能朴素比字符串**（这是本段唯一容易写错的地方）：
    //   memories.created_at = '2026-11-10T18:51:43.476Z'（ISO UTC）
    //   episodes.recorded_at = '2026-11-14 23:53:52'      （本地时间、空格分隔）
    //   空格 0x20 < 'T' 0x54，同一天内直接比较会得出相反结论。实测确认
    //   datetime('2026-11-10T18:51:43.476Z','localtime') → '2026-11-11 02:51:43'，
    //   与事件账本里那条 memory.deliver 完全吻合，所以统一用 datetime(...,'localtime')
    //   归一化成 'YYYY-MM-DD HH:MM:SS' 再比。
    const lastMemRaw: string | null =
      ((db.prepare("SELECT MAX(created_at) AS raw FROM memories WHERE deleted_at IS NULL").get() as any)?.raw) ?? null;
    const lastMemLocal: string | null = lastMemRaw
      ? (db.prepare("SELECT datetime(?, 'localtime') AS v").get(lastMemRaw) as any).v
      : null;
    const epSince = (db.prepare(
      "SELECT COUNT(*) AS c FROM episodes WHERE datetime(recorded_at) > " +
        "(SELECT datetime(MAX(created_at), 'localtime') FROM memories WHERE deleted_at IS NULL)"
    ).get() as any).c as number;
    const memAt = lastMemRaw ? Date.parse(lastMemRaw) : NaN;
    const memoryAgeDays = Number.isFinite(memAt) ? Math.floor((Date.now() - memAt) / 86400000) : null;
    const distill = {
      lastMemoryAt: lastMemRaw,
      lastMemoryLocal: lastMemLocal,
      ageDays: memoryAgeDays,
      episodeSince: epSince,
      hint: distillHint({ lastMemoryAt: lastMemRaw, episodeSince: epSince, memoryTotal: total }),
    };

    return json({
      total, byType, byKind, domains, devices: devices.map((d) => d.name),
      episodes: { total: ep.c, sessions: ep.s, first: ep.first, last: ep.last, sources: epSources },
      distill,
    });
  }

  // ── 原话层（episodes）只读接口 ──────────────────────────────────────────
  // 纪律：**列表永不返回全文**（库里有单条 4.7 万字的记录，50 条全文能撑爆一个响应），
  // 只给 240 字预览 + 总字数；要看全文再单独点开 /api/episode?id=。三处硬闸缺一不可：
  // limit ≤ 100、offset 封顶、每条只切 240 字。
  if (p === "/api/episodes") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 100);
    const offset = Math.min(Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0), 500000);
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const src = (url.searchParams.get("source") ?? "").trim().slice(0, 40);
    const sess = (url.searchParams.get("session") ?? "").trim().slice(0, 200);
    const day = (url.searchParams.get("day") ?? "").trim();
    const w: string[] = [];
    const args: Array<string | number> = [];
    if (sess) { w.push("session_id = ?"); args.push(sess); }
    if (src) { w.push("COALESCE(source,'unknown') = ?"); args.push(src); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      // 半开区间 [当天 00:00, 次日 00:00)：避免 '23:59:59' 漏掉带毫秒的尾条
      const next = new Date(day + "T00:00:00Z");
      next.setUTCDate(next.getUTCDate() + 1);
      w.push("recorded_at >= ? AND recorded_at < ?");
      args.push(day + " 00:00:00", next.toISOString().slice(0, 10) + " 00:00:00");
    }
    if (q) { w.push("content LIKE '%' || ? || '%'"); args.push(q); }
    const where = w.length ? w.join(" AND ") : "1=1";
    const items = db.prepare(
      `SELECT id, session_id AS sessionId, role, COALESCE(source,'unknown') AS source, topic,
              recorded_at AS recordedAt, length(content) AS chars, substr(content,1,240) AS preview
       FROM episodes WHERE ${where}
       ORDER BY recorded_at DESC, id DESC LIMIT ? OFFSET ?`
    ).all(...args, limit, offset) as any[];
    const total = (db.prepare(`SELECT COUNT(*) AS c FROM episodes WHERE ${where}`).get(...args) as any).c;
    return json({ total, offset, limit, items, filter: { q, source: src, session: sess, day } });
  }

  // 单条原话全文（点开才取；只读，无任何写路径）
  if (p === "/api/episode") {
    const id = Number(url.searchParams.get("id"));
    if (!Number.isFinite(id)) return json({ error: "invalid id" }, 400);
    const item = db.prepare(
      `SELECT id, session_id AS sessionId, role, COALESCE(source,'unknown') AS source, topic,
              recorded_at AS recordedAt, length(content) AS chars, content
       FROM episodes WHERE id = ?`
    ).get(id) as any;
    if (!item) return json({ error: "not found" }, 404);
    return json({ item });
  }

  // GET /api/cloud —— 云端绑定状态（2026-10-04：本地页此前完全不显示云端绑定）。
  // 只读展示元信息，**永不返回 key**（连前缀都不给——管理页是浏览器上下文）
  //
  // 2026-10-07 改读 `loadCloudConfigRaw()`：软关（enabled=false）后 `loadCloudConfig()` 会返回 null，
  // 于是"从未绑定"与"已绑定但切回了本地"在页面上长得一模一样 —— 而这两者给用户的选项完全不同
  // （前者要填 key，后者只要点一下切回）。必须用 raw 才能如实分出三态。
  if (p === "/api/cloud") {
    const { loadCloudConfigRaw, orgDisplayName, consoleBase, DEFAULT_API } = await import("../cloud");
    const cfg = loadCloudConfigRaw();
    const apiBase = cfg?.apiBase ?? (url.searchParams.get("api")?.trim() || DEFAULT_API);
    if (!cfg) {
      return json({ hasConfig: false, enabled: false, apiBase, consoleUrl: consoleBase(apiBase) });
    }
    return json({
      hasConfig: true,
      enabled: cfg.enabled !== false,
      apiBase: cfg.apiBase,
      orgId: cfg.orgId,
      orgKind: cfg.orgKind ?? null,
      label: orgDisplayName(cfg.orgName, cfg.orgKind, cfg.orgId),
      nameKnown: !!cfg.orgName,
      deviceName: cfg.deviceName,
      boundAt: cfg.boundAt,
      consoleUrl: consoleBase(cfg.apiBase),
    });
  }

  // POST /api/cloud/enable | disable —— 模式软开关（**保留密钥**，随时切回）
  // 与 /api/cloud/unbind 的分野是本设计的要点：软关不删文件、不动 key，切一次不必回控制台。
  if ((p === "/api/cloud/enable" || p === "/api/cloud/disable") && req.method === "POST") {
    const { setCloudEnabled } = await import("../cloud");
    const toCloud = p.endsWith("/enable");
    if (!setCloudEnabled(toCloud)) {
      return json({ error: api.cloudNoKey }, 400);
    }
    return json({ ok: true, enabled: toCloud });
  }

  // POST /api/cloud/bind-key —— 手动填密钥绑定（{ key, apiBase? }）
  // 信任路径：不看 key 格式，只拿它换一次 /v1/me/summary 由**服务端**判有效性；
  // 校验不过则**一个字节都不落盘**（不破坏现有配置）。
  if (p === "/api/cloud/bind-key" && req.method === "POST") {
    const body = await readBody(req);
    const key = String(body?.key ?? "").trim();
    if (!key) return json({ error: api.keyRequired }, 400);
    const { bindFromKey, BindError, DEFAULT_API } = await import("../cloud");
    try {
      const r = await bindFromKey(key, String(body?.apiBase ?? "").trim() || DEFAULT_API);
      return json({ ok: true, label: r.orgLabel, memberName: r.memberName });
    } catch (e) {
      const msg = e instanceof BindError || e instanceof Error ? e.message : String(e);
      return json({ error: msg }, 400);
    }
  }

  // POST /api/cloud/unbind —— 解除绑定（**真删 cloud.json**，密钥永久丢失，只能回控制台重新绑定）
  if (p === "/api/cloud/unbind" && req.method === "POST") {
    const { clearCloudConfig } = await import("../cloud");
    return json({ ok: clearCloudConfig() });
  }

  if (p === "/health") return json({ ok: true });

  return new Response(`${PRODUCT_EN} v${VERSION} admin\n`);
}

// ── 行美化（JSON 字段解析） ──

function prettyRow(row: any) {
  const parse = (s: any) => { try { return s ? JSON.parse(s) : []; } catch { return []; } };
  return { ...row, tags: parse(row.tags), entities: parse(row.entities) };
}

// ── 管理页面（内嵌，零外部资源） ──
// 注意：内联 JS 里仍然**不使用**反引号与 `${}`（模板字面量会吃掉它们）；
// 骨架里允许 `${a.html.x}` 这种取词插值，但只能是裸标识符或一级成员访问 ——
// `tools/check-admin-html.ts` 按这条规则卡着，复杂表达式一律人工确认。

// ── 内联脚本的设计说明 ─────────────────────────────────────────────
// 原先这些注释写在 <script> 里，会随 HTML 一起发给浏览器（3286 字节，纯浪费）。
// 2026-11-09 移出模板：知识留在源码，产物只留代码。顺序即脚本执行顺序。
//
// ── 云端区块（2026-10-07 重写）：三态 + 一键切换 + 手动填密钥 ──
// 三态必须是三态，不能塌成两态：未绑定 / 已绑定但切到本地（密钥还在） / 已绑定且在云端。
// 塌成两态的后果是"切到本地"之后页面长得和"从未绑定"一样 —— 用户会以为密钥没了，回控制台重绑一遍。
// ── 数据位置：常驻一条"库在哪" ──────────────────────────────────
// 为什么必须常驻而不是藏进"设置"：用户换过盘之后，唯一能自证"我现在读写的
// 到底是哪个库"的地方就是这里。库不在位时它得**先于一切**变红，因为那一屏
// 看起来最正常的时刻，恰恰是最需要被告警的时刻。
// 手动填密钥：首次绑定与"换一把 key"走同一条路。收起态默认（已绑定时）避免喧宾夺主。
// 第一段必须是「记忆」而不是含糊的「共」——原话层紧接着一起报，
// 让两个量级的数字（几百 vs 几万）同时在场，用户不会再把摘要层当成全部存量。
// 来源下拉按实际来源生成（不写死客户端名单：采集谁就有谁）
// 危险区（批量删记忆）在原话页一律收起：那页上一条也删不得，摆着只会误触
// 切进原话层时沿用搜索框里的词（用户常常先输词再切视图），会话过滤则重置
// ── 原话层视图（episodes）────────────────────────────────────────────────
// 三条铁律：①一页最多 100 条、默认 20；②列表只拿预览不拿全文；③任何筛选变化都回第 0 页。
// 这不是装饰性约束——库里有单条 4.7 万字的记录，一次全捞浏览器会卡死。
// 点卡片展开全文（懒加载：点一次取一条，绝不预取）。再点一次折叠。
// ── 密钥保险箱视图 ──
// 转义后的文案里把 [[xbb_secret_id:N]] 换成可读徽章（编辑框保持原文以便编辑标记）
// ⚠️ 本文件 ADMIN_HTML 整段是模板字面量：内联 JS 里的每个反斜杠都必须「双写」，
// 否则会被模板字面量提前吃掉（转义引号、正则里的 d 与方括号转义全部失效）。
// 回归闸：tools/check-admin-html.ts
// 原话视图下「按会话查」查的是原话表 —— 一场会话的原始往来才是这里要看的东西
// 原话视图：搜的是原话正文（LIKE 扫表），走 /api/episodes 的同一套分页，不混进记忆检索漏斗
// ── 延续链（故事线：链头=现状，历史环可点击跳转）──
// ── 赫布关联（weight 条形可视化）──
// ── 危险区：批量物理删除 ──
// 详情跳转委托（data-open 属性 → openEdit；避免内联 onclick 的引号转义地狱）
// 在展开区里点 = 想选中复制文字，不能一碰就折叠（否则读到一半内容消失）
// ── 更新提示：有新版本时才出现；一次点击完成，不打扰 ──
// 数据源是 /update-check（只读本地快照，不打网络），所以这里可以放心轮询式刷新。

// ── 管理页面（内嵌，零外部资源） ──
/**
 * 语言开关里各语言的名字 —— **不译**。
 *
 * 语言选择器按惯例显示每种语言自己的写法（GitHub、Google 的语言菜单都这样）：
 * 英文界面里写 "Chinese" 时，中文用户反而得先在心里翻一次才知道该点哪个。
 * 抽成常量是为了让测试能引用它 —— 页面上允许出现的汉字必须能指名道姓地解释，
 * 不能靠在测试里随手放一个宽泛的例外。
 */
export const LANG_SELF_NAMES: Record<Lang, string> = { zh: "中文", en: "English" };

/**
 * 生成整页 HTML —— **按请求现算**，不是模块级常量。
 *
 * 为什么必须是函数：页面语言跟着 `dict()` 走，而 `dict()` 是懒求值的。
 * 写成 `const ADMIN_HTML = ...` 就等于把语言钉死在进程启动那一刻，
 * 用户敲完 `xbb lang en` 刷新页面还是中文 —— 而且不会报错，只会"看起来没生效"。
 *
 * 文案分三处取：
 *   · `${a.html.xxx}`          —— 服务端直接拼进骨架；
 *   · `i18nJson`               —— 内联脚本用的字典，序列化成一段 JSON 放进
 *                                 `<script type="application/json">`，页面里 `JSON.parse` 成 `T`；
 *   · `a.html.purgeTypeWord`   —— 危险区通行词，服务端校验时用同一个词。
 *
 * ⚠️ 内联脚本的字典**不能**写成 `var T = ${i18nJson};`（直接插进主脚本）：
 * 回归闸求值模板时会把每个插值换成占位值，`var T = ;` 会让整段脚本报语法错，
 * 闸门红得莫名其妙。放进独立的 JSON 元素里，主脚本就完全是静态代码了。
 */
export function adminHtml(): string {
  const a = dict().admin;
  // 语言开关：选中态与两个语言名都预算成裸标识符 —— 模板插值只允许裸标识符
  // （`check-admin-html` 回归闸会拦表达式）。
  const cur = currentLang();
  const langZh = cur === "zh";
  const langEn = cur === "en";
  const nameZh = LANG_SELF_NAMES.zh;
  const nameEn = LANG_SELF_NAMES.en;
  // `<` 必须转义：它出现在 JSON 字符串里时可能拼出 `</script`，那会提前结束整个脚本元素。
  const i18nJson = JSON.stringify(a.js).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="${a.html.langTag}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='18' height='22' viewBox='0 0 18 22'%3E%3Cpath d='M2 0h14v22l-7-5-7 5z' fill='%23F22'/%3E%3C/svg%3E">
<title>${a.html.docTitle}</title>
<style>
:root{color-scheme:light dark;--r1:#FFF;--r2:#EEEEFF;--r3:#9999DD;--r4:#2255BB;--r5:#222255;--r6:#222;--r7:#111;--bg:var(--r1);--card:var(--r1);--chip:var(--r2);--tx:var(--r6);--tx2:rgba(34,34,34,.72);--tx3:rgba(34,34,34,.62);--line:rgba(34,34,34,.14);--line2:rgba(34,34,34,.07);--brand:#F22222;--acc:var(--r4);--link:var(--r4);--ring:rgba(34,85,187,.18);--dng:#A32D2D;--dngb:rgba(163,45,45,.07);--wrn:#8A5A00;--sh:0 5px 30px rgba(0,0,0,.05);--sh2:0 14px 44px rgba(0,0,0,.13);--mono:ui-monospace,Menlo,Consolas,monospace;--rad:8px;--radl:12px;--kd:var(--r4);--kc:var(--dng)}
@media(prefers-color-scheme:dark){:root{--bg:var(--r7);--card:var(--r6);--chip:#2A2A38;--tx:#F2F2F2;--tx2:rgba(242,242,242,.72);--tx3:rgba(242,242,242,.58);--line:rgba(255,255,255,.13);--line2:rgba(255,255,255,.07);--link:var(--r3);--ring:rgba(153,153,221,.22);--dng:#E89292;--dngb:rgba(232,146,146,.1);--wrn:#D9A85C;--sh:0 5px 30px rgba(0,0,0,.35);--sh2:0 14px 44px rgba(0,0,0,.5);--kd:#5B8DEF;--kc:#DE6B6B}}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--tx);font-size:14px;line-height:1.7;padding-bottom:56px;-webkit-font-smoothing:antialiased}
.wrap{max-width:1120px;margin:0 auto;padding:0 28px}
a{color:var(--link);text-decoration:none}
code{font-family:var(--mono);font-size:11.5px;color:var(--tx);background:var(--chip);padding:2px 6px;border-radius:5px;word-break:break-all}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.appbar{position:sticky;top:0;z-index:20;background:var(--bg);border-bottom:1px solid var(--line2)}
.appbar .wrap{display:flex;align-items:center;gap:10px;height:55px}
.brand{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:600;letter-spacing:.01em}
.brand svg{display:block;flex:none;color:var(--brand)}
.bn{font-weight:400;color:var(--tx3);font-size:11px;letter-spacing:.14em;text-transform:uppercase}
.stat{margin-left:auto;display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--tx2);white-space:nowrap}
/* 语言开关：两段式胶囊。各语言显示**自己的名字**（中文 / English），不随界面语言变 ——
   否则英文界面里出现 "Chinese" 时，中文用户反而认不出该点哪个。 */
.langsw{margin-left:12px;display:inline-flex;flex:none;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.langsw button{height:auto;padding:2px 8px;border:0;border-radius:0;background:none;font-size:11.5px;line-height:1.6;color:var(--tx3)}
.langsw button+button{border-left:1px solid var(--line)}
.langsw button:hover{background:var(--chip)}
.langsw button[aria-pressed=true]{background:var(--chip);color:var(--tx);font-weight:600}
.led{width:7px;height:7px;border-radius:99px;background:var(--tx3);flex:none}
.led.cloud{background:var(--acc);box-shadow:0 0 0 3px var(--ring)}
.search{display:flex;gap:8px;padding:24px 0 14px;flex-wrap:wrap}
.q{flex:1;min-width:200px;height:41px;padding:0 14px;border:1px solid var(--line);border-radius:var(--rad);background:var(--card);color:var(--tx);font:inherit;transition:border-color .14s,box-shadow .14s}
.q::placeholder{color:var(--tx3)}
.search button{height:41px}
button{font:inherit;font-size:13px;height:36px;padding:0 14px;border:1px solid var(--line);border-radius:var(--rad);background:var(--card);color:var(--tx);cursor:pointer;white-space:nowrap;transition:background .14s,border-color .14s,color .14s}
button:hover{background:var(--chip);border-color:var(--r3)}
button:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
button:disabled{opacity:.42;cursor:not-allowed}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:500}
button.pri:hover{background:var(--r5);border-color:var(--r5);color:#fff}
button.dgr{border-color:rgba(163,45,45,.32);color:var(--dng);background:transparent}
button.dgr:hover{background:var(--dngb);border-color:var(--dng);color:var(--dng)}
.q:focus,.cloudbar input:focus,.epbar select:focus,.epbar input:focus,.prow select:focus,.prow input:focus,textarea:focus{outline:none;border-color:var(--acc);box-shadow:0 0 0 3px var(--ring)}
.tabs{display:flex;gap:4px;flex-wrap:wrap;padding-bottom:16px;align-items:center}
.fbtn{height:30px;padding:0 12px;border:1px solid transparent;border-radius:99px;background:transparent;color:var(--tx2);font-size:13px}
.fbtn:hover{background:var(--chip);border-color:transparent;color:var(--tx)}
.fbtn.on{background:var(--chip);color:var(--acc);font-weight:500;border-color:rgba(34,85,187,.22)}
.homebar,.cloudbar,.updatebar{margin-bottom:10px;padding:11px 14px;border:1px solid var(--line2);border-radius:var(--radl);background:var(--card);box-shadow:var(--sh);font-size:13px;color:var(--tx2)}
.homebar{display:none;align-items:center;gap:8px;flex-wrap:wrap}
.cloudbar{display:none}
.updatebar{display:none;align-items:center;gap:10px;flex-wrap:wrap}
.homebar b,.cloudbar b,.updatebar b{color:var(--tx);font-weight:500}
.homebar code{background:var(--chip)}
.sp{flex:1 1 auto}
.homebar button{height:26px;font-size:12px;padding:0 9px}
.ledger{margin-top:18px;padding:13px 16px 12px;border:1px solid var(--line2);border-radius:var(--radl);background:var(--card);box-shadow:var(--sh)}
.lgrow{display:flex;align-items:baseline;gap:26px;flex-wrap:wrap}
.lcell{display:flex;align-items:baseline;gap:6px;min-width:0}
.lcell b{font-size:21px;font-weight:500;color:var(--tx);font-variant-numeric:tabular-nums;letter-spacing:-.02em;line-height:1.2}
.lcell i{font-style:normal;font-size:12px;color:var(--tx3);white-space:nowrap}
.lcell.hot b{color:var(--link)}
/* 分组线：左边是原料（原话/会话），右边是提炼物（记忆/召回/关联）。
   6 个数平铺时靠它一眼看出「3 万条原话 → 551 条记忆」不是同一个量级的东西。 */
.lcell.bd{border-left:1px solid var(--line);padding-left:24px}
@media(max-width:760px){.lgrow{gap:18px 20px}.lcell b{font-size:19px}.lcell.bd{padding-left:16px}}
.lgnote{margin-top:9px;font-size:12.5px;color:var(--tx2);line-height:1.65}
.crow{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.csub{color:var(--tx2);font-size:12px}
.cmode{display:inline-flex;align-items:center;gap:6px;color:var(--tx);font-weight:500}
.dot{width:8px;height:8px;border-radius:99px;display:inline-block;background:var(--tx3);flex:none}
.dot.local{background:var(--tx3)}
.dot.cloud{background:var(--acc)}
details summary{cursor:pointer;color:var(--link);font-size:12px}
details summary::marker{color:var(--tx3)}
.hgrid{display:grid;grid-template-columns:78px 1fr;gap:3px 12px;margin-top:10px;font-size:12px}
.hgrid span:nth-child(odd){color:var(--tx3)}
.hgrid span:nth-child(even){color:var(--tx2);font-family:var(--mono);font-size:11.5px;word-break:break-all}
.cbind{margin-top:9px;padding-top:9px;border-top:1px solid var(--line2)}
.cbind[open] summary{margin-bottom:9px}
.cloudbar input[type=password],.cloudbar input[type=text]{padding:7px 12px;border:1px solid var(--line);border-radius:var(--rad);font-size:13px;background:var(--bg);color:var(--tx);font-family:var(--mono);flex:1 1 240px;min-width:180px;height:34px}
.cloudhint{margin-top:9px;padding-top:9px;border-top:1px solid var(--line2);font-size:12px;color:var(--tx3);line-height:1.65}
.cloudhint b{color:var(--wrn);font-weight:500}
.stats{color:var(--tx2);font-size:12.5px;padding-bottom:14px;font-variant-numeric:tabular-nums}
.card{position:relative;background:var(--card);border:1px solid var(--line2);border-radius:var(--radl);padding:13px 16px 13px 20px;margin-bottom:9px;cursor:pointer;box-shadow:var(--sh);transition:box-shadow .16s,border-color .16s}
.card:hover{border-color:rgba(34,85,187,.3);box-shadow:var(--sh2)}
.card::before{content:"";position:absolute;left:0;top:13px;bottom:13px;width:3px;border-radius:0 3px 3px 0;background:var(--k,transparent)}
.card.k-directive{--k:var(--kd)}
.card.k-habit{--k:var(--r3)}
.card.k-constraint{--k:var(--kc)}
.meta{position:relative;display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap;margin-bottom:6px;font-size:12px;color:var(--tx2);padding-right:62px;font-variant-numeric:tabular-nums}
.pno{position:absolute;right:0;top:-1px;font-family:var(--mono);font-size:11px;font-weight:500;color:var(--tx3);letter-spacing:.06em}
.badge{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--tx2);white-space:nowrap}
.badge::before{content:"";width:5px;height:5px;border-radius:99px;background:currentColor;flex:none;opacity:.85}
.badge.k-directive{color:var(--acc)}
.badge.k-habit{color:var(--tx2)}
.badge.k-constraint{color:var(--dng)}
.badge.sys{color:var(--tx);font-weight:500}
.badge.expired{color:var(--tx3)}
.badge.ep-u{color:var(--acc)}
.badge.ep-a{color:var(--tx2)}
.badge.vault{color:var(--tx)}
.badge.lock::before,.badge[data-sid]::before,.badge[data-open]::before{display:none}
.badge[data-sid],.badge[data-open]{color:var(--link);cursor:pointer;border-bottom:1px dashed rgba(34,85,187,.35);padding-bottom:1px}
.badge[data-sid]:hover,.badge[data-open]:hover{border-bottom-style:solid}
@media(prefers-color-scheme:dark){.badge[data-sid],.badge[data-open]{border-bottom-color:rgba(153,153,221,.4)}.badge.vault{color:var(--tx)}}
.domain,.dim{color:var(--tx3);font-size:12px}
.window{color:var(--wrn);font-size:12px}
.window.expired{color:var(--tx3)}
.content{white-space:pre-wrap;word-break:break-word;line-height:1.7}
.card.ep::before{background:var(--tx3)}
.card.ep.u::before{background:var(--kd)}
.card.ep.a::before{background:var(--r3)}
.epfull{margin-top:10px;padding:12px 0 0;border-top:1px dashed var(--line);white-space:pre-wrap;word-break:break-word;max-height:440px;overflow:auto;font-size:13.5px;line-height:1.75;cursor:text}
.eploading{color:var(--tx3);font-size:13px}
.epbar{display:none;gap:8px;flex-wrap:wrap;align-items:center;padding-bottom:14px}
.epbar select,.epbar input[type=date]{height:34px;padding:0 10px;border:1px solid var(--line);border-radius:var(--rad);background:var(--card);color:var(--tx);font:inherit;font-size:13px}
.empty{text-align:center;color:var(--tx3);padding:64px 0;font-size:13.5px}
.pager{display:flex;gap:12px;align-items:center;justify-content:center;padding:18px 0 6px;color:var(--tx2);font-size:12.5px;font-variant-numeric:tabular-nums;flex-wrap:wrap;row-gap:10px}
.pager button{height:30px;padding:0 12px;font-size:12.5px}
.pager .jump{display:flex;align-items:center;gap:6px;margin-left:2px;padding-left:14px;border-left:1px solid var(--line)}
.pager .jump input{width:62px;height:30px;padding:0 8px;text-align:center;border:1px solid var(--line);border-radius:var(--rad);background:var(--card);color:var(--tx);font:inherit;font-size:12.5px;font-variant-numeric:tabular-nums}
.pager .jump input::placeholder{color:var(--tx3)}
.pager .jump input:focus{outline:none;border-color:var(--acc);box-shadow:0 0 0 3px var(--ring)}
.overlay{display:none;position:fixed;inset:0;background:rgba(17,17,17,.42);align-items:center;justify-content:center;padding:24px;z-index:50}
.overlay.on{display:flex}
/* 「更改位置」弹窗：这是全页唯一要求用户离开 GUI 的操作，所以命令要能被整段选中复制 */
.mvwhy{font-size:13px;color:var(--tx2);line-height:1.7;margin-bottom:6px}
.mvstep{font-size:12.5px;color:var(--tx3);margin:14px 0 5px}
.mvcmd{margin:0;padding:9px 11px;background:var(--chip);border:1px solid var(--line2);border-radius:var(--rad);font-family:var(--mono);font-size:12.5px;white-space:pre-wrap;word-break:break-all;user-select:all;line-height:1.6}
.mvhint{font-size:12px;color:var(--tx3);margin-top:14px;line-height:1.65}
.modal{background:var(--card);border:1px solid var(--line2);border-radius:14px;box-shadow:var(--sh2);width:100%;max-width:680px;max-height:86vh;overflow:auto;padding:22px}
.modal h3{font-size:16px;font-weight:600;margin-bottom:10px}
.modal .meta{padding-right:0}
.orig{font-size:13px;color:var(--tx2);background:var(--chip);border-radius:var(--rad);padding:11px 13px;margin-bottom:12px;white-space:pre-wrap;word-break:break-word;max-height:190px;overflow:auto;line-height:1.75}
textarea{width:100%;min-height:150px;padding:11px 13px;border:1px solid var(--line);border-radius:var(--rad);background:var(--bg);color:var(--tx);font:inherit;font-size:13.5px;line-height:1.7;resize:vertical}
.terms{margin-top:10px}
.terms span{display:inline-block;padding:1px 8px;margin:0 5px 5px 0;background:var(--chip);color:var(--tx2);border-radius:99px;font-size:11.5px}
.linkrow{font-size:12.5px;color:var(--tx2);padding:6px 0;border-top:1px solid var(--line2);word-break:break-word;line-height:1.6}
.lh{color:var(--link);font-weight:500;margin-top:12px;border-top:none}
.acts{display:flex;gap:8px;justify-content:flex-end;margin-top:16px}
.toast{position:fixed;bottom:28px;left:50%;transform:translateX(-50%);background:var(--r6);color:#fff;padding:9px 20px;border-radius:99px;font-size:13px;display:none;box-shadow:var(--sh2);z-index:60}
@media(prefers-color-scheme:dark){.toast{background:var(--r2);color:var(--r7)}}
.purgebox{margin-top:30px;border:1px solid rgba(163,45,45,.26);border-radius:var(--radl);background:var(--card);overflow:hidden}
.purgebox>summary{padding:12px 16px;color:var(--dng);font-size:13px;font-weight:500;list-style:none;display:flex;align-items:center;gap:8px}
.purgebox>summary::-webkit-details-marker{display:none}
.purgebox>summary::before{content:"▸";font-size:10px;transition:transform .16s}
.purgebox[open]>summary::before{transform:rotate(90deg)}
.purgebox>summary:hover{background:var(--dngb)}
.pbody{padding:0 16px 16px}
.ptitle{color:var(--dng);font-weight:500;font-size:13px;margin-bottom:10px}
.prow{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.prow select,.prow input{height:34px;padding:0 10px;border:1px solid var(--line);border-radius:var(--rad);background:var(--bg);color:var(--tx);font:inherit;font-size:13px}
.prow input[type=text]{min-width:170px;flex:0 1 auto}
.presult{margin-top:10px;font-size:13px;display:none}
.srow{padding:5px 0;border-top:1px solid var(--line2);color:var(--tx2);word-break:break-word;font-size:12.5px}
.foot{margin-top:32px;padding-top:16px;border-top:1px solid var(--line2);font-size:11.5px;color:var(--tx3);line-height:1.8}
.foot a{color:var(--tx2);border-bottom:1px dashed var(--line)}
.foot a:hover{color:var(--acc);border-bottom-color:var(--acc)}
.warn{color:var(--wrn)}.dng{color:var(--dng)}.mt{margin-top:8px}.cl{color:var(--link);font-weight:500}
.card.static{cursor:default}.acts.l{justify-content:flex-start}
.linkrow [data-open],.linkrow [data-sid]{color:var(--link);cursor:pointer}
.tipbar{display:none;align-items:flex-start;gap:9px;margin-bottom:10px;padding:11px 14px;border:1px solid var(--line2);border-left:3px solid var(--acc);border-radius:var(--radl);background:var(--card);box-shadow:var(--sh);font-size:13px;color:var(--tx2)}
.tipbar.on{display:flex}
.tipbar.off{border-left-color:var(--tx3)}
.tipbar.warn{border-left-color:var(--wrn)}
.tipbar .ti{flex:none;color:var(--link);margin-top:3px;display:block}
.tipbar .tb{flex:1;min-width:0}
.tipbar .tb b{color:var(--tx);font-weight:500}
.tipbar .tb i{display:block;font-style:normal;font-size:12.5px;color:var(--tx3);line-height:1.6;margin-top:1px}
.tipbar .lk{height:26px;padding:0 8px;border:0;background:transparent;color:var(--link);font-size:12.5px;flex:none}
.tipbar .lk:hover{background:var(--chip)}
.tipbar .lk.mute{color:var(--tx3)}
.pulse{width:6px;height:6px;border-radius:99px;background:var(--acc);flex:none;margin-top:8px;animation:pl 1.3s ease-in-out infinite}
@keyframes pl{0%,100%{opacity:.22}50%{opacity:1}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}.pulse{animation:none;opacity:.8}}

</style>
</head>
<body>
<h2 class="sr">${a.html.srHeading}</h2>
<header class="appbar">
  <div class="wrap">
    <div class="brand">
      <svg width="15" height="19" viewBox="0 0 18 22" aria-hidden="true"><path d="M2 0h14v22l-7-5-7 5z" fill="currentColor"/></svg>
      小本本<span class="bn">memory</span>
    </div>
    <div class="stat"><span class="led" id="led"></span><span id="ledTxt">${a.html.ledLocal}</span></div>
    <div class="langsw" role="group" aria-label="${a.html.langSwitchAria}">
      <button type="button" data-lang="zh" aria-pressed="${langZh}">${nameZh}</button>
      <button type="button" data-lang="en" aria-pressed="${langEn}">${nameEn}</button>
    </div>
  </div>
</header>
<main class="wrap">
  <section class="ledger" id="ledger" aria-label="${a.html.ledgerAria}">
    <div class="lgrow">
      <div class="lcell"><b id="lgEp">—</b><i>${a.html.statEp}</i></div>
      <div class="lcell"><b id="lgSess">—</b><i>${a.html.statSess}</i></div>
      <div class="lcell bd"><b id="lgMem">—</b><i>${a.html.statMem}</i></div>
      <div class="lcell" id="lgUsedCell"><b id="lgUsed">—</b><i>${a.html.statUsed}</i></div>
      <div class="lcell"><b id="lgHits">—</b><i>${a.html.statHits}</i></div>
      <div class="lcell"><b id="lgLinks">—</b><i>${a.html.statLinks}</i></div>
    </div>
    <div class="lgnote" id="lgNote">${a.html.ledgerReading}</div>
  </section>
  <div class="search">
    <input type="text" class="q" id="q" placeholder="${a.html.qPlaceholder}" autocomplete="off" spellcheck="false">
    <button class="pri" onclick="doSearch()">${a.html.btnSearch}</button>
    <button onclick="doSession()">${a.html.btnSession}</button>
  </div>
  <div class="tabs" id="filterbar">
    <button class="fbtn on" data-kind="all" onclick="setKind('all')">${a.html.kindAll}</button>
    <button class="fbtn" data-kind="memory" onclick="setKind('memory')">${a.html.kindMemory}</button>
    <button class="fbtn" data-kind="directive" onclick="setKind('directive')">${a.html.kindDirective}</button>
    <button class="fbtn" data-kind="habit" onclick="setKind('habit')">${a.html.kindHabit}</button>
    <button class="fbtn" data-kind="constraint" onclick="setKind('constraint')">${a.html.kindConstraint}</button>
    <button class="fbtn" data-kind="vault" onclick="setKind('vault')">${a.html.kindVault}</button>
    <button class="fbtn" data-kind="episodes" onclick="setKind('episodes')">${a.html.kindEpisodes}</button>
  </div>
  <div class="epbar" id="epbar">
    <select id="epSrc" onchange="epFilterChange()"><option value="">${a.html.srcAll}</option></select>
    <input type="date" id="epDay" onchange="epFilterChange()" title="${a.html.epDayTitle}">
    <button onclick="epClear()">${a.html.epClear}</button>
    <span class="sp"></span>
    <span class="csub" id="epInfo"></span>
  </div>
  <div class="tabs" id="sessbar" style="display:none">
    <span class="window" id="sessLabel"></span>
    <button class="fbtn" onclick="exitSession()">${a.html.exitSession}</button>
  </div>
  <div class="homebar" id="homebar"></div>
  <div class="cloudbar" id="cloudbar"></div>
  <div class="updatebar" id="updatebar"></div>
  <div class="tipbar" id="tipbar"></div>
  <div class="tipbar" id="distillbar"></div>
  <div class="stats" id="stats"></div>
  <div id="list"></div>
  <div class="pager" id="pager"></div>
  <details class="purgebox" id="purgebox">
    <summary>${a.html.purgeSummary}</summary>
    <div class="pbody">
      <div class="prow">
        <select id="pMode" onchange="pModeChange()">
          <option value="session">${a.html.purgeModeSession}</option>
          <option value="time">${a.html.purgeModeTime}</option>
          <option value="domain">${a.html.purgeModeDomain}</option>
          <option value="hits">${a.html.purgeModeHits}</option>
          <option value="all">${a.html.purgeModeAll}</option>
        </select>
        <input type="text" id="pIn1" placeholder="${a.html.purgeSessPh}" style="display:none">
        <input type="date" id="pIn2" style="display:none">
        <select id="pDom" style="display:none"></select>
        <input type="text" id="pIn3" placeholder="${a.html.purgeHitsPh}" style="display:none">
        <input type="text" id="pText" placeholder="${a.html.purgeTextPh}" style="display:none">
        <button onclick="pPurgePreview()">${a.html.btnPreview}</button>
      </div>
      <div class="presult" id="pResult"></div>
    </div>
  </details>
  <footer class="foot">
    <div><a href="${OFFICIAL_SITE}" target="_blank" rel="noopener">${PRODUCT_NAME} (${PRODUCT_EN}) ${OFFICIAL_SITE}</a></div>
  </footer>
</main>
<div class="overlay" id="ov">
  <div class="modal">
    <h3 id="mTitle"></h3>
    <div id="mMeta" class="meta"></div>
    <div id="mOrig" class="orig"></div>
    <textarea id="mEdit"></textarea>
    <div id="mTerms" class="terms"></div>
    <div id="mLinks"></div>
    <div id="mChainHead" class="linkrow lh"></div>
    <div id="mChain"></div>
    <div id="mRelHead" class="linkrow lh"></div>
    <div id="mRel"></div>
    <div class="acts">
      <button id="btnDel" class="dgr" onclick="delCur()">${a.html.btnDelete}</button>
      <button onclick="closeModal()">${a.html.btnCancel}</button>
      <button class="pri" onclick="saveEdit()">${a.html.btnSave}</button>
    </div>
  </div>
</div>
<div class="overlay" id="mv">
  <div class="modal" style="max-width:560px">
    <h3>${a.html.homeMoveTitle}</h3>
    <div class="mvwhy">${a.html.homeMoveWhy}</div>
    <div class="mvstep">${a.html.homeMoveStepStop}</div>
    <pre class="mvcmd">xbb stop</pre>
    <div class="mvstep">${a.html.homeMoveStepMove}</div>
    <pre class="mvcmd">xbb home move "D:\\xbb-data"</pre>
    <div class="mvstep">${a.html.homeMoveStepStart}</div>
    <pre class="mvcmd">xbb start</pre>
    <div class="mvhint">${a.html.homeMoveNoCmd}</div>
    <div class="acts">
      <button onclick="homeMoveClose()">${a.html.homeMoveClose}</button>
      <button class="pri" onclick="homeMoveCopy()">${a.html.homeMoveCopy}</button>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>
<script type="application/json" id="xbb-i18n">${i18nJson}</script>
<script>
var curId = null, curSystem = false, curKind = "all", curSession = null;
var page = 0, pageSize = 20, total = 0;
var ingSeenAt = null;
var ingDismissed = false;
var T = JSON.parse(document.getElementById("xbb-i18n").textContent);

// 语言开关：写配置 → 整页重载。服务端每次请求都重新判定语言，所以重载即生效，
// 不需要重启后台服务。已经是当前语言的那个按钮直接忽略，避免一次无谓的往返。
(function(){
  var box = document.querySelector(".langsw");
  if (!box) return;
  var btns = box.querySelectorAll("button");
  Array.prototype.forEach.call(btns, function(b){
    b.addEventListener("click", function(){
      if (b.getAttribute("aria-pressed") === "true") return;
      Array.prototype.forEach.call(btns, function(x){ x.disabled = true; });
      fetch("/api/lang", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lang: b.getAttribute("data-lang") })
      }).then(function(r){
        if (!r.ok) throw new Error("HTTP " + r.status);
        location.reload();
      }).catch(function(){
        Array.prototype.forEach.call(btns, function(x){ x.disabled = false; });
        alert(T.langFail);
      });
    });
  });
})();
try { ingDismissed = localStorage.getItem("xbb.tip.ingest") === "1"; } catch(e){}
// 占位符只有一层：{name} 换成调用方给的值，值里再出现花括号不会二次展开。
function fmt(s, o){ return String(s).replace(/\\{(\\w+)\\}/g, function(_m, k){ var v = o ? o[k] : null; return v == null ? "" : String(v); }); }
function esc(s){ var d=document.createElement("div"); d.textContent=s==null?"":String(s); return d.innerHTML; }
function toast(m){ var t=document.getElementById("toast"); t.textContent=m; t.style.display="block"; setTimeout(function(){t.style.display="none";},1800); }
function srcLabel(s){ return s === "env" ? T.homeSrcEnv : s === "config" ? T.homeSrcConfig : s === "default" ? T.homeSrcDefault : s; }
function badge(t){ var map={decision:T.typeDecision,preference:T.typePreference,fact:T.typeFact,event:T.typeEvent,procedure:T.typeProcedure}; return esc(map[t]||t); }
function kindBadge(m){
  if(m.system) return '<span class="badge sys">'+esc(T.kindSystem)+'</span>';
  var map={memory:T.kindMemory,directive:T.kindDirective,habit:T.kindHabit,constraint:T.kindConstraint};
  var k = m.kind || "memory";
  return '<span class="badge k-'+esc(k)+'">'+esc(map[k]||k)+'</span>';
}
function kindLabel(k){ var map={memory:T.kindMemory,directive:T.kindDirective,habit:T.kindHabit,constraint:T.kindConstraint}; return map[k]||k; }
function nowLocal(){
  var d=new Date(); function p(n){ return (n<10?"0":"")+n; }
  return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes())+":"+p(d.getSeconds());
}
function fmtTime(s){
  if(!s) return "";
  s = String(s);
  if(s.length <= 10) return s.slice(5);
  var d = new Date(s);
  if(isNaN(d)) return s.slice(0,16).replace("T"," ");
  function p(n){ return (n<10?"0":"")+n; }
  return p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes());
}
function pno(id){
  var s = String(id);
  return "No." + (s.length > 4 ? s.slice(-4) : ("000"+s).slice(-4)).toUpperCase();
}
function expired(m){
  if(!m.expires_at) return false;
  return (m.status === "archived") || (m.expires_at < nowLocal());
}

function renderList(items){
  var el = document.getElementById("list");
  if(!items.length){
    el.innerHTML = '<div class="empty">' + esc(curSession ? T.emptySession : T.emptyList) + '</div>';
    return;
  }
  var h = "";
  for(var i=0;i<items.length;i++){
    var m = items[i];
    var tags = (m.tags||[]).map(function(t){return "#"+esc(t);}).join(" ");
    var extras = "";
    if(m.session_id){
      var safeSid = String(m.session_id).replace(/["']/g, "");
      extras += '<span class="badge" data-sid="'+esc(safeSid)+'" onclick="event.stopPropagation();sessFromEl(this)">'+esc(m.session_id)+' ↗</span>';
    }
    if(m.domain) extras += '<span class="domain">'+esc(fmt(T.domainTag,{d:m.domain}))+'</span>';
    if(m.expires_at) extras += '<span class="window'+(expired(m)?' expired':'')+'">'+(expired(m)?esc(T.expiredTag):esc(T.untilTag))+esc(m.expires_at)+'</span>';
    if(m.kind==="directive" && m.similar_sessions>1) extras += '<span class="window">'+esc(fmt(T.similarSessions,{n:m.similar_sessions}))+'</span>';
    if(m.hit_count>0) extras += '<span class="badge">'+esc(fmt(T.hitCount,{n:m.hit_count}))+'</span>';
    if(m.superseded_by) extras += '<span class="badge" data-open="'+esc(m.superseded_by)+'">'+esc(fmt(T.supersededBy,{id:String(m.superseded_by).slice(0,8)}))+'</span>';
    var legacy = (!m.kind || m.kind==="memory") && m.type && m.type!=="fact" ? '<span class="badge">'+badge(m.type)+'</span>' : '';
    h += '<div class="card k-'+(m.kind||"memory")+'" data-open="'+m.id+'" title="#'+esc(m.id)+'">'
      + '<div class="meta"><span class="pno">'+pno(m.id)+'</span>'+kindBadge(m)+legacy
      + '<span>'+fmtTime(m.occurred_at||m.recorded_at)+'</span>'
      + (m.device?'<span class="dim">'+esc(m.device)+'</span>':'')
      + (tags?'<span class="dim">'+tags+'</span>':'')+extras+'</div>'
      + '<div class="content">'+secBadge(esc(m.content))+'</div></div>';
  }
  el.innerHTML = h;
}

// 千分位：共 26565 条与共 26,565 条差一个量级的可读性。账本卡里另有一份局部实现，
// 这里刻意独立命名，避免两处补丁改到同一行。
function fmtNum(n){
  return String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");
}
function renderPager(){
  var el = document.getElementById("pager");
  var pages = Math.max(1, Math.ceil(total/pageSize));
  if(total === 0){ el.innerHTML = ""; return; }
  var unit = (curKind === "episodes") ? T.unitEpisodes : T.unitItems;
  // 只有一页时跳页没有意义，不显示——多一个控件就多一次疑问。
  var jump = pages > 1
    ? '<span class="jump">' + esc(T.pageJumpTo)
      + '<input id="pagerJump" type="text" inputmode="numeric" autocomplete="off" maxlength="7"'
      + ' aria-label="' + esc(T.pageJumpAria) + '" title="' + esc(fmt(T.pageJumpTitle, {n: pages})) + '"'
      + ' oninput="pagerJumpClean(this)" onkeydown="pagerJumpKey(event)">' + esc(T.pageJumpUnit)
      + '<button onclick="pagerJump()">' + esc(T.pageJumpBtn) + '</button></span>'
    : "";
  el.innerHTML = '<button onclick="pageTurn(-1)"' + (page===0?' disabled':'') + '>' + esc(T.pagePrev) + '</button>'
    + '<span>' + esc(fmt(T.pageInfo, {p: page+1, n: pages, c: fmtNum(total), unit: unit})) + '</span>'
    + '<button onclick="pageTurn(1)"' + (page>=pages-1?' disabled':'') + '>' + esc(T.pageNext) + '</button>'
    + jump;
}
function pageTurn(d){
  var p = page + d;
  if(p < 0 || p*pageSize >= total) return;
  page = p;
  if(curKind === "episodes") loadEpisodes(); else loadList();
  window.scrollTo(0, 0);
}
// 只留数字：粘贴 "第 3 页" 或含空格时也能用。
function pagerJumpClean(el){
  var v = String(el.value || "").replace(/[^0-9]/g, "");
  if(v !== el.value) el.value = v;
}
function pagerJumpKey(e){
  if(e && e.key === "Enter"){ e.preventDefault(); pagerJump(); }
}
function pagerJump(){
  var el = document.getElementById("pagerJump");
  if(!el) return;
  var digits = String(el.value || "").replace(/[^0-9]/g, "");
  el.value = "";
  if(!digits) return;
  var pages = Math.max(1, Math.ceil(total/pageSize));
  var p = parseInt(digits, 10);
  if(!(p > 0)) return;
  // 越界钳到边界而不是静默失败：输 999 的意图是「最后一页」，
  // 跳过去用户看到「第 500 / 500 页」自然就懂了。
  if(p > pages) p = pages;
  el.blur();
  if(p - 1 === page) return;
  page = p - 1;
  if(curKind === "episodes") loadEpisodes(); else loadList();
  window.scrollTo(0, 0);
}

function loadHome(){
  fetch("/api/home").then(function(r){return r.json();}).then(function(d){ homeRender(d); }).catch(function(){});
}

function homeRender(d){
  var el = document.getElementById("homebar");
  if(!el) return;
  el.style.display = "flex";
  var mb = function(n){ return (Number(n||0)/1048576).toFixed(1) + " MB"; };
  var srcTxt = srcLabel(d.source);
  var h = '<b>' + esc(T.homeTitle) + '</b><code>' + esc(d.dbPath) + '</code>';
  if(d.dbExists){
    h += '<span class="csub">' + mb(d.dbBytes)
      + (d.counts ? esc(fmt(T.homeCounts, {m: d.counts.memories, e: d.counts.episodes})) : '')
      + ' · ' + esc(srcTxt) + '</span>';
  } else {
    h += '<span class="csub warn">' + esc(T.homeMissing) + '</span>';
  }
  h += '<span class="sp"></span>';
  h += '<button onclick="homeMoveOpen()">' + esc(T.homeMoveBtn) + '</button>';
  h += '<button onclick="homeReveal()">' + esc(T.homeReveal) + '</button>';
  h += '<details><summary>' + esc(T.homeDetails) + '</summary><div class="hgrid">'
    + '<span>' + esc(T.homeProgramDir) + '</span><span>' + esc(d.programDir) + '</span>'
    + '<span>' + esc(T.homeDataDir) + '</span><span>' + esc(d.dataDir) + '</span>'
    + '<span>' + esc(T.homeSource) + '</span><span>' + esc(srcTxt) + '</span>'
    + '<span>' + esc(T.homeModelsDir) + '</span><span>' + esc(d.modelsDir) + (d.modelsExists ? '' : esc(T.homeNotDownloaded)) + '</span>'
    + '<span>' + esc(T.homeConfigFile) + '</span><span>' + esc(d.configPath) + '</span>'
    + '<span>' + esc(T.homeLastWrite) + '</span><span>' + (d.dbMtime ? esc(String(d.dbMtime).slice(0,19).replace("T"," ")) : '-') + '</span>'
    + (d.config ? '<span>' + esc(T.homeConfigBody) + '</span><span>' + esc(JSON.stringify(d.config)) + '</span>' : '')
    + '</div><div class="csub mt">' + T.homeMoveHint + '</div></details>';
  el.innerHTML = h;
}

function homeReveal(){
  fetch("/api/home/reveal", {method:"POST"}).then(function(r){return r.json();})
    .then(function(d){ if(!d || !d.ok) toast((d && d.error) || T.homeOpenFailed); })
    .catch(function(){ toast(T.homeOpenFailed); });
}

// 更改库位置：只解释、不代劳。
// 这里刻意**不做在线搬家** —— 服务自己是那个占着库文件的进程，让它边跑边复制，
// 复制出来的可能是半个库；而"先把自己停掉再回来收尾"要先杀进程再起进程，失败就是服务消失。
// 所以给的是三步命令：用户在终端里跑，每一步的成败他都看得见。
function homeMoveOpen(){ var el=document.getElementById("mv"); if(el) el.classList.add("on"); }
function homeMoveClose(){ var el=document.getElementById("mv"); if(el) el.classList.remove("on"); }
function homeMoveCopy(){
  // 命令的**唯一真源在 DOM**（上面那几个 pre），不从 JS 再抄一遍 ——
  // 抄一遍就多一处要改，而且模板字符串里的反斜杠要转义四次，最容易错的就是它。
  var nodes = document.querySelectorAll(".mvcmd");
  var parts = [];
  for(var i=0;i<nodes.length;i++) parts.push(nodes[i].textContent);
  // 反斜杠必须双写：这段 JS 长在模板字面量里，单写会被模板先吃掉（check-admin-html 拦这个）
  var text = parts.join("\\n");
  var fallback = function(){
    // 剪贴板 API 不可用时（非 secure context / 老浏览器）退回选中，用户手按 Ctrl+C
    var r = document.createRange();
    r.selectNodeContents(nodes[0]);
    var s = window.getSelection();
    s.removeAllRanges(); s.addRange(r);
    toast(T.homeMoveCopied);
  };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(function(){ toast(T.homeMoveCopied); }).catch(fallback);
  } else fallback();
}

function loadLedger(){
  fetch("/api/ledger").then(function(r){return r.json();}).then(function(d){ ledgerRender(d); }).catch(function(){});
}

// 账本文案的三条纪律：
//  1. -1（读不到）与 0（真的一条没用过）分开说 —— 否则平白告诉用户"你一条都没用上"。
//  2. 「没被召回」不是用户的错，也不该说得像故障：新记忆本来就要等话题撞上。
//  3. 只用 textContent 拼文案，不引 innerHTML —— 这里的数字全部来自本地库，
//     但"本地"不等于"可信输入"（库可以被任何进程改）。
function ledgerRender(d){
  // 千分位：26565 在 21px 下很难一眼读出量级，26,565 才行。
  // 注意：这段 JS 长在模板字面量里，正则的反斜杠必须双写，否则会被模板吃掉；
  // 另外**注释里也不能出现反引号**，否则会把模板提前闭合（整段报 Invalid character）。
  var nf = function(n){ return String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ","); };
  var put = function(id, v){
    var el = document.getElementById(id);
    if(!el) return;
    el.textContent = (v == null || v < 0) ? "—" : nf(v);
  };
  var note = document.getElementById("lgNote");
  var u = d && d.usage;
  if(!u){
    put("lgEp"); put("lgSess"); put("lgMem"); put("lgUsed"); put("lgHits"); put("lgLinks");
    if(note) note.textContent = (d && d.dbExists === false) ? T.ledgerNoteNoDb : T.ledgerNoteUnreadable;
    return;
  }
  put("lgEp", u.episodes); put("lgSess", u.sessions);
  put("lgMem", u.memories); put("lgUsed", u.used); put("lgHits", u.hits); put("lgLinks", u.links);
  // 强调色只在「真的用过」时出现：给 0 上色等于把"还没开始"喊成结论。
  var usedCell = document.getElementById("lgUsedCell");
  if(usedCell) usedCell.classList.toggle("hot", u.used > 0);
  if(!note) return;
  if(u.memories <= 0){
    note.textContent = T.ledgerNoteNoMemories;
    return;
  }
  var unused = u.memories - u.used;
  var all = unused <= 0;
  // 三种口径 × 两种收尾 = 六句完整话。不做「主干 + 从句拼接」：英文的从句
  // 要跟着主干改语序，拼出来的句子两种语言里总有一种是错的。
  var s;
  if(u.episodes < 0) s = all ? T.ledgerNoEpAll : T.ledgerNoEpSome;
  else if(u.episodes === 0) s = all ? T.ledgerNoEpisodesAll : T.ledgerNoEpisodesSome;
  else s = all ? T.ledgerFullAll : T.ledgerFullSome;
  note.textContent = fmt(s, { ep: nf(u.episodes), sess: nf(u.sessions), mem: nf(u.memories), unused: nf(unused) });
}

function loadCloud(){
  fetch("/api/cloud").then(function(r){return r.json();}).then(function(d){ cloudRender(d); }).catch(function(){});
}

function cloudRender(d){
  var el = document.getElementById("cloudbar");
  el.style.display = "block";
  var bound = !!d.hasConfig, on = !!d.enabled;
  var led = document.getElementById("led"), ledTxt = document.getElementById("ledTxt");
  if(led) led.className = on ? "led cloud" : "led";
  if(ledTxt) ledTxt.textContent = on ? T.cloudMode : T.localMode;
  var h = '<div class="crow">';
  if(bound && on){
    var nameTxt = d.nameKnown ? esc(d.label) : (d.orgId ? esc(d.orgId) : esc(T.bound));
    h += '<span class="cmode"><span class="dot cloud"></span>' + esc(T.cloudMode) + '</span>'
      + '<span>' + fmt(T.cloudWritesTo, {org: nameTxt})
      + (d.nameKnown && d.orgId ? ' <span class="csub">(' + esc(d.orgId) + ')</span>' : '')
      + (d.deviceName ? ' · ' + esc(d.deviceName) : '')
      + (d.boundAt ? ' <span class="csub">' + esc(fmt(T.cloudBoundAt, {date: String(d.boundAt).slice(0,10)})) + '</span>' : '')
      + '</span><span class="sp"></span>'
      + '<button onclick="cloudSwitch(false)">' + esc(T.cloudToLocal) + '</button>'
      + '<button class="dgr" onclick="cloudUnbind()">' + esc(T.unbind) + '</button>';
  } else if(bound){
    h += '<span class="cmode"><span class="dot local"></span>' + esc(T.localMode) + '</span>'
      + '<span>' + T.localKeepKey + '</span><span class="sp"></span>'
      + '<button class="pri" onclick="cloudSwitch(true)">' + esc(T.cloudToCloud) + '</button>'
      + '<button class="dgr" onclick="cloudUnbind()">' + esc(T.unbind) + '</button>';
  } else {
    h += '<span class="cmode"><span class="dot local"></span>' + esc(T.localMode) + '</span>'
      + '<span>' + esc(T.localUnbound) + '</span>';
  }
  h += '</div>';

  h += '<details class="cbind"' + (bound ? '' : ' open') + '><summary>'
    + esc(bound ? T.keyChange : T.keyFill)
    + '</summary>'
    + '<div class="crow">'
    + '<input type="password" id="ckey" autocomplete="off" spellcheck="false" placeholder="' + esc(T.keyPh) + '">'
    + '<button class="pri" onclick="cloudBindKey()">' + esc(T.connect) + '</button>'
    + '</div>'
    + '<div class="crow mt">'
    + '<input type="text" id="capi" spellcheck="false" placeholder="' + esc(fmt(T.apiPh, {api: d.apiBase || ''})) + '">'
    + '</div>'
    + '<div class="csub mt">' + esc(T.keyHintBefore)
    + (d.consoleUrl ? fmt(T.keyHintConsoleLine, {link: '<a href="' + esc(d.consoleUrl) + '" target="_blank" rel="noopener">' + esc(T.keyHintConsole) + '</a>'}) : '')
    + T.keyHintAfter + '</div>'
    + '</details>';

  h += '<div class="cloudhint">' + T.cloudRestartHint + '</div>';
  el.innerHTML = h;
}

function cloudSwitch(toCloud){
  fetch(toCloud ? "/api/cloud/enable" : "/api/cloud/disable", {method:"POST"})
    .then(function(r){return r.json();}).then(function(d){
      if(d && d.ok){ toast(toCloud ? T.toastSwitchedCloud : T.toastSwitchedLocal); loadCloud(); }
      else toast((d && d.error) || T.toastSwitchFailed);
    }).catch(function(){ toast(T.toastSwitchReqFailed); });
}

function cloudBindKey(){
  var kEl = document.getElementById("ckey");
  var aEl = document.getElementById("capi");
  var key = kEl ? kEl.value.trim() : "";
  if(!key){ toast(T.toastNeedKey); if(kEl) kEl.focus(); return; }
  var body = { key: key };
  if(aEl && aEl.value.trim()) body.apiBase = aEl.value.trim();
  if(kEl) kEl.value = "";   // 立刻清空：密钥不留在输入框里等下一次截图
  fetch("/api/cloud/bind-key",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})
    .then(function(r){return r.json();}).then(function(d){
      if(d && d.ok){ toast(fmt(T.toastConnected, {label: d.label || T.bound})); loadCloud(); }
      else toast((d && d.error) || T.toastConnectFailed);
    }).catch(function(){ toast(T.toastConnectReqFailed); });
}

function cloudUnbind(){
  if(!confirm(T.confirmUnbind)) return;
  fetch("/api/cloud/unbind",{method:"POST"}).then(function(r){return r.json();}).then(function(d){
    if(d && d.ok){ toast(T.toastUnbound); loadCloud(); }
    else toast((d && d.error) || T.toastUnbindFailed);
  }).catch(function(){ toast(T.toastReqFailed); });
}

function loadStats(){
  fetch("/api/stats").then(function(r){return r.json();}).then(function(s){
    var parts = [fmt(T.statsMemories, {n: s.total})];
    (s.byKind||[]).forEach(function(t){ parts.push(fmt(T.statsKind, {kind: kindLabel(t.kind), n: t.c})); });
    var ep = s.episodes || {};
    if(ep.total) parts.push(fmt(T.statsEpisodes, {n: ep.total, sess: ep.sessions}));
    // 记忆层最近一次写入距今多久 —— 直接回答「为什么看到的都是几天前的」
    var dist = s.distill || {};
    if(dist.ageDays !== null && dist.ageDays !== undefined){
      parts.push(dist.ageDays <= 0 ? T.statsDistillToday : fmt(T.statsDistillDays, {n: dist.ageDays, date: String(dist.lastMemoryLocal||"").slice(0,10)}));
    }
    var doms = (s.domains||[]).map(function(d){ return d.domain+"("+d.c+")"; }).join(T.sepList);
    if(doms) parts.push(fmt(T.statsDomains, {list: doms}));
    parts.push(fmt(T.statsDevices, {list: s.devices.join(T.sepList)}));
    document.getElementById("stats").textContent = parts.join(T.sepMd);
    distillRender(dist);
    var sel = document.getElementById("epSrc");
    if(sel && !sel.getAttribute("data-filled")){
      var srcs = ep.sources || [];
      var h = '<option value="">' + esc(T.allSources) + '</option>';
      for(var i=0;i<srcs.length;i++){
        h += '<option value="'+esc(srcs[i].source)+'">' + esc(fmt(T.srcOption, {src: srcs[i].source, n: srcs[i].c})) + '</option>';
      }
      sel.innerHTML = h;
      sel.setAttribute("data-filled","1");
    }
  });
}

// 「记忆层停在那儿了」提示条。判定在服务端（src/web/distill.ts，纯函数、可单测），
// 这里只渲染 —— 前端算天数会因为时区/时钟漂移和 API 说法打架。
var DIST_ICON = '<svg class="ti" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.4 2.4h9.2v11.2H3.4z"/><path d="M5.6 5.6h4.8M5.6 8.1h4.8M5.6 10.6h3"/></svg>';
function distillRender(d){
  var el = document.getElementById("distillbar"); if(!el) return;
  var h = d && d.hint;
  if(!h){ el.className = "tipbar"; el.innerHTML = ""; return; }
  el.className = "tipbar on " + (h.tone === "warn" ? "warn" : "off");
  el.innerHTML = DIST_ICON
    + '<div class="tb"><b>' + esc(h.title) + '</b><i>' + esc(h.detail) + '</i></div>'
    + '<button class="lk" onclick="setKind(&#39;episodes&#39;)">' + esc(T.lookAtEpisodes) + '</button>';
}

function setTabs(k){
  var btns = document.querySelectorAll("#filterbar .fbtn");
  for(var i=0;i<btns.length;i++){ btns[i].className = "fbtn" + (btns[i].getAttribute("data-kind")===k ? " on" : ""); }
}
function showSessionBar(){
  var b = document.getElementById("sessbar");
  b.style.display = "flex";
  document.getElementById("sessLabel").textContent = fmt(T.sessionLabel, {sid: curSession});
}
function hideSessionBar(){ document.getElementById("sessbar").style.display = "none"; }

function setKind(k){
  curKind = k;
  if(curSession){ curSession = null; hideSessionBar(); }
  page = 0;
  setTabs(k);
  var isEp = (k === "episodes");
  document.getElementById("epbar").style.display = isEp ? "flex" : "none";
  document.getElementById("purgebox").style.display = isEp ? "none" : "";
  if(isEp){
    epQ = document.getElementById("q").value.trim();
    epSession = null;
    epFilterSync();
    loadEpisodes();
    return;
  }
  epQ = ""; epSession = null;
  document.getElementById("q").value = "";
  if(k==="vault"){ loadVault(); } else { loadList(); }
}

var epQ = "", epSource = "", epDay = "", epSession = null;

function epFilterSync(){
  var info = document.getElementById("epInfo");
  var bits = [];
  if(epSession) bits.push(fmt(T.epFilterSession, {sid: epSession.slice(0,16)}));
  if(epQ) bits.push(fmt(T.epFilterQuery, {q: epQ}));
  if(epDay) bits.push(fmt(T.epFilterDay, {day: epDay}));
  if(epSource) bits.push(fmt(T.epFilterSource, {src: epSource}));
  info.textContent = bits.length ? fmt(T.epFilterPrefix, {bits: bits.join(T.epFilterJoin)}) : "";
}
function epFilterChange(){
  epSource = document.getElementById("epSrc").value || "";
  epDay = document.getElementById("epDay").value || "";
  page = 0;
  epFilterSync();
  loadEpisodes();
}
function epClear(){
  epSource = ""; epDay = ""; epQ = ""; epSession = null;
  document.getElementById("epSrc").value = "";
  document.getElementById("epDay").value = "";
  document.getElementById("q").value = "";
  page = 0;
  epFilterSync();
  loadEpisodes();
}
function epSessFromEl(el){
  var sid = el.getAttribute("data-sid");
  if(!sid) return;
  epSession = sid;
  page = 0;
  epFilterSync();
  loadEpisodes();
  window.scrollTo(0, 0);
}

function loadEpisodes(){
  var u = "/api/episodes?limit="+pageSize+"&offset="+(page*pageSize);
  if(epQ) u += "&q="+encodeURIComponent(epQ);
  if(epSource) u += "&source="+encodeURIComponent(epSource);
  if(epDay) u += "&day="+encodeURIComponent(epDay);
  if(epSession) u += "&session="+encodeURIComponent(epSession);
  fetch(u).then(function(r){return r.json();}).then(function(d){
    total = d.total || 0;
    renderEpisodes(d.items||[], d.filter||{});
    renderPager();
  }).catch(function(){ toast(T.toastEpLoadFailed); });
}

function renderEpisodes(items, f){
  var el = document.getElementById("list");
  if(!items.length){
    el.innerHTML = '<div class="empty">'
      + esc(f && (f.q||f.day||f.source||f.session) ? T.emptyEpFiltered : T.emptyEpNone)
      + '</div>';
    return;
  }
  var h = "";
  for(var i=0;i<items.length;i++){
    var e = items[i];
    var isU = (e.role === "user");
    var safeSid = String(e.sessionId||"").replace(/["']/g, "");
    var meta = '<span class="badge '+(isU?"ep-u":"ep-a")+'">'+esc(isU?T.roleMe:T.roleAi)+'</span>'
      + '<span>#'+e.id+'</span>'
      + '<span>'+fmtTime(e.recordedAt)+'</span>'
      + '<span class="badge">'+esc(e.source||"?")+'</span>';
    if(e.chars > 240) meta += '<span class="window">'+esc(fmt(T.charsHint, {n: e.chars}))+'</span>';
    if(safeSid) meta += '<span class="badge" data-sid="'+esc(safeSid)+'" onclick="event.stopPropagation();epSessFromEl(this)">'+esc(safeSid.slice(0,14))+(safeSid.length>14?"…":"")+' ↗</span>';
    h += '<div class="card ep '+(isU?"u":"a")+'" data-eid="'+e.id+'">'
      + '<div class="meta">'+meta+'</div>'
      + '<div class="content">'+esc(e.preview||"")+'</div></div>';
  }
  el.innerHTML = h;
}

function epToggle(card){
  var full = card.querySelector(".epfull");
  if(full){ card.removeChild(full); return; }
  var id = card.getAttribute("data-eid");
  if(!id) return;
  var ph = document.createElement("div");
  ph.className = "epfull eploading";
  ph.textContent = T.loading;
  card.appendChild(ph);
  fetch("/api/episode?id="+encodeURIComponent(id))
    .then(function(r){return r.json();})
    .then(function(d){
      if(!d.item){ ph.textContent = (d.error || T.loadFailed); return; }
      ph.className = "epfull";
      ph.textContent = d.item.content;   // textContent 而非 innerHTML：原话原样呈现，不解析任何标记
    })
    .catch(function(){ ph.textContent = T.loadFailed; });
}

function secBadge(escapedText){
  return String(escapedText).replace(/\\[\\[xbb_secret_id:(\\d+)\\]\\]/g, function(_m, n){
    return '<span class="badge lock">🔑 #' + n + '</span>';
  });
}
function loadVault(){
  document.getElementById("pager").innerHTML = "";
  fetch("/api/vault").then(function(r){return r.json();}).then(function(d){
    var el = document.getElementById("list");
    if(!d.items || !d.items.length){
      el.innerHTML = '<div class="empty">' + esc(T.emptyVault) + '</div>';
      return;
    }
    var h = "";
    for(var i=0;i<d.items.length;i++){
      var s = d.items[i];
      var refTxt = s.refs > 0 ? esc(fmt(T.refsSome, {n: s.refs})) : '<span class="dng">' + esc(T.refsNone) + '</span>';
      h += '<div class="card static">'
        + '<div class="meta">'
        + '<span class="badge vault">🔑 #'+s.id+'</span>'
        + '<span>'+esc(fmt(T.vaultValue, {mask: s.mask}))+'</span>'
        + '<span>'+(s.label ? esc(fmt(T.vaultLabel, {label: s.label})) : '<em>'+esc(T.vaultNoLabel)+'</em>')+'</span>'
        + '<span>'+fmtTime(s.updated_at)+'</span>'
        + '<span class="badge">'+refTxt+'</span>'
        + '</div>'
        + '<div class="acts l mt">'
        + '<button onclick="vaultEditValue('+s.id+')">'+esc(T.vaultEditValue)+'</button>'
        + '<button onclick="vaultEditLabel('+s.id+')">'+esc(T.vaultEditLabel)+'</button>'
        + '<button class="dgr" onclick="vaultDel('+s.id+')">'+esc(T.del)+'</button>'
        + '</div></div>';
    }
    el.innerHTML = h;
  });
}
function vaultEditValue(id){
  var v = prompt(T.promptNewValue);
  if(v === null) return;
  if(!v.trim()){ toast(T.toastValueEmpty); return; }
  fetch("/api/vault/update",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:id,value:v.trim()})})
    .then(function(r){return r.json();}).then(function(d){ if(d.ok){ toast(T.toastValueChanged); loadVault(); } else { toast(d.error||T.toastFailed); } });
}
function vaultEditLabel(id){
  var v = prompt(T.promptNewLabel);
  if(v === null) return;
  fetch("/api/vault/update",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:id,label:v})})
    .then(function(r){return r.json();}).then(function(d){ if(d.ok){ toast(T.toastSaved); loadVault(); } else { toast(d.error||T.toastFailed); } });
}
function vaultDel(id){
  if(!confirm(fmt(T.confirmVaultDelete, {id: id}))) return;
  fetch("/api/vault/delete",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:id})})
    .then(function(r){return r.json();}).then(function(d){ if(d.ok){ toast(T.toastDeleted); loadVault(); } else { toast(d.error||T.toastFailed); } });
}

function doSession(){
  var sid = document.getElementById("q").value.trim();
  if(!sid){ toast(T.toastPasteSession); return; }
  if(curKind === "episodes"){
    epSession = sid.replace(/["']/g, "");
    epQ = "";
    page = 0;
    epFilterSync();
    loadEpisodes();
    window.scrollTo(0, 0);
    return;
  }
  viewSession(sid);
}
function viewSession(sid){
  if(!sid) return;
  curSession = String(sid).replace(/["']/g, "");
  curKind = "all";
  page = 0;
  setTabs("all");
  document.getElementById("q").value = curSession;
  showSessionBar();
  closeModal();
  loadList();
  window.scrollTo(0, 0);
}
function exitSession(){
  curSession = null;
  hideSessionBar();
  document.getElementById("q").value = "";
  page = 0;
  loadList();
}
function sessFromEl(el){
  var sid = el.getAttribute("data-sid");
  if(sid) viewSession(sid);
}

function loadList(){
  var u = "/api/list?limit="+pageSize+"&offset="+(page*pageSize);
  if(curSession) u += "&session="+encodeURIComponent(curSession);
  else u += "&kind="+encodeURIComponent(curKind);
  fetch(u).then(function(r){return r.json();}).then(function(d){
    total = d.total;
    renderList(d.items);
    renderPager();
  });
}

function doSearch(){
  var q = document.getElementById("q").value.trim();
  if(curKind === "episodes"){
    epQ = q;
    epSession = null;
    page = 0;
    epFilterSync();
    loadEpisodes();
    return;
  }
  if(!q){ page = 0; if(curSession){ curSession=null; hideSessionBar(); } loadList(); return; }
  curSession = null; hideSessionBar();
  document.getElementById("pager").innerHTML = "";
  fetch("/api/search?q="+encodeURIComponent(q)).then(function(r){return r.json();}).then(function(d){
    renderList(d.hits);
    if(!d.hits.length) toast(T.toastNoHits);
  });
}
document.getElementById("q").addEventListener("keydown", function(e){ if(e.key==="Enter") doSearch(); });

function openEdit(id){
  fetch("/api/get?id="+id).then(function(r){return r.json();}).then(function(d){
    if(d.error){ toast(d.error); return; }
    curId = id;
    var m = d.memory;
    curSystem = !!m.system;
    document.getElementById("mTitle").textContent = fmt(T.memoryTitle, {id: String(m.id).slice(0,8)});
    var meta = kindBadge(m);
    if((!m.kind || m.kind==="memory") && m.type && m.type!=="fact") meta += '<span class="badge">'+badge(m.type)+'</span>';
    meta += '<span>'+fmtTime(m.occurred_at||m.recorded_at)+'</span><span>'+esc(m.device||"")+'</span>';
    if(m.dscope) meta += '<span>scope: '+esc(m.dscope)+'</span>';
    if(m.domain) meta += '<span class="domain">'+esc(fmt(T.domainTag,{d:m.domain}))+'</span>';
    if(m.session_id){
      var safeSid = String(m.session_id).replace(/["']/g, "");
      meta += '<span class="badge" data-sid="'+esc(safeSid)+'" onclick="event.stopPropagation();sessFromEl(this)">'+esc(fmt(T.sessionBadge,{sid:m.session_id}))+'</span>';
    }
    if(m.starts_at) meta += '<span class="window">'+esc(fmt(T.startsAt,{t:m.starts_at}))+'</span>';
    if(m.expires_at) meta += '<span class="window'+(expired(m)?' expired':'')+'">'+(expired(m)?esc(T.expiredTag):esc(T.untilTag))+esc(m.expires_at)+'</span>';
    if(m.kind==="directive" && m.similar_sessions>0) meta += '<span class="window">'+esc(fmt(T.similarSessionsN,{n:m.similar_sessions}))+'</span>';
    if(m.hit_count>0) meta += '<span class="badge">'+esc(fmt(T.hitCount,{n:m.hit_count}))+'</span>';
    if(m.superseded_by) meta += '<span class="badge" data-open="'+esc(m.superseded_by)+'">'+esc(fmt(T.supersededBy,{id:String(m.superseded_by).slice(0,8)}))+'</span>';
    document.getElementById("mMeta").innerHTML = meta;
    document.getElementById("mOrig").innerHTML = secBadge(esc(m.content));
    document.getElementById("mEdit").value = m.content;
    document.getElementById("mTerms").innerHTML = (d.terms||[]).map(function(t){return "<span>"+esc(t.term)+"</span>";}).join("");
    var lh = "";
    (d.linksOut||[]).forEach(function(l){ lh += '<div class="linkrow">→ '+esc(l.relation)+' #'+l.id+' '+esc(l.content.slice(0,60))+'</div>'; });
    (d.linksIn||[]).forEach(function(l){ lh += '<div class="linkrow">← '+esc(l.relation)+' #'+l.id+' '+esc(l.content.slice(0,60))+'</div>'; });
    document.getElementById("mLinks").innerHTML = lh;
    var ch = d.chain||[];
    document.getElementById("mChainHead").innerHTML = ch.length ? esc(fmt(T.chainHead, {n: ch.length})) : "";
    document.getElementById("mChain").innerHTML = ch.map(function(c){
      return '<div class="linkrow">'+(c.current?'<b class="cl">'+esc(T.chainCurrent)+'</b>':esc(T.chainHistory))+' <span data-open="'+esc(c.id)+'">'+esc(String(c.content).slice(0,50))+'</span>'+(c.occurredAt?' <span class="window">'+esc(c.occurredAt)+'</span>':'')+'</div>';
    }).join("");
    var rl = d.related||[];
    document.getElementById("mRelHead").innerHTML = rl.length ? esc(fmt(T.relatedHead, {n: rl.length})) : "";
    document.getElementById("mRel").innerHTML = rl.map(function(r){
      var bar = ""; for(var i=0;i<Math.round((r.weight||0)*10);i++) bar += "▎";
      return '<div class="linkrow">'+esc(r.relation)+' <span class="cl">'+bar+'</span> '+(r.weight||0).toFixed(1)+' <span data-open="'+esc(r.id)+'">'+esc(String(r.content).slice(0,40))+'</span></div>';
    }).join("");
    document.getElementById("btnDel").style.display = curSystem ? "none" : "";
    document.getElementById("ov").classList.add("on");
  });
}
function closeModal(){ document.getElementById("ov").classList.remove("on"); curId = null; }
function saveEdit(){
  var content = document.getElementById("mEdit").value.trim();
  if(!content || !curId) return;
  fetch("/api/update",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:curId,content:content})})
    .then(function(r){return r.json();}).then(function(d){
      if(d.ok){ toast(T.toastSaved); closeModal(); refresh(); } else { toast(d.error||T.toastSaveFailed); }
    });
}
function delCur(){
  if(!curId) return;
  if(!confirm(fmt(T.confirmDelete, {id: curId}))) return;
  fetch("/api/delete",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:curId})})
    .then(function(r){return r.json();}).then(function(d){
      if(d.ok){ toast(T.toastDeleted); closeModal(); refresh(); } else { toast(d.error||T.toastDeleteFailed); }
    });
}
function refresh(){
  loadStats();
  if(curKind === "episodes"){ loadEpisodes(); return; }
  if(document.getElementById("q").value.trim()) doSearch();
  else { page = 0; loadList(); }
}

document.getElementById("ov").addEventListener("click", function(e){ if(e.target===this) closeModal(); });

var pPreview = null;
function pModeChange(){
  var m = document.getElementById("pMode").value;
  document.getElementById("pIn1").type = (m==="time") ? "date" : "text";
  document.getElementById("pIn1").style.display = (m==="session"||m==="time") ? "" : "none";
  document.getElementById("pIn2").style.display = m==="time" ? "" : "none";
  document.getElementById("pDom").style.display = m==="domain" ? "" : "none";
  document.getElementById("pIn3").style.display = m==="hits" ? "" : "none";
  document.getElementById("pText").style.display = m==="all" ? "" : "none";
  document.getElementById("pResult").style.display = "none";
  pPreview = null;
  document.getElementById("pIn1").value = "";
  document.getElementById("pIn2").value = "";
  if(m==="time"){ document.getElementById("pIn1").title = T.startDate; document.getElementById("pIn2").title = T.endDate; }
  if(m==="domain"){
    var sel = document.getElementById("pDom");
    sel.innerHTML = '<option value="">' + esc(T.purging) + '</option>';
    fetch("/api/stats").then(function(r){return r.json();}).then(function(s){
      var doms = (s.domains||[]).filter(function(d){ return d.domain!=="小本本默认约束"; });
      sel.innerHTML = doms.length
        ? doms.map(function(d){ return '<option value="'+esc(d.domain)+'">' + esc(fmt(T.domainOption, {d: d.domain, n: d.c})) + '</option>'; }).join("")
        : '<option value="">' + esc(T.noCustomDomain) + '</option>';
    });
  }
}
function pParams(){
  var m = document.getElementById("pMode").value;
  var b = { mode: m };
  if(m==="session") b.sessionId = document.getElementById("pIn1").value.trim();
  if(m==="time"){ b.from = document.getElementById("pIn1").value.trim(); b.to = document.getElementById("pIn2").value.trim(); }
  if(m==="domain") b.domain = document.getElementById("pDom").value;
  if(m==="hits") b.maxHits = parseInt(document.getElementById("pIn3").value, 10);
  if(m==="all") b.typeText = document.getElementById("pText").value.trim();
  return b;
}
function pPurgePreview(){
  var b = pParams();
  fetch("/api/purge/preview",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)})
    .then(function(r){return r.json();}).then(function(d){
      var el = document.getElementById("pResult");
      el.style.display = "block";
      if(d.error){ el.innerHTML = esc(d.error); pPreview = null; return; }
      pPreview = b;
      var h = '<div class="ptitle">' + fmt(T.purgeWillDelete, {n: d.total, desc: esc(d.desc)}) + '</div>';
      (d.sample||[]).forEach(function(s){
        h += '<div class="srow">' + fmt(T.purgeSampleRow, {id: s.id, hits: (s.hit_count||0), date: esc(s.recorded_at||""), content: esc(String(s.content).slice(0,60))}) + '</div>';
      });
      if(d.total > (d.sample||[]).length) h += '<div class="srow">' + esc(T.purgeMore) + '</div>';
      h += '<div class="acts l"><button class="dgr" onclick="pPurgeExec()">' + esc(T.purgeConfirmBtn) + '</button></div>';
      el.innerHTML = h;
      if(d.total===0){ el.innerHTML = esc(T.purgeNothing); pPreview = null; }
    });
}
function pPurgeExec(){
  if(!pPreview){ toast(T.toastPreviewFirst); return; }
  var b = pParams();
  b.confirm = "DELETE";
  if(!confirm(T.confirmPurge)) return;
  fetch("/api/purge",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)})
    .then(function(r){return r.json();}).then(function(d){
      if(d.ok){ toast(fmt(T.toastPurged, {n: d.deleted})); pPreview = null; document.getElementById("pResult").style.display = "none"; refresh(); }
      else toast(d.error||T.toastDeleteFailed);
    });
}

document.addEventListener("click", function(e){
  var t = e.target;
  if(!t || !t.closest) return;
  if(t.closest(".epfull")) return;
  var ep = t.closest("[data-eid]");
  if(ep){ epToggle(ep); return; }
  var el = t.closest("[data-open]");
  if(el){ closeModal(); openEdit(el.getAttribute("data-open")); }
});
function loadUpdate(){
  fetch("/update-check").then(function(r){return r.json();}).then(function(d){
    var el = document.getElementById("updatebar");
    if(!el) return;
    if(!d || !d.enabled || !d.latest){ el.style.display = "none"; return; }
    if(d.applied){
      el.style.display = "flex";
      el.innerHTML = '<b>' + esc(fmt(T.updateReady, {v: d.latest})) + '</b><span>' + esc(T.updateRestart) + '</span>';
      return;
    }
    if(!d.available){ el.style.display = "none"; return; }
    el.style.display = "flex";
    el.innerHTML = '<b>' + esc(fmt(T.updateFound, {v: d.latest})) + '</b>'
      + '<span>' + esc(fmt(T.updateAsk, {current: d.current, latest: d.latest})) + '</span>'
      + '<span class="sp"></span>'
      + '<button class="pri" onclick="doUpdate()">' + esc(T.updateNow) + '</button>'
      + '<button onclick="dismissUpdate(\\'' + esc(d.latest) + '\\')">' + esc(T.updateLater) + '</button>';
  }).catch(function(){});
}
function doUpdate(){
  var el = document.getElementById("updatebar");
  if(el) el.innerHTML = esc(T.updateDownloading);
  fetch("/update", {method:"POST"}).then(function(r){return r.json();}).then(function(d){
    var st = d && d.result && d.result.status;
    if(st === "swapped") toast(T.toastUpdateReady);
    else if(st === "up_to_date") toast(T.toastUpToDate);
    else toast(fmt(T.toastUpdateIncomplete, {reason: (d && d.result && (d.result.reason || d.result.status)) || T.unknown}));
    loadUpdate();
  }).catch(function(){ toast(T.toastUpdateReqFailed); loadUpdate(); });
}
function dismissUpdate(v){
  fetch("/update-dismiss", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({version:v})})
    .then(function(){ document.getElementById("updatebar").style.display = "none"; });
}
var ING_ICON = '<svg class="ti" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.3C6.8 2.2 5 1.9 3 2.1v10.2c2-.2 3.8.1 5 1.1 1.2-1 3-1.3 5-1.1V2.1c-2-.2-3.8.1-5 1.2Z"/><path d="M8 3.3v10.1"/></svg>';
function loadIngest(){ fetch("/api/ingest").then(function(r){return r.json();}).then(ingestRender).catch(function(){}); }
function ingestHide(el){ el.className = "tipbar"; el.innerHTML = ""; delete el.dataset.m; }
function ingestRender(d){
  var el = document.getElementById("tipbar"); if(!el) return;
  if(!d || !d.active) return ingestHide(el);
  // 新一批原话进来了：只在「上次观察到的时刻」变了时提一次，别每次轮询都弹
  if(ingSeenAt && d.lastRunAt && d.lastRunAt !== ingSeenAt && d.lastInserted > 0 && !d.running){
    toast(fmt(T.toastIngested, {n: d.lastInserted}));
    if(curKind === "episodes") loadEpisodes();
  }
  if(d.lastRunAt) ingSeenAt = d.lastRunAt;
  // 跑得快就别弹（见 docs/admin-ui.md §3.4）
  var busy = d.running && (d.runningMs || 0) > 2000;
  var mode = !d.enabled ? "off" : busy ? "busy" : (d.failStreak >= 2 ? "warn" : (ingDismissed ? "" : "tip"));
  if(!mode) return ingestHide(el);
  if(el.dataset.m === mode){ el.className = "tipbar on " + mode; return; } // 同态不重绘，避免轮询闪烁
  el.className = "tipbar on " + mode; el.dataset.m = mode;
  var body = "", acts = "";
  if(mode === "busy"){
    body = '<b>' + esc(T.ingestBusyTitle) + '</b><i>' + esc(T.ingestBusyBody) + '</i>';
  } else if(mode === "off"){
    body = '<b>' + esc(T.ingestOffTitle) + '</b><i>' + esc(T.ingestOffBody) + '</i>';
    acts = '<button class="lk" onclick="ingestToggle(true)">' + esc(T.ingestReopen) + '</button>';
  } else if(mode === "warn"){
    body = '<b>' + esc(fmt(T.ingestWarnTitle, {n: d.failStreak})) + '</b><i>' + esc(d.lastError || T.ingestUnknownReason) + '</i>';
    acts = '<button class="lk" onclick="ingestToggle(true)">' + esc(T.ingestRetry) + '</button>';
  } else {
    body = '<b>' + esc(T.ingestTipTitle) + '</b><i>' + esc(T.ingestTipBody) + '</i>';
    acts = '<button class="lk" onclick="ingestDismiss()">' + esc(T.ingestGotIt) + '</button><button class="lk mute" onclick="ingestToggle(false)">' + esc(T.ingestDisable) + '</button>';
  }
  el.innerHTML = (mode === "busy" ? '<span class="pulse"></span>' : ING_ICON) + '<div class="tb">' + body + '</div>' + acts;
}
function ingestDismiss(){ ingDismissed = true; try { localStorage.setItem("xbb.tip.ingest","1"); } catch(e){} loadIngest(); }
function ingestToggle(on){
  var keep = function(){ ingDismissed = true; try { localStorage.setItem("xbb.tip.ingest","1"); } catch(e){} };
  fetch("/api/ingest", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({enabled:on})})
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok){ toast(d && d.error === "ingest_unavailable" ? T.toastIngestUnsupported : T.toastIngestNoEffect); return loadIngest(); }
      keep(); toast(on ? T.toastIngestOn : T.toastIngestOff); ingestRender(d);
    }).catch(function(){ toast(T.toastReqFailed); });
}
loadHome(); loadLedger(); loadCloud(); loadStats(); loadList(); loadUpdate(); loadIngest();
// 5 秒一轮很够用：采集是分钟级的节奏，轮询再密只是白白占用服务端的空闲判定
setInterval(function(){ if(!document.hidden) loadIngest(); }, 5000);

</script>
</body>
</html>`;
}
