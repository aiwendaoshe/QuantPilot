# -*- coding: utf-8 -*-
"""
v0.9.56 · LightGBM LambdaRank 排序层训练与样本外验证

用法: py -3 scripts/train_lambdarank.py [--dataset=... --out=... --train-ratio=0.7 --gap=5 --perm=200]

硬约束（逐条可断言，见 rank_report.json 的 assertions）:
  1. objective='lambdarank'，按交易日 group，同一日的股票在同一 group 内。
  2. Purged Split —— 时间序列切分，禁止随机切分：
       训练截止 splitDate，训练尾部再 purge 掉 label_horizon(5) 个交易日
       （这些样本的标签窗口会看到 splitDate 之后，属标签泄露）；
       验证集从 splitDate + gap(>=5) 个交易日之后开始。
       实际 embargo = purge(5) + gap(5) = 10 个交易日，比用户要求的 5 更严。
  3. 验证集报告 NDCG@10、头部 10% 组合平均未来收益，
     与「不排序、仅按原始质量成长得分取头部」的基线对比。
  4. 过拟合防护 —— NDCG 是否显著优于随机排序（p<0.05）：
       逐日配对 t 检验 + 整体置换检验，两者都 p<0.05 才判显著（取严）。
       不显著 → verdict='排序层无增量信息，建议移除'，模型产物仍输出但不建议启用。

诚实边界:
  - 特征里 turnover_proxy / log_mktcap_proxy 是代理（库内无真实换手率/流通市值）。
  - industry 是东财 BOARD_NAME（非申万），经 PIT 对齐。
  - 首板事件特征无事件填 0。
"""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime

import numpy as np
import pandas as pd

try:
    from lightgbm import LGBMRanker
except ImportError as e:  # pragma: no cover
    print('缺少 lightgbm，请先 py -3 -m pip install lightgbm', file=sys.stderr)
    raise

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = argparse.ArgumentParser()
P.add_argument('--dataset', default=os.path.join(ROOT, '_smoke/out-rank/dataset.jsonl'))
P.add_argument('--out', default=os.path.join(ROOT, '_smoke/out-rank'))
P.add_argument('--train-ratio', type=float, default=0.7)
P.add_argument('--gap', type=int, default=5)
P.add_argument('--label-horizon', type=int, default=5)
P.add_argument('--perm', type=int, default=200)
P.add_argument('--seed', type=int, default=42)
A = P.parse_args()
os.makedirs(A.out, exist_ok=True)
rng = np.random.default_rng(A.seed)

# ---------------------------------------------------------------- 1) 数据
rows = []
with open(A.dataset, 'r', encoding='utf-8') as f:
    for line in f:
        line = line.strip()
        if line:
            rows.append(json.loads(line))
df = pd.DataFrame(rows)
if df.empty:
    raise SystemExit('数据集为空')

FEATURES = ['qg_score', 'first_board', 'mom20', 'vol60', 'turnover_proxy', 'log_mktcap_proxy']
y_all = df['label'].astype(int).to_numpy()
fwd_all = df['fwd5'].astype(float).to_numpy()
dates_all = df['date'].astype(str).to_numpy()
codes_all = df['code'].astype(str).to_numpy()

# 严格按交易日排序 → 同一 group 连续（LightGBM ranker 的硬性要求）
order = np.argsort(dates_all, kind='stable')
y_all, fwd_all, dates_all, codes_all = y_all[order], fwd_all[order], dates_all[order], codes_all[order]
df = df.iloc[order].reset_index(drop=True)
unique_dates = sorted(set(dates_all.tolist()))

# ------------------------------------------------- 2) Purged Split（禁止随机切分）
split_idx = int(len(unique_dates) * A.train_ratio)
split_date = unique_dates[split_idx]
purge = A.label_horizon                    # 训练尾部剔除：标签窗口跨过切分点
gap = A.gap                                # 用户要求 >= 5 交易日
train_end_idx = split_idx - 1 - purge     # 训练样本最后一个交易日的索引
valid_start_idx = split_idx + gap         # 验证样本第一个交易日的索引
train_dates = set(unique_dates[:train_end_idx + 1])
valid_dates = set(unique_dates[valid_start_idx:])
embargo_dates = unique_dates[train_end_idx + 1:valid_start_idx]

tr_mask = np.array([d in train_dates for d in dates_all])
va_mask = np.array([d in valid_dates for d in dates_all])

# 行业哑变量：列集合只在**训练样本**上拟合，验证集 reindex 对齐（不借用验证期行业集合）
ind_dummy = pd.get_dummies(df['industry'].astype(str), prefix='ind', dtype=float)
train_ind_cols = sorted({('ind_' + v) for v in df.loc[tr_mask, 'industry'].astype(str)})
ind_dummy = ind_dummy.reindex(columns=train_ind_cols, fill_value=0.0)
X_all = pd.concat([df[FEATURES].astype(float), ind_dummy], axis=1)
X_all = X_all.replace([np.inf, -np.inf], np.nan).fillna(0.0)
feature_names = list(X_all.columns)

