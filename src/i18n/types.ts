// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Copyright (C) 2026 世纪之城（广州）信息科技有限公司 (SJI)

/**
 * 语言字典的**唯一契约**。
 *
 * 为什么是显式 interface 而不是 `type Dict = typeof zh`：
 *   后者要 `types.ts` 反向 import `zh.ts`，而 `zh.ts` 又要 import 这个类型 —— 循环。
 *   显式声明虽然多写一遍，但它同时是一份「哪些话术已纳入多语言」的清单，看这一个文件
 *   就知道覆盖面，不用去翻两个语言包做差集。
 *
 * 为什么字典里允许函数：
 *   中文的「条 / 场 / 次」是量词，英文的 "1 memory / 2 memories" 是复数变化，
 *   用 `"{n} 条"` 这种占位符模板去拼，两种语言必有一种别扭。让每个语言自己决定整句，
 *   是唯一能让两边都读起来像人话的办法。代价是文案不能做静态抽取 —— 可接受，
 *   这些字符串本来也不会被 CAT 工具处理。
 */

import type { HelpDict } from "./help/types";
import type { AdminDict } from "./admin/types";

export type { HelpDict, AdminDict };

export type Lang = "zh" | "en";

export interface Dict {
  /** 语言名在**当前**语言下的写法（语言切换器要列自己，所以不能都写成中文） */
  langNames: Record<Lang, string>;

  /** 帮助文案（判据见 `help/types.ts` 顶部：谁读它，不是"是不是字符串"） */
  help: HelpDict;

  /**
   * 组织显示名。
   *
   * 服务端只下发 `orgKind`（personal / company），展示名是**客户端折出来的**——
   * 所以它不是数据，是文案，会出现在 `xbb cloud`、托盘悬浮提示与管理页上。
   */
  org: {
    personalSpace: string;
  };

  /** 管理页（`xbb serve` 网页）文案 —— 含服务端渲染、API 错误与内联脚本三块 */
  admin: AdminDict;

  /**
   * 开始菜单 / 应用菜单里的快捷方式描述（Windows 的「备注」栏、Linux 的 `Comment=`）。
   * 鼠标悬停就看得见，属于界面。快捷方式**名字**是品牌名，不翻。
   */
  shortcut: {
    description: string;
  };

  banner: {
    /** 版本行里「构建 <时刻>」的那个词 */
    built: string;
    /** 版本行里「指纹 <hash>」的那个词 */
    fingerprint: string;
    /** 版权行里「官方站点 <url>」的那个词 */
    site: string;
  };

  langCmd: {
    current: string;
    choices: string;
    switchHint: string;
    storedAt: (path: string) => string;
    envOverride: string;
    /** `XBB_LANG` 正在生效时追加的一行 —— 否则用户敲完 `xbb lang en` 会发现"没变化" */
    envActive: (value: string) => string;
    switched: (tag: Lang) => string;
    /** 写进配置了，但环境变量压着它 —— 必须说清"为什么看起来没生效" */
    switchedButEnvWins: (tag: Lang, env: string) => string;
    unknown: (input: string) => string;
  };

  stats: {
    labels: {
      file: string;
      memories: string;
      recalled: string;
      links: string;
      transcripts: string;
    };
    /** 「103.2 MB · 最后写入 2026-11-20 22:00」 */
    meta: (sizeMb: string, when: string) => string;
    memories: (n: string) => string;
    recalled: (used: string, hits: string) => string;
    links: (n: string) => string;
    transcripts: (episodes: string, sessions: string) => string;
    adminHint: (url: string) => string;
    /** 数字读不到时显示的词 —— 绝不显示 0（0 是结论，不是未知） */
    unreadable: string;
    /**
     * 检索健康摘要（`search_stats` 表）。
     *
     * 整句都做成函数而不是「标签 + 值」两段：四种语言里中英文的语序本来就不同，
     * 拼半句会让英文变成「Latency 中位 …」这种杂交。宽度对齐交给调用方的 `padTo`。
     */
    search: {
      title: (days: string, n: string) => string;
      /** 「耗时  中位 12.3ms · P90 38.7ms · 零命中 4.2%」 */
      latency: (p50: string, p90: string, empty: string) => string;
      /** 「语义  参与 87% · 仅它捞到 31% · 故障 1 次」 */
      vec: (rate: string, share: string, failures: string) => string;
      /** 「故障 1 次」/「1 failure」—— 复数由各语言自己决定，不在这里拼 */
      failures: (n: string) => string;
      /** 「通道  全文 41% · 倒排 63% · 实体 12% · 拆词 2%」 */
      chan: (parts: string) => string;
      labels: { fts: string; inv: string; ent: string; ng: string };
      /** 窗口内一次检索都没有 */
      none: string;
    };
  };

