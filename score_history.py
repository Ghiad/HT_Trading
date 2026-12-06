# -*- coding: utf-8 -*-
"""单标的历史评分轨迹与零未来函数历史检验（供 /api/history/score 调用）。

功能：
  1) 期货 / 指数 / 外盘（score_algo.py）：
     严格按逐日截断重放最近 N 个交易日（默认 500 日，约 2 年），
     输出各周期历史评分序列、单日跳变/次日翻脸率、5 档前瞻收益（5日/20日/MAE）、
     策略防守位触发率及最近 10 次高分新触发记录。
  2) A 股个股（stock_algo.py）：
     对任意 A 股（支持全市场 5,500+ 只）严格逐日重放最近 N 个交易日（默认 500 日），
     输出综合分/日线分/周线分/严格符合标记序列、稳定性统计、分档收益、
     严格符合历史胜率及最近 10 次启动信号触发实绩。
"""
import os
import re
import json
import math
import time
import warnings
from collections import defaultdict

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")

from config import ROOT, DATA_DIR
import score_algo as sa
import stock_algo as sta

HT_DATA_DIR = os.path.join(ROOT, "HT_Trading_System_data")
ONDEMAND_DIR = os.path.join(HT_DATA_DIR, "ondemand")
STOCK_CACHE_DIR = os.path.join(ROOT, "update_tool", "data_stock")

BUCKET_ORDER = ["[-100,-50)", "[-50,-15)", "[-15,+15]", "(+15,+50]", "(+50,+100]"]
ASSET_PERIODS = ["总分", "一周", "一个月", "一季度", "半年"]


def _bucket5(v):
    if v < -50:
        return "[-100,-50)"
    if v < -15:
        return "[-50,-15)"
    if v <= 15:
        return "[-15,+15]"
    if v <= 50:
        return "(+15,+50]"
    return "(+50,+100]"


def _summarize(rets, maes=None):
    arr = np.asarray([r for r in rets if r is not None and np.isfinite(r)], dtype=float)
    if len(arr) == 0:
        return {"n": 0, "mean": None, "win": None, "plr": None, "mae": None}
    wins = arr[arr > 0]
    losses = arr[arr < 0]
    avg_w = float(wins.mean() * 100) if len(wins) else 0.0
    avg_l = float(abs(losses.mean()) * 100) if len(losses) else 0.0
    out = {
        "n": int(len(arr)),
        "mean": round(float(arr.mean() * 100), 2),
        "win": round(float((arr > 0).mean() * 100), 1),
        "plr": round(avg_w / avg_l, 2) if avg_l > 1e-9 else None,
        "mae": None,
    }
    if maes is not None:
        marr = np.asarray([m for m in maes if m is not None and np.isfinite(m)], dtype=float)
        if len(marr):
            out["mae"] = round(float(np.median(marr) * 100), 2)
    return out


def _load_asset_bars(code):
    """读取期货/指数/外盘历史日K（优先 update_tool/data/*.csv，回退 HT_Trading_System_data/{code}.js）。"""
    safe = re.sub(r"[^0-9A-Za-z]", "_", str(code))
    csv_path = os.path.join(DATA_DIR, safe + ".csv")
    bars = []
    if os.path.exists(csv_path):
        df = pd.read_csv(csv_path, dtype={"date": str})
        for r in df.itertuples():
            try:
                o, h, l, c = float(r.open), float(r.high), float(r.low), float(r.close)
                if any(math.isnan(v) for v in (o, h, l, c)) or c <= 0 or h < l:
                    continue
                v = 0.0 if pd.isna(r.volume) else float(r.volume)
                bars.append({"date": str(r.date), "open": o, "high": h, "low": l, "close": c, "volume": v})
            except Exception:
                continue
        if bars:
            return bars

    # 回退：读取外盘/分片 JS（如 ex_CAD.js / ex_GC.js）
    for cand in (f"ex_{safe}.js", safe + ".js", f"ext_{safe}.js", str(code) + ".js"):
        jp = os.path.join(HT_DATA_DIR, cand)
        if os.path.exists(jp):
            txt = open(jp, "r", encoding="utf-8").read()
            m = re.search(r"window\.HT_BARS\[[^\]]+\]=(\[.*\]);\s*$", txt, re.S) or re.search(r"=(\[.*\]);\s*$", txt, re.S)
            if m:
                arr = json.loads(m.group(1))
                for r in arr:
                    try:
                        o, h, l, c = float(r[1]), float(r[2]), float(r[3]), float(r[4])
                        if c <= 0 or h < l:
                            continue
                        bars.append({"date": str(r[0]), "open": o, "high": h, "low": l, "close": c, "volume": float(r[5] or 0)})
                    except Exception:
                        continue
                if bars:
                    return bars
    return bars


