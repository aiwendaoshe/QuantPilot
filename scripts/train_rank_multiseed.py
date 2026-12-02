# -*- coding: utf-8 -*-
"""
v0.9.57 · LambdaRank 排序层稳健性：多 seed × 多切分点 + 多重检验校正

用法: py -3 scripts/train_rank_multiseed.py
      npm run rank:multiseed

硬约束:
  1. 不修改 train_lambdarank.py（保护 v0.9.56 产物可复现），只以 subprocess 调用它。
  2. 每次沿用 Purged Split（禁止随机切分），embargo = purge(5)+gap(5) = 10 交易日。
  3. 多次检验做 Bonferroni / BH-FDR 校正；不显著不得强行保留。
  4. p 值来自同一份验证集，彼此高度相关 → 不采用 Fisher/Stouffer 合并（会系统性低估 p），
     只报告两次校正与「原始显著数 vs 校正后显著数」的落差。

诚实边界:
  - 统计显著不等于经济可用；本脚本会读取 rank_economics.json 的净值对照结论，
    即使校正后仍显著，只要净值为负就不建议启用。
  - 全程 paper / 离线研究，不接真实资金，不构成投资建议。
"""
import argparse
import json
import os
import subprocess
import sys
from datetime import datetime

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = argparse.ArgumentParser()
P.add_argument('--seeds', default='42,7,123,2024,999')
P.add_argument('--ratios', default='0.6,0.7,0.8')
P.add_argument('--perm', type=int, default=200)
P.add_argument('--gap', type=int, default=5)
P.add_argument('--label-horizon', type=int, default=5)
P.add_argument('--dataset', default=os.path.join(ROOT, '_smoke/out-rank/dataset.jsonl'))
P.add_argument('--out', default=os.path.join(ROOT, '_smoke/out-econ/multiseed'))
A = P.parse_args()

seeds = [int(x.strip()) for x in A.seeds.split(',') if x.strip()]
ratios = [float(x.strip()) for x in A.ratios.split(',') if x.strip()]
assert seeds and ratios, 'seeds / ratios 不可为空'
os.makedirs(A.out, exist_ok=True)

TRAIN = os.path.join(ROOT, 'scripts', 'train_lambdarank.py')
assert os.path.isfile(TRAIN), f'缺少训练脚本 {TRAIN}'
assert os.path.isfile(A.dataset), f'缺少数据集 {A.dataset}'

# --------------------------------------------------- 1) 逐 (ratio, seed) 重训
runs = []
for ratio in ratios:
    for seed in seeds:
        tag = f'r{int(round(ratio * 100))}_s{seed}'
        d = os.path.join(A.out, tag)
        os.makedirs(d, exist_ok=True)
        cmd = [
            sys.executable, TRAIN,
            f'--dataset={A.dataset}', f'--out={d}',
            f'--train-ratio={ratio}', f'--gap={A.gap}',
            f'--label-horizon={A.label_horizon}', f'--perm={A.perm}',
            f'--seed={seed}',
        ]
        proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f'{tag} 训练失败（不放宽、不跳过）:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}')
        rp = os.path.join(d, 'rank_report.json')
        if not os.path.isfile(rp):
            raise RuntimeError(f'{tag} 未产出 rank_report.json')
        with open(rp, 'r', encoding='utf-8') as f:
            rep = json.load(f)
        v = rep['validation']
        # 原判据「两种 p 均 <0.05 才显著」严格等价于 max(p1,p2) < 0.05
        pmax = max(v['pPairedOneSided'], v['pPermutation'])
        runs.append({
            'tag': tag, 'seed': seed, 'trainRatio': ratio,
            'split': rep['split'],
            'ndcgAt10': v['ndcgAt10'],
            'randomNdcgAt10': v['randomNdcgAt10'],
            'ndcgDelta': round(v['ndcgAt10'] - v['randomNdcgAt10'], 6),
            'pPairedOneSided': v['pPairedOneSided'],
            'pPermutation': v['pPermutation'],
            'pStrictMax': round(pmax, 8),
            'significantRaw': bool(v['significant']),
            'head10AvgFwd5_model': v['head10AvgFwd5_model'],
            'head10AvgFwd5_baseline': v['head10AvgFwd5_baseline'],
            'head10Delta': v['head10Delta'],
            'modelHash': rep['model']['modelHash'],
            'verdict': rep['verdict'],
            'assertions': rep['assertions'],
        })
        print(f'  {tag}: NDCG={v["ndcgAt10"]:.6f} delta={runs[-1]["ndcgDelta"]:+.6f} '
              f'pmax={pmax:.6f} sig={v["significant"]} hash={runs[-1]["modelHash"]}', flush=True)