  /**
   * 数据卫生体检（`xbb doctor`）。
   *
   * 这里的每一条都是**用户会读的屏幕文本**，所以全部双语。三段分开是因为
   * 它们的处置方式完全不同：`fixable` 一行命令就能补，`missing` 补不了只能解释影响，
   * 混在一起用户会以为「都能自动修」。
   */
  doctor: {
    /** 头两行：库位置 / 大小与条数 */
    title: (path: string) => string;
    meta: (sizeMb: string, alive: string, all: string) => string;
    secChannel: string;
    secIntegrity: string;
    secFixable: string;
    secMissing: string;
    secSplit: string;
    secNext: string;
    labels: {
      inv: string;
      ent: string;
      vec: string;
      fts: string;
      orphan: string;
      dangling: string;
      cycles: string;
      dupHash: string;
      tagTerms: string;
      entityTerms: string;
      entityRows: string;
      blankTerms: string;
      type: string;
      entities: string;
      occurredAt: string;
    };
    /** 「缺 2 条」—— 覆盖不足时的尾注 */
    gap: (n: string) => string;
    /** 「8 条」 */
    count: (n: string) => string;
    /** 「7 组」 */
    groups: (n: string) => string;
    ftsOk: string;
    ftsBroken: string;
    /** 只读连接上没验成 —— 必须与「验过、没问题」分开 */
    ftsUnchecked: string;
    /** 三类缺失各自的影响面，一句话 */
    whyType: string;
    whyEntities: string;
    whyOccurred: string;
    splitLine: (n: string) => string;
    nextFix: string;
    nextDry: string;
    /** 没有可修项、但仍有不完整（补不了的）—— 别拿"没发现问题"糊过去 */
    nextManual: string;
    /** 全部正常时的那一句 */
    clean: string;
    fixedTitle: string;
    /** `--dry-run` 时盖在明细上方的一句 —— 与真的修过必须一眼可辨 */
    dryRunNote: string;
    /** 修复明细的每一行：标签 + 数量 */
    fixedLine: (label: string, n: string) => string;
    fixedNone: string;
    /** `--fix` 但库不可写 */
    readonlyHint: string;
  };

  missingDb: {
    notFound: (path: string) => string;
    noAutoCreate: string;
    howToFind: string;
  };

  /**
   * 锚点文件（config.json）损坏时的告警 —— 只在**要写**它的时候出现。
   *
   * 为什么必须说：坏掉的文件里可能还写着 `dataDir`，那是"库在哪"的唯一线索。
   * 静默覆盖它，用户下次启动只会看到「找不到记忆库」，而没有人会想到
   * 是自己刚敲了一句 `xbb lang en` 造成的。所以：先留证，再写入，并且明说。
   */
  config: {
    /** 已把读不懂的原文件改名留存，附原路径与备份路径 */
    corruptSaved: (path: string, backup: string) => string;
    /** 备份成功之后：说明写进去了什么、以及可能需要补什么 */
    corruptWhat: string;
    /** 备份失败（只读盘 / 被别的进程占着）—— 此时**放弃写入**，绝不拿原内容冒险 */
    corruptCantBackup: (path: string, reason: string) => string;
  };