def compute_asset_history(code, days=500):
    """对单个期货/指数/外盘标的逐日滚动回放 score_algo.py（零未来函数）。"""
    t0 = time.time()
    bars = _load_asset_bars(code)
    n = len(bars)
    if n < 100:
        raise ValueError(f"标的 {code} 有效日K不足（仅 {n} 根，需≥100根）")

    days = max(120, min(800, int(days)))
    start_i = max(85, n - days)
    closes = np.array([b["close"] for b in bars], dtype=float)
    lows = np.array([b["low"] for b in bars], dtype=float)

    dates = []
    series_map = {p: [] for p in ASSET_PERIODS}
    sub_map = {p: {"chan": [], "tsai": [], "dow": []} for p in ["一周", "一个月", "一季度", "半年"]}
    def_info = {p: [] for p in ["一周", "一个月", "一季度", "半年"]}  # (mode, defense)

    eval_indices = []
    for i in range(start_i, n):
        seg = bars[max(0, i - 380): i + 1]
        res = sa.score_symbol(seg)
        if res.get("status") != "ok":
            continue
        dates.append(bars[i]["date"])
        eval_indices.append(i)
        series_map["总分"].append(int(res["score"]))
        for p in ["一周", "一个月", "一季度", "半年"]:
            pp = res["periods"][p]
            series_map[p].append(int(pp["composite_score"]))
            sub_map[p]["chan"].append(int(pp["chan_score"]))
            sub_map[p]["tsai"].append(int(pp["tsai_score"]))
            sub_map[p]["dow"].append(int(pp["dow_score"]))
            def_info[p].append((pp.get("mode"), pp.get("defense")))

    m = len(dates)
    if m < 20:
        raise ValueError(f"标的 {code} 有效历史评分点不足")

    stats_by_period = {}
    for p in ASSET_PERIODS:
        sc = series_map[p]
        jumps = [abs(sc[k] - sc[k - 1]) for k in range(1, m)]
        ge50_n = ge50_neg = ge50_nonbull = 0
        ge80_n = ge80_neg = 0
        le50_n = le50_pos = 0
        streaks = []
        cur_st = 0

        bk_r5 = {b: [] for b in BUCKET_ORDER}
        bk_r20 = {b: [] for b in BUCKET_ORDER}
        bk_mae20 = {b: [] for b in BUCKET_ORDER}
        hi_r5, hi_r20, hi_mae20 = [], [], []
        def_n = def_hit20 = 0
        events = []

        for k in range(m):
            s = sc[k]
            idx = eval_indices[k]
            c0 = closes[idx]
            r5 = (closes[idx + 5] / c0 - 1.0) if idx + 5 < n else None
            r20 = (closes[idx + 20] / c0 - 1.0) if idx + 20 < n else None
            mae20 = (lows[idx + 1: idx + 21].min() / c0 - 1.0) if idx + 20 < n else None

            if k > 0:
                ps = sc[k - 1]
                if ps >= 50:
                    ge50_n += 1
                    if s < 0:
                        ge50_neg += 1
                    if s < 15:
                        ge50_nonbull += 1
                if ps >= 80:
                    ge80_n += 1
                    if s < 0:
                        ge80_neg += 1
                if ps <= -50:
                    le50_n += 1
                    if s > 0:
                        le50_pos += 1

            if s >= 15:
                cur_st += 1
            else:
                if cur_st > 0:
                    streaks.append(cur_st)
                    cur_st = 0

            bk = _bucket5(s)
            if r5 is not None:
                bk_r5[bk].append(r5)
            if r20 is not None:
                bk_r20[bk].append(r20)
                bk_mae20[bk].append(mae20)

            if s >= 50:
                if r5 is not None:
                    hi_r5.append(r5)
                if r20 is not None:
                    hi_r20.append(r20)
                    hi_mae20.append(mae20)

            # 新高分触发事件（当日 >= 50 且前一日 < 50）
            if s >= 50 and (k == 0 or sc[k - 1] < 50):
                # 计算本次 >=15 偏多持续天数
                hold = 1
                while k + hold < m and sc[k + hold] >= 15:
                    hold += 1
                events.append({
                    "date": dates[k],
                    "close": round(float(c0), 2),
                    "score": s,
                    "nextScore": sc[k + 1] if k + 1 < m else None,
                    "streak": hold,
                    "ret5": round(float(r5 * 100), 2) if r5 is not None else None,
                    "ret20": round(float(r20 * 100), 2) if r20 is not None else None,
                    "mae20": round(float(mae20 * 100), 2) if mae20 is not None else None,
                })

            if p in def_info and idx + 20 < n:
                mode, dv = def_info[p][k]
                if mode == "多" and dv is not None:
                    def_n += 1
                    if lows[idx + 1: idx + 21].min() <= float(dv):
                        def_hit20 += 1

        if cur_st > 0:
            streaks.append(cur_st)

        stats_by_period[p] = {
            "obs": m,
            "meanJump": round(float(np.mean(jumps)), 1) if jumps else 0.0,
            "p90Jump": round(float(np.percentile(jumps, 90)), 1) if jumps else 0.0,
            "ge50Count": ge50_n,
            "ge50NextNegPct": round(ge50_neg / ge50_n * 100, 1) if ge50_n else None,
            "ge50NextDropPct": round(ge50_nonbull / ge50_n * 100, 1) if ge50_n else None,
            "ge80Count": ge80_n,
            "ge80NextNegPct": round(ge80_neg / ge80_n * 100, 1) if ge80_n else None,
            "le50NextPosPct": round(le50_pos / le50_n * 100, 1) if le50_n else None,
            "avgBullStreak": round(float(np.mean(streaks)), 1) if streaks else None,
            "defHit20Pct": round(def_hit20 / def_n * 100, 1) if def_n else None,
            "high5d": _summarize(hi_r5),
            "high20d": _summarize(hi_r20, hi_mae20),
            "buckets": [
                {"bucket": b, "d5": _summarize(bk_r5[b]), "d20": _summarize(bk_r20[b], bk_mae20[b])}
                for b in BUCKET_ORDER
            ],
            "recentEvents": list(reversed(events[-12:])),
        }

    return {
        "ok": True,
        "type": "asset",
        "code": code,
        "elapsedMs": int((time.time() - t0) * 1000),
        "range": [dates[0], dates[-1]],
        "obs": m,
        "series": {
            "dates": dates,
            "scores": series_map,
            "sub": sub_map,
        },
        "stats": stats_by_period,
    }