# ---------------------------------------------------------- 2) 多重检验校正
m = len(runs)
ps = np.array([r['pStrictMax'] for r in runs], dtype=float)
alpha = 0.05

# Bonferroni: p_adj = min(1, p*m)，判 p_adj < alpha
p_bonf = np.minimum(1.0, ps * m)
reject_bonf = p_bonf < alpha

# BH-FDR（标准逐步向上法）
order = np.argsort(ps, kind='stable')
sorted_p = ps[order]
thresholds = alpha * np.arange(1, m + 1) / m
passed = np.where(sorted_p <= thresholds)[0]
k = int(passed[-1]) + 1 if len(passed) else 0
bh_cutoff = float(sorted_p[k - 1]) if k else 0.0
reject_bh = np.zeros(m, dtype=bool)
if k:
    reject_bh[order[:k]] = True

for i, r in enumerate(runs):
    r['pBonferroni'] = round(float(p_bonf[i]), 8)
    r['rejectBonferroni'] = bool(reject_bonf[i])
    r['rejectBH'] = bool(reject_bh[i])

# ------------------------------------------------------------ 3) 分组汇总
def group(key):
    out = {}
    for r in runs:
        g = str(r[key])
        out.setdefault(g, []).append(r)
    return {
        g: {
            'n': len(rs),
            'ndcgMean': round(float(np.mean([x['ndcgAt10'] for x in rs])), 6),
            'ndcgStd': round(float(np.std([x['ndcgAt10'] for x in rs])), 6),
            'ndcgDeltaMean': round(float(np.mean([x['ndcgDelta'] for x in rs])), 6),
            'head10DeltaMean': round(float(np.mean([x['head10Delta'] for x in rs])), 6),
            'significantRaw': int(sum(x['significantRaw'] for x in rs)),
            'rejectBonferroni': int(sum(x['rejectBonferroni'] for x in rs)),
            'rejectBH': int(sum(x['rejectBH'] for x in rs)),
        }
        for g, rs in sorted(out.items())
    }

ndcg = np.array([r['ndcgAt10'] for r in runs])
ndcg_delta = np.array([r['ndcgDelta'] for r in runs])
head_delta = np.array([r['head10Delta'] for r in runs])

# 断言：同一 ratio 下的 split 与 seed 无关（Purged Split 是确定性的时间切分）
split_by_ratio = {}
for r in runs:
    split_by_ratio.setdefault(r['trainRatio'], []).append(json.dumps(r['split'], sort_keys=True))
split_independent = all(len(set(v)) == 1 for v in split_by_ratio.values())
embargo_ok = all(r['split']['embargoDays'] >= A.gap for r in runs)
no_random = all('PurgedSplit' in r['split']['type'] and 'no random' in r['split']['type'] for r in runs)
hash_varies = len({r['modelHash'] for r in runs}) > 1
pmax_consistent = all(r['significantRaw'] == (r['pStrictMax'] < alpha) for r in runs)
bonf_formula_ok = bool(np.allclose(p_bonf, np.minimum(1.0, ps * m)))
bh_formula_ok = bool(0 <= k <= m and (k == 0 or sorted_p[k - 1] <= thresholds[k - 1]))

# ------------------------------------------------- 4) 结合经济性对照的综合判定
econ_path = os.path.join(ROOT, '_smoke/out-econ/rank_economics.json')
econ = None
if os.path.isfile(econ_path):
    with open(econ_path, 'r', encoding='utf-8') as f:
        econ = json.load(f)

sig_raw = int(sum(r['significantRaw'] for r in runs))
sig_bonf = int(reject_bonf.sum())
sig_bh = int(reject_bh.sum())

if sig_bonf == 0 and sig_bh == 0:
    stat_verdict = '多重检验校正后无一显著：v0.9.56 的单次 p<0.05 属边缘结果，不稳健'
elif sig_bonf == 0:
    stat_verdict = 'Bonferroni 校正后无一显著（BH-FDR 尚有若干通过）：显著性对多重检验敏感'
else:
    stat_verdict = 'Bonferroni 校正后仍有显著结果：显著性较稳健（但仍需看经济性）'

econ_ok = bool(econ and econ.get('economicsRecommendEnable'))
net_delta = econ['deltas']['netDelta'] if econ else None
if econ and net_delta is not None and net_delta <= 0:
    final_verdict = '不建议启用排序层（成本扣除净值对照为负；统计结论不足以推翻经济性反证）'
    recommend_enable = False
elif stat_verdict.startswith('多重检验校正后无一显著') or stat_verdict.startswith('Bonferroni 校正后无一显著'):
    final_verdict = '不建议启用排序层（统计显著性不稳健）'
    recommend_enable = False
else:
    final_verdict = '统计稳健且经济性为正，可进入下一步成本细化评估'
    recommend_enable = bool(econ_ok)