  connect: {
    /** 一个客户端都没装 */
    noneAtAll: string;
    /** 装了但一条配置都没读到 */
    noneConfigured: (total: number, tail: string) => string;
    /** 配了 N 个但全连不上 */
    allBroken: (total: number, broken: number, tail: string) => string;
    connected: (names: string, n: number, total: number, tail: string, warn: string) => string;
    /** 「 · 另 N 个正在使用」 */
    tailInUse: (n: number) => string;
    /** 「 · N 个配置异常」 */
    warnBroken: (n: number) => string;

    // ── 渲染层（`xbb connect` 的整屏输出）─────────────────────────────
    title: string;
    cols: { client: string; installed: string; status: string; engine: string };
    /** 表格单元里的三个短词。客户端的名字（Cursor / Claude Desktop）属于品牌，不译 */
    cell: { yes: string; no: string; dash: string };
    /** 接入状态列 —— 四个词各自代表一种处境，不能合并 */
    status: { ok: string; broken: string; inUse: string; notDetected: string };
    /** 「npx 包 / 桌面版 / npm 缓存二进制 / 其他」 */
    engine: { npx: string; desktop: string; pkg: string; other: string };
    /** 配置读不通/指向的东西不存在 —— 这三条会出现在 broken 列，用户必须看懂 */
    badJson: (detail: string) => string;
    notObject: string;
    exeMissing: (path: string) => string;
    /** 表格下方那句汇总：「检测到 2 个客户端，1 个已接入。」 */
    summary: (parts: string[]) => string;
    summaryFound: (n: number) => string;
    summaryNone: string;
    summaryConnected: (n: number) => string;
    summaryInUse: (n: number) => string;
    brokenTitle: string;
    brokenAt: (path: string) => string;
    inUseTitle: string;
    inUseWho: (host: string) => string;
    inUseLine: (label: string, who: string) => string;
    inUseDontReconfigure: string;
    pendingTitle: string;
    pendingHead: (label: string, path: string) => string;
    allReady: string;
    unknownTitle: string;
    unknownHosted: (host: string) => string;
    unknownHostGone: string;
    unknownFromShell: string;
    unknownLine: (pid: number, who: string, fromShell: string) => string;
    noteNotDetected: string[];
    noteNpxY: string[];
    noteRestart: string;
    noteReadOnly: string;
  };

  /**
   * 开库判定闸的三段话术（缺库 / 损坏 / 写锁被占）。
   *
   * 这三条单独成段而不是并进 `cmd`：它们是**错误对象自己的 message**，会被
   * `xbb serve`、`xbb ingest`、`xbb verify` 等所有开库路径复用，而且英文用户
   * 最需要看懂的就是这里 —— 看不懂报错等于没有报错。
   */
  dbGate: {
    missing: (f: DbGateMissingFields) => string;
    corrupt: (file: string, detail: string) => string;
    busy: (detail: string) => string;
    /**
     * 一次普通写入撞锁、短退避重试也用尽。
     *
     * 与 `busy` 分开是必须的：`busy` 讲的是「结构升级等着大家停一下」，
     * 用户看到它会去关所有客户端；这里只是一次写没排上队，重复那句会让用户
     * 以为升级又失败了，去做一堆没必要的事。
     */
    writeBusy: (detail: string) => string;
  };

