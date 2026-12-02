/**
 * v0.9.56 · LambdaRank 打分落表（可审计持久层）
 *
 * 为什么单独建表、不塞进 dataService.SCHEMA：
 *   v0.9.54/55 两次踩过「SCHEMA 追加 DDL 让旧一致性断言误吞下一段」的坑。
 *   这里用独立 DDL，由 CLI 显式 CREATE TABLE IF NOT EXISTS，主库零改动、回归零风险。
 *
 * 表带 as_of（训练右界）/ model_hash（模型产物哈希）/ source / created_at，
 * 保证「换了模型但沿用旧分数」可被发现；同一 (date, code, model_hash) 幂等覆盖。
 */
export const RANK_SCORE_DDL = `
CREATE TABLE IF NOT EXISTS rank_scores (
  date TEXT NOT NULL,
  code TEXT NOT NULL,
  score REAL NOT NULL,
  as_of TEXT NOT NULL,
  model_hash TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'lambdarank',
  created_at TEXT NOT NULL,
  PRIMARY KEY (date, code, model_hash)
);
CREATE INDEX IF NOT EXISTS idx_rank_scores_date ON rank_scores(date);
CREATE INDEX IF NOT EXISTS idx_rank_scores_hash ON rank_scores(model_hash);
`;

export const SQL_UPSERT_RANK_SCORE = `
INSERT INTO rank_scores (date, code, score, as_of, model_hash, source, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(date, code, model_hash) DO UPDATE SET
  score = excluded.score, as_of = excluded.as_of,
  source = excluded.source, created_at = excluded.created_at
`;

export const SQL_LIST_RANK_SCORES = `
SELECT date, code, score, as_of, model_hash, source, created_at
  FROM rank_scores
 WHERE model_hash = ?
 ORDER BY date ASC, code ASC
`;

export interface RankScoreRecord {
  date: string;
  code: string;
  score: number;
  asOf: string;
  modelHash: string;
  source: string;
  createdAt: string;
}