def _load_stock_bars(code, fetch_qfq_fn=None):
    """获取单只 A 股尽量完整的历史日K（优先长历史缓存，保证可回放近 2 年）。"""
    code = str(code).strip().zfill(6)
    bars = []

    # 1) 优先用 ondemand 缓存（含长历史前复权日K）
    od_path = os.path.join(ONDEMAND_DIR, f"{code}.json")
    if os.path.exists(od_path):
        try:
            obj = json.load(open(od_path, "r", encoding="utf-8"))
            raw = (obj.get("stock") or {}).get("bars") or []
            if len(raw) >= 350:
                return [
                    {"date": str(r[0]), "open": float(r[1]), "high": float(r[2]),
                     "low": float(r[3]), "close": float(r[4]), "volume": float(r[5] or 0)}
                    for r in raw
                ]
        except Exception:
            pass

    # 1b) 申万有色本地长历史日K分片（无需外网请求，秒读）
    sw_path = os.path.join(HT_DATA_DIR, "sw_nonferrous", f"{code}.js")
    if os.path.exists(sw_path):
        try:
            txt = open(sw_path, "r", encoding="utf-8").read()
            m = re.search(r"=(\[.*\]);\s*$", txt, re.S)
            if m:
                raw = json.loads(m.group(1))
                if len(raw) >= 350:
                    return [
                        {"date": str(r[0]), "open": float(r[1]), "high": float(r[2]),
                         "low": float(r[3]), "close": float(r[4]), "volume": float(r[5] or 0)}
                        for r in raw
                    ]
        except Exception:
            pass

    # 2) 尝试调用实时长历史前复权拉取（约 0.45s，覆盖 10~20 年，给足 500 日回放）
    if fetch_qfq_fn is not None:
        try:
            res = fetch_qfq_fn(code)
            if res and len(res[0]) >= 160:
                return res[0]
        except Exception:
            pass

    # 3) 回退到 data_stock/{code}.csv（约 338 根日K）
    csv_path = os.path.join(STOCK_CACHE_DIR, f"{code}.csv")
    if os.path.exists(csv_path):
        df = pd.read_csv(csv_path, dtype={"date": str})
        for r in df.itertuples():
            try:
                o, h, l, c = float(r.open), float(r.high), float(r.low), float(r.close)
                if any(math.isnan(v) for v in (o, h, l, c)) or c <= 0 or h < l:
                    continue
                v = 0.0 if pd.isna(r.volume) else float(r.volume)
                bars.append({"date": str(r.date), "open": o, "high": h, "low": l, "close": c, "volume": v})
            except Exception:
                continue
    return bars