  /**
   * 命令输出的文案。
   *
   * 这里大量使用「返回整块 string[]」而不是逐行提供键：一整块提示的**行序与语序**
   * 本身就是文案的一部分（中文先说「必须重启」再说原因，英文反过来才顺）。
   * 逐行给键会把行序钉死在代码里，两种语言只能有一种读起来自然。
   */
  cmd: {
    /** `xbb serve` / `xbb start` 起不来的三条 —— detail 是错误类自己的 message */
    serveFail: {
      missing: (detail: string) => string[];
      busy: (detail: string) => string[];
      corrupt: (detail: string) => string[];
    };

    bind: {
      usage: string;
      ok: (f: BindFields) => string[];
    };
    unbind: (had: boolean) => string[];
    cloud: {
      noKey: string[];
      switched: (toCloud: boolean) => string[];
      nothingToSwitch: string;
      statusNone: string[];
      status: (f: CloudStatusFields) => string[];
      /**
       * 绑定失败话术。`Error.message` 会带一个 ❌ 原样打到终端，所以与正常输出同等对待。
       * 服务端给的 `code` / `message` 是数据，原样保留不翻。
       */
      bindErr: {
        badLink: string;
        badTicket: string;
        bindFailed: (code: string, message: string) => string;
        keyEmpty: string;
        unreachable: (api: string, message: string) => string;
        keyRejected: string;
        verifyFailed: (code: string, message: string) => string;
        /** 服务端返回了无法解析的响应体 */
        readFailed: string;
      };
      /** `xbb register-protocol`：注册 `xubb://` 处理器的结果 */
      protocol: {
        devRun: (exe: string) => string;
        unsupportedOs: (os: string) => string;
        failed: (message: string) => string;
        regFailed: (op: string, output: string) => string;
        registeredWin: (exe: string) => string;
        lsregisterFailed: string;
        registeredMac: (app: string) => string;
        xdgFailed: string;
        registeredLinux: (desktop: string) => string;
      };
      unknownSub: (sub: string) => string;
    };
    bindKey: {
      usage: string[];
      ok: (f: BindFields) => string[];
    };

    autostart: {
      onResult: (ok: boolean, message: string) => string[];
      offResult: (ok: boolean, message: string) => string[];
      unknownSub: (sub: string) => string;
      status: (f: AutostartFields) => string[];
      /**
       * 底层自启实现的**结果话术**（Windows 注册表 / launchd / XDG）。
       *
       * 它们不直接打印，而是被塞进 `onResult` / `offResult` 的第二行 —— 所以不能因为
       * 「不是自己 println 的」就当成内部字符串。`xbb autostart on` 在英文界面下若冒出中文，
       * 冒出来的正是这几个。
       */
      msg: AutostartMsg;
    };

    /** `xbb ingest` 表格「说明」列里的短语 —— 出现在终端上，所以要翻 */
    ingestNote: {
      notFoundDb: (name: string) => string;
      notFoundPath: (path: string) => string;
      sessionFiles: (n: number) => string;
      rolloutFiles: (n: number) => string;
      composerParsed: (parsed: number, total: number) => string;
      composerUnchanged: (n: number) => string;
      incrementalFiles: (n: number) => string;
      noNew: string;
      failed: (msg: string) => string;
      stalled: (hours: number) => string;
      v2Pending: (n: number) => string;
      maxTurns: string;
      schemaTwice: string;
    };

    ingest: {
      busy: (detail: string) => string[];
      corrupt: (detail: string) => string[];
      toggled: (on: boolean) => string;
      /** 表头与数据行必须共用同一套列宽，所以列宽由调用方现算后传入 */
      statusCols: string[];
      statusTotal: (n: number) => string;
      balanceIdle: string;
      balance: (memories: number, episodes: number, ratio: string, tag: string) => string;
      balanceTags: { healthy: string; watch: string; flooding: string };
      balanceAdvice: string[];
      unparsed: (n: number, total: number) => string;
      unknownSource: (bad: string, ok: string) => string;
      runCols: string[];
      runTitle: (dryRun: boolean) => string;
      driftTitle: string;
      driftLine: (label: string, fingerprint: string, unparsed: number, suspects: number) => string;
      driftAdvice: string;
      runSummary: (scanned: number, inserted: number, ms: number, total: number, dryRun: boolean) => string;
      cumulative: (s: string) => string;
    };

    updateStatus: {
      source: (v: string) => string;
      noSource: string;
      form: (v: string) => string;
      formExe: string;
      formDev: string;
      dir: (v: string) => string;
      pendingNone: string;
      pendingAdopt: (version: string) => string;
      pendingRollback: (version: string) => string;
      blocklist: (v: string) => string;
      blocklistEmpty: string;
    };

    home: {
      progDir: (v: string) => string;
      dataDir: (v: string) => string;
      srcLabel: (v: string) => string;
      srcEnv: string;
      srcConfig: (path: string) => string;
      srcDefault: string;
      dbCounts: (memories: number, episodes: number, events: number, integrity: string) => string;
      dbNewer: (schema: number, target: number) => string;
      dbOpenFailed: (msg: string) => string;
      dbCorruptHint: string;
      dbPath: (path: string) => string;
      lastWritten: (when: string) => string;
      dbMissing: string;
      dbElsewhere: (path: string) => string;
      models: (path: string, size: string) => string;
      modelsNotDownloaded: string;
      configFile: (path: string) => string;
      configAbsent: string;
      setUsage: string[];
      setNoDb: (abs: string) => string[];
      setOk: (abs: string) => string;
      setDbReady: (path: string) => string;
      setDbMissing: string;
      setModelsCopied: (from: string, to: string, mb: string) => string;
      setNoModels: string[];
      setRestart: string[];
      moveUsage: string[];
      moving: string;
      moveOk: (from: string, to: string) => string;
      moveEntries: (entries: string, size: string) => string;
      moveVerify: (integrity: string, memories: number, episodes: number, events: number) => string;
      moveConfig: (path: string) => string;
      moveRestart: string;
      moveKeepOld: (from: string) => string;
      /**
       * 迁移中途的**阻塞话术** —— 这些会以 `Error.message` 原样打到终端，属于用户界面的
       * 最后一块，所以与正常输出同等对待。连"再试一次该敲什么"也一起翻：
       * 提示里的命令是给中文用户看的句子，不是可执行语法。
       */
      moveErrSamePath: (to: string) => string;
      /** `list` 是「PID 1234 xbb.exe」这样的条目，分隔符由各语言决定，所以在字典里拼 */
      moveErrProcs: (list: string[]) => string;
      moveErrBusy: (srcDb: string) => string;
      moveErrTargetHasDb: (dstDb: string, to: string) => string;
      moveErrNothing: (from: string) => string;
      moveErrNoVerify: (dstDb: string) => string;
      moveErrIntegrity: (integrity: string, dstDb: string, srcDb: string) => string;
      moveErrDstMissing: (dstDb: string) => string;
      moveErrRowMismatch: (key: string, src: number, dst: number, srcDb: string) => string;
      /** 库空闲探测「本身失败」——刻意与「被占用」分开：前者要找我们，后者去关进程 */
      lockProbeFailed: (dbPath: string, msg: string) => string;
      findScanning: string;
      findDeepScanning: string;
      findNone: string;
      findCols: string;
      findCurrent: string;
      findTotal: (n: number) => string;
      initRefused: (path: string, exists: boolean) => string[];
      initOk: (path: string) => string[];
      resetOk: (path: string, exists: boolean) => string[];
      unknownSub: (sub: string) => string;
    };

    /**
     * `xbb models` —— 模型资产的体检与离线搬运。
     *
     * 这套话术的唯一读者是**内网/离线部署的人**，他看到的现象往往只是「搜索好像不准了」，
     * 所以每一条都得回答「现在是什么状态、下一步敲什么」，不能只说「不可用」。
     */
    models: {
      usage: string[];
      unknownSub: (sub: string) => string;
      status: (f: ModelsStatusFields) => string[];
      importOk: (f: ModelsImportFields) => string[];
      exportOk: (f: ModelsExportFields) => string[];
      err: {
        srcMissing: (path: string) => string;
        fileMissing: (name: string, path: string) => string;
        sizeMismatch: (name: string, got: string, want: string) => string;
        shaMismatch: (name: string) => string;
        exists: (dir: string) => string;
        writeFailed: (msg: string) => string;
        modelMissing: (path: string) => string;
        destExists: (path: string) => string;
      };
    };

    /**
     * `xbb rules` —— 打印一段可直接粘贴进 AGENTS.md / CLAUDE.md 的记忆纪律。
     *
     * **只打印，不写任何文件。** 各客户端的规则文件是用户为自己的项目写的，
     * 引擎去改等于在每个仓库里留指纹；同一份纪律存两处也必然漂移（官网曾写错
     * "模型随安装包提供"就是这个病的另一种形态）。所以这里只给文本。
     *
     * `body` 是给 AI 读的内容，但它是用户**看见并主动复制**的东西，所以按「出现在屏幕上」
     * 处理：跟随 lang 出中英两版。
     */
    rules: {
      usage: string[];
      body: string;
      unknownSub: (sub: string) => string;
    };

    stop: {
      none: string;
      found: (list: string, n: number) => string;
      stopped: (pid: number, name: string) => string;
      kept: (pid: number, name: string, why: string) => string;
      keptWhyNoCmd: string;
      keptWhyMcpBusy: string;
      keptWhyMcp: string;
      /** 作为 `err` 传给 `failed(...)`：信号发出去了但进程没走 */
      signalTimeout: string;
      failed: (pid: number, name: string, err: string) => string;
      failedHint: string;
      undecidable: (n: number) => string[];
      keptMcp: string[];
      stoppedHint: string[];
    };

    /** 裸调用 `xbb`（多半是双击图标）时的状态行与通知 */
    plain: {
      serveNotReady: (portBusy: string) => string;
      portBusy: (port: number) => string;
      seeLog: string;
      toastAlreadyTitle: string;
      toastStartedTitle: string;
      toastBody: string;
      serveRunning: (port: number) => string;
      serveStarted: (ms: number) => string;
      cloudLocalOnly: string;
      cloudLive: (org: string, api: string) => string;
      cloudOff: (org: string) => string;
      unknownCommand: (cmd: string) => string;
    };
  };

