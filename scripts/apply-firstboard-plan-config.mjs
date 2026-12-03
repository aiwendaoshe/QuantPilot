/**
 * v0.9.73：一次性落地「首板回调 A 阶段模拟盘计划」的本地配置（备份 → 写 → 核验）。
 * 只改：paperParams.positionPct=0.05 / maxPositions=3；firstBoardPullback.params 归一到当前 schema。
 * 不改 enabled（尊重用户当前开关）、不动其它策略与调度配置。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';

const P = 'C:/Users/Administrator/AppData/Roaming/quantpilot/config.json';
const BAK = `${P}.bak-v0973-plan`;
if (!existsSync(BAK)) copyFileSync(P, BAK);
const o = JSON.parse(readFileSync(P, 'utf8'));
o.paperParams = { ...(o.paperParams ?? {}), positionPct: 0.05, maxPositions: 3 };
const configs = Array.isArray(o.configs) ? o.configs : [];
const idx = configs.findIndex((c) => c && c.id === 'firstBoardPullback');
const normalized = {
  id: 'firstBoardPullback',
  enabled: idx >= 0 ? Boolean(configs[idx].enabled) : false,
  params: {
    limitPct: 0, lookback: 5, minGap: 1, maxGap: 5,
    boardVolRatio: 0.60, indexGateEnabled: 1,
  },
};
if (idx >= 0) configs[idx] = normalized; else configs.push(normalized);
o.configs = configs;
writeFileSync(P, JSON.stringify(o, null, 2));

const back = JSON.parse(readFileSync(P, 'utf8'));
console.log('备份 →', BAK);
console.log('paper:', JSON.stringify({ positionPct: back.paperParams.positionPct, maxPositions: back.paperParams.maxPositions }));
console.log('firstBoard:', JSON.stringify(back.configs.find((c) => c.id === 'firstBoardPullback')));
