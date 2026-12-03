/**
 * v0.9.75 · 拉取任务的**标的级断点续拉**（pullRunner 的持久化状态层）。
 *
 * 为什么需要它（2026-12-03 主子实测）：
 *   incremental / full / fill-missing 三种模式跑到 1800 只中断后，再点一次全部从 0 开始。
 *   根因是 done 计数器和 codes 游标都是 pullRunner 的函数内局部变量，标的清单每次重建，
 *   进度只广播不落盘。设计文档 DATA_LAYER_MIGRATION.md 写了「断点续传」但从未实现。
 *
 * 本模块只做一件事：把「这次任务的目标清单 + 已处理到哪几只」持久化到 SQLite。
 *   - pull_job：一条任务快照（fingerprint / codes JSON / done / bars / status）
 *   - pull_job_done：每个已处理 code 一行，逐只 INSERT 才不会在中断时丢最后几只
 *
 * 三条硬约束：
 *   ① **清单必须可复现**：调用方先把 codes 排序再传入；full/fill-missing 依赖新浪名单顺序，
 *      不排序的话同一批票两次顺序不同，指纹就对不上、断点永远失效。
 *   ② **指纹一致才恢复**：mode + universe + barsPerCode + adjust + 排序后 codes 的哈希
 *      全部相同才认是同一个任务；用户改了范围/回溯根数/复权口径 → 开新任务，绝不复用旧断点。
 *   ③ **行级写入幂等仍然由 writeOne 负责**：本模块只记「已尝试过」，不负责数据正确性；
 *      重复写同一只时 writeOne 的 date 锚点语义照旧生效。
 *
 * 不 import electron / 原生模块，依赖注入 SqliteLike，离线专项可在临时库上真跑。
 */
import type { PullMode } from './pullRunner';

/** pullRunner 注入的最小 DB 接口（结构兼容 better-sqlite3 / node:sqlite） */
export interface CheckpointDb {
  prepare(sql: string): CheckpointStatement;
  exec(sql: string): unknown;
}

interface CheckpointStatement {
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  run(...args: unknown[]): { changes: number };
}

/** 建表（幂等）。SCHEMA 里也有一份，但离线测试库只有本函数，双侧都要能建。 */
export function ensureCheckpointTables(db: CheckpointDb): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS pull_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,
  mode TEXT NOT NULL,
  universe INTEGER NOT NULL,
  total INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  bars INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  codes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pull_job_done (
  job_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (job_id, code)
);
CREATE INDEX IF NOT EXISTS idx_pull_job_fp ON pull_job(fingerprint, status);
`);
}

interface JobRow {
  id: number;
  fingerprint: string;
  mode: PullMode;
  universe: number;
  total: number;
  done: number;
  bars: number;
  status: string;
  codes: string;
  created_at: string;
  updated_at: string;
}

/** 确定性哈希（FNV-1a 32）+ 数量后缀，冲突概率足够低且零依赖 */
export function fingerprintOf(p: {
  mode: PullMode;
  universe: number;
  codes: readonly string[];
  barsPerCode: number;
  adjust: string;
}): string {
  let h = 0x811c9dc5;
  const feed = (s: string): void => {
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  feed(`${p.mode}|${p.universe}|${p.barsPerCode}|${p.adjust}|`);
  for (const code of p.codes) {
    feed(code);
    h ^= 0x2c; // ','
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16).padStart(8, '0')}-${p.codes.length.toString(16)}`;
}

export interface BeginCheckpointParams {
  mode: PullMode;
  universe: number;
  /** 调用方必须先排序，否则 full 模式无法稳定恢复 */
  codes: readonly string[];
  barsPerCode: number;
  adjust: string;
}