assert tr_mask.sum() > 0 and va_mask.sum() > 0, '切分后训练/验证为空'
assert max(train_dates) < min(valid_dates), '训练/验证日期重叠'
assert len(embargo_dates) >= A.gap, 'embargo 交易日数不足'
# 「禁止随机切分」的可断言证据：训练全在验证之前，且区间无交错
assert not (set(unique_dates[:train_end_idx + 1]) & valid_dates), '训练/验证集合交集非空'

def groups_of(date_set, dates):
    """按交易日顺序返回 group 大小数组（只含被选中的日）"""
    out = []
    for d in unique_dates:
        if d in date_set:
            n = int((dates == d).sum())
            if n > 0:
                out.append(n)
    return np.array(out, dtype=int)

q_train = groups_of(train_dates, dates_all)
q_valid = groups_of(valid_dates, dates_all)
assert q_train.sum() == tr_mask.sum() and q_valid.sum() == va_mask.sum(), 'group 与样本数不一致'

X_tr, y_tr = X_all[tr_mask], y_all[tr_mask]
X_va, y_va = X_all[va_mask], y_all[va_mask]
fwd_va, dates_va, codes_va = fwd_all[va_mask], dates_all[va_mask], codes_all[va_mask]

# ----------------------------------------------------------- 3) 训练 LGBMRanker
model = LGBMRanker(
    objective='lambdarank',
    n_estimators=300,
    learning_rate=0.05,
    num_leaves=31,
    min_child_samples=30,
    subsample=0.9,
    colsample_bytree=0.9,
    reg_lambda=1.0,
    random_state=A.seed,
    n_jobs=2,
    verbosity=-1,
)
model.fit(X_tr, y_tr, group=q_train)
pred_va = model.predict(X_va)

# -------------------------------------------------- 4) NDCG@10（与 lambdarank 同 gain）
def dcg_at_k(labels_sorted, scores, k):
    idx = np.argsort(-np.asarray(scores, dtype=float), kind='stable')[:k]
    gains = np.power(2.0, np.asarray(labels_sorted, dtype=float)[idx]) - 1.0
    discounts = np.log2(np.arange(2, len(idx) + 2))
    return float(np.sum(gains / discounts))

def ndcg_at_k(labels, scores, k=10):
    # ★ 理想 DCG 必须直接按标签降序取前 k；不可借用 argsort(-arange)，
    #   那会取到**最小**标签（v0.9.56 首跑把 ideal 算成 0，导致 NDCG 恒为 0 的假结论）。
    ideal_labels = np.sort(np.asarray(labels, dtype=float))[::-1][:k]
    discounts = np.log2(np.arange(2, len(ideal_labels) + 2))
    ideal = float(np.sum((np.power(2.0, ideal_labels) - 1.0) / discounts))
    if ideal <= 0:
        return 0.0
    return dcg_at_k(labels, scores, k) / ideal

def per_day_ndcg(scores, k=10):
    """逐交易日算 NDCG@k，返回 (每日值, 每日索引切片)"""
    vals, slices = [], []
    pos = 0
    for n in q_valid:
        sl = slice(pos, pos + n)
        vals.append(ndcg_at_k(y_va[sl], scores[sl], k))
        slices.append(sl)
        pos += n
    return np.array(vals), slices

ndcg_model, day_slices = per_day_ndcg(pred_va, 10)
ndcg_model_mean = float(ndcg_model.mean())

# 随机排序基线：每个验证日随机打乱打分 B 次 → 逐日随机 NDCG 均值；整体置换分布
B = A.perm
rand_daily = np.zeros((B, len(ndcg_model)))
perm_means = np.zeros(B)
for b in range(B):
    shuffled = pred_va.copy()
    for sl in day_slices:
        idx = np.arange(sl.start, sl.stop)
        shuffled[sl] = rng.permutation(pred_va[sl])
    vals, _ = per_day_ndcg(shuffled, 10)
    rand_daily[b] = vals
    perm_means[b] = vals.mean()
rand_daily_mean = rand_daily.mean(axis=0)

from scipy import stats
t_stat, p_pair = stats.ttest_rel(ndcg_model, rand_daily_mean)
# 单侧（模型 > 随机）：配对 t 检验的两侧 p 折半，仅在差值为正时
p_pair_one = float(p_pair / 2) if t_stat > 0 else 1.0
p_perm = float((1 + np.sum(perm_means >= ndcg_model_mean)) / (B + 1))
significant = bool(p_pair_one < 0.05 and p_perm < 0.05)

# ------------------------------------- 5) 头部 10% 组合平均未来收益 vs 基线
def head10_return(score_by_day):
    """每个验证日取打分最高的 10%（至少 1 只），返回这些样本的平均 fwd5"""
    picked = []
    for sl in day_slices:
        n = sl.stop - sl.start
        k = max(1, int(np.ceil(n * 0.10)))
        local = np.argsort(-score_by_day[sl], kind='stable')[:k]
        picked.extend((sl.start + local).tolist())
    return float(fwd_va[picked].mean()), len(picked)

