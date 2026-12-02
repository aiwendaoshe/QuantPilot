import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stableStringify } from '../configSnapshot';
import { dumpYaml } from './yaml';
import type { StrategySpec } from './config';
import type { EngineMode, AuditEntry } from './types';
import { AuditLog } from './AuditLog';

/**
 * 策略资产化（实现 4）—— 带时间戳的可复现归档 + 文件系统实验追踪
 *
 * ★ MLflow 检查结论：项目**没有** MLflow / 等价的实验追踪服务（依赖树里无 mlflow、
 *   无 tracking server 配置）。已存在的 `runLog.ts` + `configSnapshot.ts` 是
 *   「配置指纹 → DB run_log」的雏形，但它绑定 Electron 主进程与 SQLite，
 *   纯 Node 引擎跑不了。故按用户要求「先用文件系统快照实现可复现性」：
 *     ① 每次运行一个带时间戳、含策略名与版本号的独立目录；
 *     ② 目录内放 YAML 配置快照 + 归一化 JSON + 净值曲线 + 绩效指标 + 成交明细 + manifest；
 *     ③ outRoot 根下追加 experiments.jsonl（一行一次 run），即 MLflow 的最小等价物
 *        （run_id / params / metrics / artifact 路径），保留 ExperimentTracker 接口，
 *        将来接 MLflow 只换实现、目录结构不变。
 *
 * ★ 指纹用项目已有的 stableStringify（键排序、跳过 undefined）—— 同配置必同哈希。
 */

export interface RunResultLike {
  equityCurve: Array<{ date: string; equity: number }>;
  trades: Array<{
    code: string; name?: string; entryDate: string; entryPrice: number; qty: number;
    exitDate: string; exitPrice: number; pnlPct: number; netPnl: number; reason: string;
    signalDate?: string;
  }>;
  metrics: Record<string, number | string | null>;
  notes?: string[];
}

export interface ArchiveInput {
  spec: StrategySpec;
  specSource: 'file' | 'default';
  specPath: string;
  /** 原始 YAML 文本（配置快照原样留痕，不经过任何改写） */
  specYamlText?: string;
  appVersion: string;
  mode: EngineMode;
  dataVersion: string;
  result: RunResultLike;
  outRoot: string;
  runAt?: string;
  audit?: AuditLog;
  /** 本次运行的审计条目（一并落盘，便于离线复算风控/OMS 轨迹） */
  auditEntries?: AuditEntry[];
}

export interface ArchiveManifest {
  runId: string;
  dir: string;
  strategyName: string;
  strategyVersion: string;
  appVersion: string;
  mode: EngineMode;
  configHash: string;
  dataVersion: string;
  specSource: 'file' | 'default';
  specPath: string;
  files: string[];
  metrics: Record<string, number | string | null>;
  note: string;
}

/** MLflow 等价接口：将来接 tracking server 只需换实现，目录结构不变 */
export interface ExperimentTracker {
  record(entry: Record<string, unknown>): void;
}