  /**
   * 托盘菜单 —— 用户**看得见**的一块界面，所以与命令行输出同等对待。
   *
   * 一处特别的约束：菜单是**起进程时一次性下发**给托盘程序的（线协议只在 spawn 后收一行
   * menu），所以语言跟着进程启动那一刻走。用户改完 `xbb lang` 得重启才变 ——
   * 这与"切云端模式要重启 AI 客户端"是同一类事实，不需要额外解释。
   */
  tray: {
    /** 菜单里出现空组织名时的兜底词 */
    bound: string;
    openWindow: string;
    modeCloud: (org: string) => string;
    modeLocalKeep: string;
    modeLocalOnly: string;
    /** 模式行下面那行灰字：切换不会立即生效 */
    switchHint: string;
    toCloudBound: (org: string) => string;
    toCloudUnbound: string;
    toLocal: string;
    bindKey: string;
    verify: string;
    report: string;
    update: string;
    /**
     * 重启常驻服务。
     *
     * 存在的理由：改完库位置 / 模型 / 配置之后，**只有重启服务才生效**，而在此之前用户
     * 只能去任务管理器里找进程杀（Windows 上连控制台都没有）—— 托盘菜单里那几项
     * 「切换后需重启」的提示，说得出却做不到，等于把用户推回命令行。
     */
    restart: string;
    /** 标题直接写现状，不写"点此开启/关闭"（用户不必先猜状态） */
    autostart: (on: boolean) => string;
    exit: string;
    /** 托盘图标的悬浮提示（品牌名不译） */
    tipCloud: (org: string) => string;
    tipLocal: string;
  };

}