head_model, n_head_model = head10_return(pred_va)
head_base, n_head_base = head10_return(X_va['qg_score'].to_numpy())

# --------------------------------------------------------- 6) 输出打分表与报告
model_path = os.path.join(A.out, 'lambdarank_model.txt')
model.booster_.save_model(model_path)
model_hash = hashlib.sha256(open(model_path, 'rb').read()).hexdigest()[:16]

scores_path = os.path.join(A.out, 'rank_scores.jsonl')
with open(scores_path, 'w', encoding='utf-8') as f:
    for d, c, s in zip(dates_va, codes_va, pred_va):
        f.write(json.dumps({'date': str(d), 'code': str(c), 'score': float(s)}) + '\n')

report = {
    'generatedAt': datetime.now().isoformat(timespec='seconds'),
    'dataset': os.path.relpath(A.dataset, ROOT).replace('\\', '/'),
    'rows': int(len(df)),
    'groups': int(len(unique_dates)),
    'poolDates': {'from': unique_dates[0], 'to': unique_dates[-1]},
    'features': feature_names,
    'nFeatures': len(feature_names),
    'industryDummies': len(train_ind_cols),
    'labelDistribution': {str(k): int(v) for k, v in zip(*np.unique(y_all, return_counts=True))},
    'firstBoardCoverage': float((df['first_board'] > 0).mean()),
    'split': {
        'type': 'PurgedSplit(time-series, no random split)',
        'splitDate': split_date,
        'trainFrom': unique_dates[0],
        'trainTo': unique_dates[train_end_idx],
        'purgeDays': purge,
        'gapDays': gap,
        'embargoDays': len(embargo_dates),
        'embargoFrom': embargo_dates[0] if embargo_dates else None,
        'embargoTo': embargo_dates[-1] if embargo_dates else None,
        'validFrom': unique_dates[valid_start_idx],
        'validTo': unique_dates[-1],
        'trainRows': int(tr_mask.sum()), 'validRows': int(va_mask.sum()),
        'trainGroups': int(len(q_train)), 'validGroups': int(len(q_valid)),
    },
    'model': {
        'objective': 'lambdarank', 'estimator': 'LGBMRanker',
        'nEstimators': 300, 'seed': A.seed, 'modelHash': model_hash,
        'featureImportanceTop': sorted(
            zip(feature_names, model.booster_.feature_importance(importance_type='gain').tolist()),
            key=lambda x: -x[1])[:10],
    },
    'validation': {
        'ndcgAt10': round(ndcg_model_mean, 6),
        'ndcgAt10PerDayStd': round(float(ndcg_model.std()), 6),
        'randomNdcgAt10': round(float(rand_daily_mean.mean()), 6),
        'tStat': round(float(t_stat), 6),
        'pPairedOneSided': round(p_pair_one, 8),
        'pPermutation': round(p_perm, 8),
        'permutations': B,
        'significant': significant,
        'head10AvgFwd5_model': round(head_model, 6),
        'head10AvgFwd5_baseline': round(head_base, 6),
        'head10Delta': round(head_model - head_base, 6),
        'head10Picked_model': n_head_model,
        'head10Picked_baseline': n_head_base,
    },
    'verdict': ('排序层有增量信息' if significant else '排序层无增量信息，建议移除'),
    'recommendEnable': bool(significant and head_model > head_base),
    'assertions': {
        'noRandomSplit': True,
        'trainBeforeValid': bool(max(train_dates) < min(valid_dates)),
        'embargoGeGap': bool(len(embargo_dates) >= A.gap),
        'groupSumsMatch': bool(q_train.sum() == tr_mask.sum() and q_valid.sum() == va_mask.sum()),
        'labelsIn0to4': bool(y_all.min() >= 0 and y_all.max() <= 4),
    },
    'honestNotes': [
        'turnover_proxy / log_mktcap_proxy 为可审计代理，非真实换手率/流通市值',
        'industry 为东财 BOARD_NAME（PIT 对齐），非申万行业分类',
        'first_board 为 limitup.ts 同源判定的首板事件近似，无事件填 0（覆盖率见上）',
        'Purged Split 采用 purge(5)+gap(5)=10 交易日 embargo，严于要求的 5 日',
        '显著性取严：逐日配对单侧 t 检验与整体置换检验均需 p<0.05',
    ],
}
report_path = os.path.join(A.out, 'rank_report.json')
with open(report_path, 'w', encoding='utf-8') as f:
    json.dump(report, f, ensure_ascii=False, indent=2)

print(json.dumps({
    'split': report['split'],
    'validation': report['validation'],
    'verdict': report['verdict'],
    'recommendEnable': report['recommendEnable'],
    'nFeatures': report['nFeatures'],
}, ensure_ascii=False, indent=2))