export class FilesystemExperimentTracker implements ExperimentTracker {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
  }

  record(entry: Record<string, unknown>): void {
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * ★ 同一秒内连续两次运行必须各自独立：时间戳只精确到秒会重名，第二次会**覆盖**第一次的
 *   净值/成交明细 —— 那恰好毁掉「可复现」。已存在时追加 -2/-3…，目录名仍含策略名+版本号+时间戳。
 */
function uniqueRunDir(outRoot: string, name: string): string {
  let dir = join(outRoot, name);
  let n = 1;
  while (existsSync(dir)) {
    n += 1;
    dir = join(outRoot, `${name}-${n}`);
  }
  return dir;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  return [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export class RunArchive {
  /** 写一次完整归档，返回 manifest */
  static write(input: ArchiveInput): ArchiveManifest {
    const at = input.runAt ? new Date(input.runAt) : new Date();
    const name = `${input.spec.strategy.name}-v${input.spec.strategy.version}-${stamp(at)}`;
    const dir = uniqueRunDir(input.outRoot, name);
    mkdirSync(dir, { recursive: true });

    const configHash = createHash('sha1')
      .update(stableStringify({ spec: input.spec, dataVersion: input.dataVersion, appVersion: input.appVersion }))
      .digest('hex')
      .slice(0, 16);
    const runId = `${name}-${configHash}`;

    // ① 配置快照：原始 YAML 文本 + 归一化 JSON（两份互证，防「配置被悄悄改写」）
    const yamlText = input.specYamlText
      ?? (existsSync(input.specPath) ? readFileSync(input.specPath, 'utf8') : dumpYaml(input.spec));
    writeFileSync(join(dir, 'config.snapshot.yaml'), yamlText, 'utf8');
    writeFileSync(join(dir, 'config.snapshot.json'), `${JSON.stringify(input.spec, null, 2)}\n`, 'utf8');

    // ② 净值曲线
    writeFileSync(
      join(dir, 'equity_curve.csv'),
      toCsv(['date', 'equity'], input.result.equityCurve.map((p) => [p.date, p.equity])),
      'utf8',
    );

    // ③ 绩效指标
    writeFileSync(join(dir, 'metrics.json'), `${JSON.stringify(input.result.metrics, null, 2)}\n`, 'utf8');

    // ④ 成交明细
    writeFileSync(
      join(dir, 'trades.csv'),
      toCsv(
        ['code', 'name', 'signalDate', 'entryDate', 'entryPrice', 'qty', 'exitDate', 'exitPrice', 'pnlPct', 'netPnl', 'reason'],
        input.result.trades.map((t) => [
          t.code, t.name ?? '', t.signalDate ?? '', t.entryDate, t.entryPrice, t.qty,
          t.exitDate, t.exitPrice, t.pnlPct, t.netPnl, t.reason,
        ]),
      ),
      'utf8',
    );

    // ⑤ 审计流水（RMS 决策 + OMS 事件），离线可查
    const entries = input.auditEntries ?? input.audit?.query() ?? [];
    writeFileSync(join(dir, 'audit.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), 'utf8');

    // ⑥ notes（诚实边界，不藏）
    writeFileSync(join(dir, 'notes.txt'), (input.result.notes ?? []).join('\n') + '\n', 'utf8');

    const files = [
      'config.snapshot.yaml', 'config.snapshot.json', 'equity_curve.csv', 'metrics.json',
      'trades.csv', 'audit.jsonl', 'notes.txt', 'manifest.json',
    ];
    const manifest: ArchiveManifest = {
      runId,
      dir,
      strategyName: input.spec.strategy.name,
      strategyVersion: input.spec.strategy.version,
      appVersion: input.appVersion,
      mode: input.mode,
      configHash,
      dataVersion: input.dataVersion,
      specSource: input.specSource,
      specPath: input.specPath,
      files,
      metrics: input.result.metrics,
      note: '配置快照 + 净值曲线 + 绩效指标 + 成交明细 + 审计流水完整落盘；'
        + 'configHash 由 stableStringify 计算，同输入必同哈希。'
        + (input.specSource === 'default' ? '⚠️ 本次配置来自内嵌默认值（YAML 缺失/解析失败），可复现性打折。' : ''),
    };
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // ⑦ 文件系统实验追踪（MLflow 等价最小实现）
    const tracker = new FilesystemExperimentTracker(join(input.outRoot, 'experiments.jsonl'));
    tracker.record({
      run_id: runId,
      created_at: at.toISOString(),
      strategy_name: input.spec.strategy.name,
      strategy_version: input.spec.strategy.version,
      app_version: input.appVersion,
      mode: input.mode,
      config_hash: configHash,
      data_version: input.dataVersion,
      params: {
        universe: input.spec.universe,
        factor_weights: input.spec.factors.weights,
        rebalance: input.spec.rebalance,
        risk: input.spec.risk,
        cost: input.spec.cost,
      },
      metrics: input.result.metrics,
      artifacts: dir,
      tracker: 'filesystem (no MLflow in project)',
    });

    input.audit?.append({
      component: 'ARCHIVE', kind: 'archive.written', decision: 'INFO',
      reason: `归档完成：${dir}（configHash=${configHash}）`, mode: input.mode,
      summary: { runId, dir, files, configHash, specSource: input.specSource },
    });
    return manifest;
  }

  /** 列出已有归档（按目录名倒序） */
  static list(outRoot: string): ArchiveManifest[] {
    if (!existsSync(outRoot)) return [];
    const out: ArchiveManifest[] = [];
    for (const name of readdirSync(outRoot)) {
      const p = join(outRoot, name, 'manifest.json');
      if (!existsSync(p)) continue;
      try { out.push(JSON.parse(readFileSync(p, 'utf8')) as ArchiveManifest); } catch { /* 坏 manifest 跳过，不假装存在 */ }
    }
    return out.sort((a, b) => b.runId.localeCompare(a.runId));
  }
}