/** 缺库话术需要的字段。`kind` 的取值见 home.ts 的 `DbMissingKind` */
export interface DbGateMissingFields {
  kind: string;
  dbPath: string;
  source: string;
  configPath: string;
  legacyDbPath: string;
}

/** `xbb models status` 的现场快照（判定已经做完，字典只负责措辞） */
export interface ModelsStatusFields {
  dir: string;
  exists: boolean;
  files: Array<{ name: string; present: boolean; size: number; want: number; sizeOk: boolean; shaOk: boolean | null }>;
  marker: "absent" | "ok" | "corrupt" | "stale";
  ready: boolean;
  /**
   * 一句话诊断码，由代码判定、字典措辞：
   * - ready    文件齐、内容对、标记也在
   * - claim    文件齐、内容对，只是标记缺失/损坏/过期 —— 仍可用，引擎会自己补
   * - missing  目录或文件不在（最常见：内网用户解压到了上一层）
   * - size     尺寸不符（传坏或下错模型）
   * - sha      尺寸对但内容不符（传坏了，运行时会崩）
   */
  hint: "ready" | "claim" | "missing" | "size" | "sha";
}

export interface ModelsImportFields {
  dir: string;
  from: string;
  layout: "flat" | "nested";
  mb: string;
  overwritten: boolean;
}

export interface ModelsExportFields {
  to: string;
  mb: string;
}

/** 绑定成功后要展示的一组字段（两种语言的标签名与行序都不同） */
export interface BindFields {
  api: string;
  org: string;
  orgId: string;
  member: string | null;
  space: string | null;
  keyShort: string;
  /** 明文密钥落在哪个文件 */
  path: string;
}

export interface CloudStatusFields {
  cloud: boolean;
  org: string;
  orgId: string;
  api: string;
  keyShort: string;
  path: string;
}

export interface AutostartFields {
  /** 已开启 / 已禁用（系统设置里关掉了）/ 未开启 —— 由字典给的现成词 */
  state: string;
  location: string;
  command: string | null;
  pref: "on" | "off" | null;
}

/** `xbb autostart` 底层实现的话术（三种承载各自的措辞差异全部收在这里） */
export interface AutostartMsg {
  /** 注册表接口被调到了非 Windows 上 —— 是我们自己的 bug，但会以 message 形式露给用户 */
  winOnly: (op: "write" | "remove", platform: string) => string;
  writeFailed: (code: number, out: string) => string;
  readbackMismatch: (expected: string, actual: string | null) => string;
  absentValue: (valueName: string) => string;
  deleteFailed: (code: number, out: string) => string;
  stillPresentPolicy: string;
  removedValue: (valueName: string, before: string) => string;
  /** 文件承载（launchd / XDG）写、删失败 */
  fileWriteFailed: (msg: string) => string;
  fileDeleteFailed: (msg: string) => string;
  stillPresentFile: string;
  absentFile: (path: string) => string;
  removedFile: (path: string) => string;
  /** `<路径>` + `命令: …` 的两行体；三种承载共用 */
  fileWithCommand: (path: string, command: string) => string;
  bootstrapPending: (out: string) => string;
  bootoutNonZero: (out: string) => string;
  /** 状态里 `命令:` 那行的尾注 —— launchd 托管的进程命令行不是用户能直接复制的 */
  launchdHosted: (exe: string) => string;
  launchdLocation: (path: string, label: string) => string;
  xdgLocation: (path: string) => string;
  noMechanism: (platform: string) => string;
  notCompiled: (exe: string) => string;
  winNeedsExe: (exe: string) => string;
  unsupported: (platform: string) => string;
}
