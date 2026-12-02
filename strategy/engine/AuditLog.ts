import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AuditEntry } from './types';

/**
 * 独立审计日志（v0.9.49）
 *
 * ★ 为什么单独一个文件而不是塞进 electron-log / run_log 表：
 *   ① RMS 的「通过/拒绝 + 原因 + 订单摘要」必须能脱离数据库、脱离 UI 独立查阅；
 *   ② OMS 的状态变更流水是「状态机的唯一真源」，重启后要能原样重放；
 *   ③ 一行一条 JSON（JSONL），不依赖任何库，grep / jq / Python 都能直接查 —— 这是可审计的最低门槛。
 *
 * ★ 三条硬规矩：
 *   ① append-only：只追加，绝不改写/删除历史行；
 *   ② 重启续号：构造时读回已有流水，seq 从历史最大值继续（不重号、不覆盖）；
 *   ③ 坏行不静默吞：解析失败记进 badLines，query 时可通过 kind='audit.corrupt' 查到。
 *
 * ⚠️ memoryOnly 模式只用于「回测兼容桥接」—— 回测一次循环会产生数十万次判定，
 *    落盘会把回测拖成 IO 密集任务。生产引擎（UnifiedEngine）一律落盘，不打折。
 */
export interface AuditQuery {
  component?: AuditEntry['component'];
  kind?: string;
  decision?: AuditEntry['decision'];
  orderId?: string;
  mode?: AuditEntry['mode'];
  since?: string;
  limit?: number;
}

export class AuditLog {
  readonly file: string;
  readonly memoryOnly: boolean;
  private seq = 0;
  private readonly rows: AuditEntry[] = [];
  private badLines = 0;
  /**
   * v0.9.51：短窗口时间戳覆盖。paper 日常化按历史交易日补跑时，DB 事件时刻是业务日收盘，
   * 而 OMS 内部 emit() 默认取「审计写入时刻」。同步期间覆盖为业务时刻，保证两本账的
   * 时间证据一致；窗口结束后必须 clear，绝不允许泄漏到 UI 主下单路径。
   */
  private atOverride: string | null = null;

  constructor(dir: string, name = 'audit.jsonl', opts: { reset?: boolean; memoryOnly?: boolean } = {}) {
    this.memoryOnly = opts.memoryOnly === true;
    this.file = this.memoryOnly ? '' : join(dir, name);
    if (!this.memoryOnly) {
      mkdirSync(dirname(this.file), { recursive: true });
      if (opts.reset === true) writeFileSync(this.file, '', 'utf8');
      if (existsSync(this.file)) {
        for (const line of readFileSync(this.file, 'utf8').split(/\r?\n/).filter((l) => l.trim())) {
          try {
            const e = JSON.parse(line) as AuditEntry;
            this.rows.push(e);
            this.seq = Math.max(this.seq, Number(e.seq) || 0);
          } catch {
            this.badLines += 1;
          }
        }
      }
    }
    if (this.badLines > 0) {
      this.append({
        component: 'ENGINE',
        kind: 'audit.corrupt',
        decision: 'WARN',
        reason: `重启恢复时发现 ${this.badLines} 行无法解析，已跳过但未删除原始文件`,
        summary: { file: this.file, badLines: this.badLines },
      });
    }
  }

  /** 追加一条决策；返回带 seq/at 的完整条目 */
  append(input: Omit<AuditEntry, 'seq' | 'at'> & { at?: string }): AuditEntry {
    const entry: AuditEntry = {
      seq: ++this.seq,
      at: input.at ?? this.atOverride ?? new Date().toISOString(),
      component: input.component,
      kind: input.kind,
      decision: input.decision,
      reason: input.reason,
      orderId: input.orderId,
      mode: input.mode,
      summary: input.summary,
    };
    this.rows.push(entry);
    if (!this.memoryOnly) appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  /**
   * 仅在同步调用窗口内覆盖时间戳（历史补跑的 paper 日常化用业务日收盘时刻）。
   * ★ 调用方必须 try/finally clearAtOverride()；JS 单线程且窗口内无 await，不会串到别的路径。
   */
  setAtOverride(at: string): void {
    this.atOverride = at;
  }

  clearAtOverride(): void {
    this.atOverride = null;
  }

  /** 可查询：按组件/事件/决策/订单号/时间过滤，默认按 seq 升序返回 */
  query(q: AuditQuery = {}): AuditEntry[] {
    let out = this.rows.filter((e) =>
      (q.component === undefined || e.component === q.component)
      && (q.kind === undefined || e.kind === q.kind)
      && (q.decision === undefined || e.decision === q.decision)
      && (q.orderId === undefined || e.orderId === q.orderId)
      && (q.mode === undefined || e.mode === q.mode)
      && (q.since === undefined || e.at >= q.since),
    );
    if (q.limit !== undefined && q.limit >= 0) out = out.slice(-q.limit);
    return out;
  }

  /** 一笔订单的完整轨迹（RMS 决策 + OMS 状态变更 + 对账结论） */
  trace(orderId: string): AuditEntry[] {
    return this.query({ orderId });
  }

  get size(): number {
    return this.rows.length;
  }

  get corruptLines(): number {
    return this.badLines;
  }
}