def compute_stock_history(code, days=500, fetch_qfq_fn=None):
    """对单只 A 股逐日滚动回放 stock_algo.py（零未来函数）。"""
    t0 = time.time()
    code = str(code).strip().zfill(6)
    bars = _load_stock_bars(code, fetch_qfq_fn=fetch_qfq_fn)
    n = len(bars)
    if n < 160:
        raise ValueError(f"股票 {code} 有效日K不足（仅 {n} 根，需≥160根才能生成历史评分）")

    days = max(100, min(650, int(days)))
    start_i = max(150, n - days)
    closes = np.array([b["close"] for b in bars], dtype=float)
    lows = np.array([b["low"] for b in bars], dtype=float)

    dates = []
    rank_s, daily_s, weekly_s, strict_s = [], [], [], []
    eval_indices = []

    for i in range(start_i, n):
        res = sta.score_stock(bars[:i + 1])
        if not res:
            continue
        dates.append(bars[i]["date"])
        eval_indices.append(i)
        rank_s.append(round(float(res["rankScore"]), 1))
        daily_s.append(int(res["dailyScore"]))
        weekly_s.append(int(res["weeklyScore"]))
        strict_s.append(1 if res["strictMatch"] else 0)

    m = len(dates)
    if m < 20:
        raise ValueError(f"股票 {code} 有效历史评分点不足")

    d_jumps = [abs(daily_s[k] - daily_s[k - 1]) for k in range(1, m)]
    r_jumps = [abs(rank_s[k] - rank_s[k - 1]) for k in range(1, m)]

    hi_n = hi_neg = hi_drop = 0
    st_n = st_drop = st_dneg = 0
    st_streaks = []
    cur_st = 0

    bk_r5 = {b: [] for b in BUCKET_ORDER}
    bk_r20 = {b: [] for b in BUCKET_ORDER}
    bk_mae20 = {b: [] for b in BUCKET_ORDER}
    st_r5, st_r20, st_mae20 = [], [], []
    hi_r5, hi_r20, hi_mae20 = [], [], []
    events = []

    for k in range(m):
        rs = rank_s[k]
        ds = daily_s[k]
        ws = weekly_s[k]
        is_st = strict_s[k] == 1
        idx = eval_indices[k]
        c0 = closes[idx]
        r5 = (closes[idx + 5] / c0 - 1.0) if idx + 5 < n else None
        r20 = (closes[idx + 20] / c0 - 1.0) if idx + 20 < n else None
        mae20 = (lows[idx + 1: idx + 21].min() / c0 - 1.0) if idx + 20 < n else None

        if k > 0:
            if rank_s[k - 1] >= 50:
                hi_n += 1
                if rs < 0:
                    hi_neg += 1
                if rs < 15:
                    hi_drop += 1
            if strict_s[k - 1] == 1:
                st_n += 1
                if not is_st:
                    st_drop += 1
                if ds < 0:
                    st_dneg += 1

        if is_st:
            cur_st += 1
        else:
            if cur_st > 0:
                st_streaks.append(cur_st)
                cur_st = 0

        bk = _bucket5(rs)
        if r5 is not None:
            bk_r5[bk].append(r5)
        if r20 is not None:
            bk_r20[bk].append(r20)
            bk_mae20[bk].append(mae20)

        if rs >= 50:
            if r5 is not None:
                hi_r5.append(r5)
            if r20 is not None:
                hi_r20.append(r20)
                hi_mae20.append(mae20)

        if is_st:
            if r5 is not None:
                st_r5.append(r5)
            if r20 is not None:
                st_r20.append(r20)
                st_mae20.append(mae20)

        # 新触发事件：优先记录 strictMatch 新触发，若历史极少则记录 rankScore>=50 新触发
        is_trig = is_st and (k == 0 or strict_s[k - 1] == 0)
        if is_trig:
            hold = 1
            while k + hold < m and strict_s[k + hold] == 1:
                hold += 1
            events.append({
                "date": dates[k],
                "close": round(float(c0), 2),
                "score": rs,
                "daily": ds,
                "weekly": ws,
                "strict": True,
                "nextScore": rank_s[k + 1] if k + 1 < m else None,
                "nextDaily": daily_s[k + 1] if k + 1 < m else None,
                "streak": hold,
                "ret5": round(float(r5 * 100), 2) if r5 is not None else None,
                "ret20": round(float(r20 * 100), 2) if r20 is not None else None,
                "mae20": round(float(mae20 * 100), 2) if mae20 is not None else None,
            })

    if cur_st > 0:
        st_streaks.append(cur_st)

    # 若从未触发严格符合，回退记录 rankScore>=50 的新触发点
    if not events:
        for k in range(m):
            if rank_s[k] >= 50 and (k == 0 or rank_s[k - 1] < 50):
                idx = eval_indices[k]
                c0 = closes[idx]
                r5 = (closes[idx + 5] / c0 - 1.0) if idx + 5 < n else None
                r20 = (closes[idx + 20] / c0 - 1.0) if idx + 20 < n else None
                mae20 = (lows[idx + 1: idx + 21].min() / c0 - 1.0) if idx + 20 < n else None
                hold = 1
                while k + hold < m and rank_s[k + hold] >= 15:
                    hold += 1
                events.append({
                    "date": dates[k],
                    "close": round(float(c0), 2),
                    "score": rank_s[k],
                    "daily": daily_s[k],
                    "weekly": weekly_s[k],
                    "strict": False,
                    "nextScore": rank_s[k + 1] if k + 1 < m else None,
                    "nextDaily": daily_s[k + 1] if k + 1 < m else None,
                    "streak": hold,
                    "ret5": round(float(r5 * 100), 2) if r5 is not None else None,
                    "ret20": round(float(r20 * 100), 2) if r20 is not None else None,
                    "mae20": round(float(mae20 * 100), 2) if mae20 is not None else None,
                })

    return {
        "ok": True,
        "type": "stock",
        "code": code,
        "elapsedMs": int((time.time() - t0) * 1000),
        "range": [dates[0], dates[-1]],
        "obs": m,
        "series": {
            "dates": dates,
            "rank": rank_s,
            "daily": daily_s,
            "weekly": weekly_s,
            "strict": strict_s,
        },
        "stats": {
            "obs": m,
            "meanJump": round(float(np.mean(r_jumps)), 1) if r_jumps else 0.0,
            "p90Jump": round(float(np.percentile(r_jumps, 90)), 1) if r_jumps else 0.0,
            "dailyMeanJump": round(float(np.mean(d_jumps)), 1) if d_jumps else 0.0,
            "dailyP90Jump": round(float(np.percentile(d_jumps, 90)), 1) if d_jumps else 0.0,
            "hiCount": hi_n,
            "hiNextNegPct": round(hi_neg / hi_n * 100, 1) if hi_n else None,
            "hiNextDropPct": round(hi_drop / hi_n * 100, 1) if hi_n else None,
            "strictCount": st_n,
            "strictDropNextPct": round(st_drop / st_n * 100, 1) if st_n else None,
            "strictNextDNegPct": round(st_dneg / st_n * 100, 1) if st_n else None,
            "avgStrictStreak": round(float(np.mean(st_streaks)), 1) if st_streaks else None,
            "strict5d": _summarize(st_r5),
            "strict20d": _summarize(st_r20, st_mae20),
            "high5d": _summarize(hi_r5),
            "high20d": _summarize(hi_r20, hi_mae20),
            "buckets": [
                {"bucket": b, "d5": _summarize(bk_r5[b]), "d20": _summarize(bk_r20[b], bk_mae20[b])}
                for b in BUCKET_ORDER
            ],
            "recentEvents": list(reversed(events[-12:])),
        },
    }