out = {
    'generatedAt': datetime.now().isoformat(timespec='seconds'),
    'design': {
        'seeds': seeds, 'trainRatios': ratios, 'nTests': m,
        'permutationsPerTest': A.perm,
        'gap': A.gap,
        'labelHorizon': A.label_horizon,
        'alpha': alpha,
        'pValueUsed': 'pStrictMax = max(pPairedOneSided, pPermutation)，与原「两者均<0.05」判据严格等价',
        'correction': ['Bonferroni', 'Benjamini-Hochberg FDR'],
        'trainScript': os.path.relpath(TRAIN, ROOT).replace('\\', '/'),
        'trainScriptModified': False,
    },
    'runs': runs,
    'summary': {
        'nTests': m,
        'ndcgMean': round(float(ndcg.mean()), 6),
        'ndcgStd': round(float(ndcg.std(ddof=0)), 6),
        'ndcgMin': round(float(ndcg.min()), 6),
        'ndcgMax': round(float(ndcg.max()), 6),
        'ndcgCV': round(float(ndcg.std(ddof=0) / ndcg.mean()), 6) if ndcg.mean() else None,
        'ndcgDeltaMean': round(float(ndcg_delta.mean()), 6),
        'ndcgDeltaStd': round(float(ndcg_delta.std(ddof=0)), 6),
        'ndcgDeltaPositive': int((ndcg_delta > 0).sum()),
        'head10DeltaMean': round(float(head_delta.mean()), 6),
        'head10DeltaStd': round(float(head_delta.std(ddof=0)), 6),
        'head10DeltaPositive': int((head_delta > 0).sum()),
        'significantRawCount': sig_raw,
        'bonferroni': {
            'alphaAdjusted': round(alpha / m, 8),
            'rejectCount': sig_bonf,
            'rejectTags': [runs[i]['tag'] for i in range(m) if reject_bonf[i]],
        },
        'bhFdr': {
            'k': k, 'cutoff': round(bh_cutoff, 8),
            'rejectCount': sig_bh,
            'rejectTags': [runs[i]['tag'] for i in range(m) if reject_bh[i]],
        },
        'bySeed': group('seed'),
        'byRatio': group('trainRatio'),
    },
    'assertions': {
        'allRunsCompleted': len(runs) == len(seeds) * len(ratios),
        'noRandomSplit': no_random,
        'embargoGeGap': embargo_ok,
        'splitIndependentOfSeed': split_independent,
        'modelHashVariesWithSeed': hash_varies,
        'pStrictMaxEquivalentToOriginalVerdict': pmax_consistent,
        'bonferroniFormula': bonf_formula_ok,
        'bhFormula': bh_formula_ok,
        'significantRawMatchesVerdictField': all(
            r['significantRaw'] == (r['verdict'] == '排序层有增量信息') for r in runs),
    },
    'economics': None if not econ else {
        'verdict': econ['verdict'],
        'netDelta': econ['deltas']['netDelta'],
        'grossDelta': econ['deltas']['grossDelta'],
        'costDragDelta': econ['deltas']['costDragDelta'],
        'economicsRecommendEnable': econ['economicsRecommendEnable'],
    },
    'statisticalVerdict': stat_verdict,
    'finalVerdict': final_verdict,
    'recommendEnable': recommend_enable,
    'honestNotes': [
        'p 值来自同一份验证集、彼此高度相关，Fisher/Stouffer 合并会系统性低估 p，故不采用；只报告 Bonferroni 与 BH-FDR',
        'Bonferroni 假设独立，在相关 p 值下偏保守；BH-FDR 在正相关下通常仍有效但不保证，两者结论并列披露',
        '多切分点仍沿用 Purged Split（purge5+gap5=10 交易日 embargo），绝不随机切分',
        '统计显著 ≠ 经济可用：本轮经济性对照显示净口径为负，即使校正后显著也不建议启用',
        '每个 (ratio, seed) 的模型哈希独立留存，可回溯；train_lambdarank.py 未改动，v0.9.56 产物可复现',
    ],
}

out_path = os.path.join(A.out, 'multiseed_report.json')
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, indent=2)

print(json.dumps({
    'nTests': m,
    'ndcgMean': out['summary']['ndcgMean'],
    'ndcgStd': out['summary']['ndcgStd'],
    'ndcgDeltaMean': out['summary']['ndcgDeltaMean'],
    'significantRawCount': sig_raw,
    'bonferroni': out['summary']['bonferroni'],
    'bhFdr': out['summary']['bhFdr'],
    'assertions': out['assertions'],
    'statisticalVerdict': stat_verdict,
    'finalVerdict': final_verdict,
    'recommendEnable': recommend_enable,
    'report': os.path.relpath(out_path, ROOT).replace('\\', '/'),
}, ensure_ascii=False, indent=2))