export interface CheckpointSession {
  jobId: number;
  /** 本次真正需要拉取的标的（= 清单 − 已完成） */
  pendingCodes: string[];
  /** 断点值（已完成只数），进度条从这个值继续，不是 0 */
  done: number;
  /** 上次中断前已写入的 K 线根数 */
  bars: number;
  resumed: boolean;
  fingerprint: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 开任务：命中同指纹的未完成任务就恢复，否则新建。
 * 无论哪条路，都会清掉其它历史 job（含 done 明细），库里最多留 1 条任务快照，不会无限膨胀。
 */
export function beginCheckpoint(
  db: CheckpointDb,
  p: BeginCheckpointParams,
): CheckpointSession {
  ensureCheckpointTables(db);
  const fingerprint = fingerprintOf(p);
  const codesJson = JSON.stringify(p.codes);
  const now = nowIso();

  const candidates = db
    .prepare("SELECT * FROM pull_job WHERE status IN ('running','aborted') ORDER BY updated_at DESC LIMIT 10")
    .all() as JobRow[];
  const hit = candidates.find((r) => r.fingerprint === fingerprint && r.codes === codesJson);

  let jobId: number;
  let done = 0;
  let bars = 0;
  let resumed = false;
  let doneSet = new Set<string>();

  if (hit) {
    jobId = hit.id;
    doneSet = new Set(
      (db.prepare('SELECT code FROM pull_job_done WHERE job_id=?').all(jobId) as { code: string }[]).map(
        (r) => r.code,
      ),
    );
    // 已完成数以明细为准（逐只落盘），不盲信 job.done —— 崩溃点可能落在两次 UPDATE 之间。
    done = doneSet.size;
    bars = hit.bars;
    resumed = true;
    db.prepare("UPDATE pull_job SET status='running', done=?, updated_at=? WHERE id=?").run(
      done,
      now,
      jobId,
    );
  } else {
    db.prepare(
      `INSERT INTO pull_job(fingerprint,mode,universe,total,done,bars,status,codes,created_at,updated_at)
       VALUES(?,?,?,?,0,0,'running',?,?,?)`,
    ).run(fingerprint, p.mode, p.universe, p.codes.length, codesJson, now, now);
    const idRow = db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
    jobId = Number(idRow.id);
  }

  // 只保留当前任务：completed / 其它 mode / 旧范围的历史快照一律清理。
  db.prepare('DELETE FROM pull_job_done WHERE job_id<>?').run(jobId);
  db.prepare('DELETE FROM pull_job WHERE id<>?').run(jobId);

  return {
    jobId,
    pendingCodes: p.codes.filter((c) => !doneSet.has(c)),
    done,
    bars,
    resumed,
    fingerprint,
  };
}

/** 每完成一只立即落盘：不攒批，否则中断会丢最后一批的真实进度 */
export function markCodeDone(
  db: CheckpointDb,
  jobId: number,
  code: string,
  done: number,
  bars: number,
): void {
  const now = nowIso();
  db.prepare('INSERT OR IGNORE INTO pull_job_done(job_id,code) VALUES(?,?)').run(jobId, code);
  db.prepare('UPDATE pull_job SET done=?, bars=?, updated_at=? WHERE id=?').run(
    done,
    bars,
    now,
    jobId,
  );
}

/** 正常完成 → completed；看门狗/异常中断 → aborted，下次同指纹点击可续 */
export function finishCheckpoint(
  db: CheckpointDb,
  jobId: number,
  ok: boolean,
  done: number,
  bars: number,
): void {
  db.prepare('UPDATE pull_job SET status=?, done=?, bars=?, updated_at=? WHERE id=?').run(
    ok ? 'completed' : 'aborted',
    done,
    bars,
    nowIso(),
    jobId,
  );
}

export interface PullCheckpointInfo {
  active: boolean;
  mode: PullMode | null;
  universe: number;
  done: number;
  total: number;
  bars: number;
  updatedAt: string;
}

/** 供 UI 查询「上次拉到哪中断了」，不触发任何拉取 */
export function getCheckpointInfo(db: CheckpointDb): PullCheckpointInfo {
  ensureCheckpointTables(db);
  const row = db
    .prepare("SELECT * FROM pull_job WHERE status IN ('running','aborted') ORDER BY updated_at DESC LIMIT 1")
    .get() as JobRow | undefined;
  if (!row) {
    return { active: false, mode: null, universe: 0, done: 0, total: 0, bars: 0, updatedAt: '' };
  }
  return {
    active: true,
    mode: row.mode,
    universe: row.universe,
    done: row.done,
    total: row.total,
    bars: row.bars,
    updatedAt: row.updated_at,
  };
}
