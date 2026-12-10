# -*- coding: utf-8 -*-
"""策略回测引擎 v47 重建版（310% 基线还原）

基于 2026-12-09 保留的 v47 前半段源码（backtest_engine_broken.py）与
v47 / nd47 / ms50 / ms45 / lb0.5 / lb1.0 历史快照反演还原。

核心规则（严格 T 日收盘算信号、T+1 开盘成交，无未来函数）：
  【股票池】剔除北交所（仅保留 0/3/6 开头且 close>0）→ 收窄至四大指数成分股（3760只）
           + ETF 标的；使用 2011~2026 全量数据做指标预热，2013-01-04 起正式回测。
  【个股打分（满分100，MIN_SCORE=50）】
    1) 周K突破（35分）：前一周收盘刚突破前26周高点(<=10%)得35分；已突破(>10%)或接近(>=95%)得20分
    2) 上方空间（20分）：距前52周高点空间 >=15%→20, >=10%→12, >=5%→6
    3) 历史分位（15分）：750日区间分位 <=30%→15, <=50%→10, <=70%→5
    4) 日K趋势（20分）：MA20>MA60 且 close>MA20 且 MA20上行→20；MA20>MA60且上行→10
    5) 量能放大（10分）：5日/20日均量比 >=1.5→10, >=1.3→7, >=1.1→3
    周选排序 = 个股打分 + W底形态加分（w_bottom_score，0~40分）。
  【风控与仓位】
    - 整体仓位上限 GROSS_CAP=80%，单股初始 5%，常规上限 30 只
    - 全局弱市限仓：申万行业等权均值跌破 10 日均线时，持仓上限收紧至 DEFENSIVE_HOLD=8 只
    - 个股卖出：自入场价回落 25% 清仓；所属申万一级行业周K < 10周均线清仓（延后一周生效）
    - 宽基分组风控：沪深300 / 中证500 / 中证1000 周K < 5周均线时（严格延后一周生效，修复原版周内前视），
      该组持仓与新买入均受 <=15% 仓位上限约束
    - 极端避险：中证500 较近30日高点回落 >=18% 时，除纳指外全部清仓
    - 黄金联动（518880）：纳指自历史高点回落 20% 买金 15%，自低点反弹 15% 卖金
    - 红利底仓（510880）：常态 10%，极端避险清仓、解除后恢复
    - 纳指月线体系（513100，NDX_W=25%）：跌破 20 月线（<0.99×ma20m）减半，
      站回 20 月线买回减半前股数（不超买），自高点每回落 25% 加仓 5%。

默认输出到 backtest_result_v47.json（通过 OUT_SUFFIX 控制，不覆盖线上现网结果）。
"""
import os
import json
import time
import warnings
import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")
from config import ROOT

BT = os.path.join(ROOT, "backtest_data")
START = pd.Timestamp("2013-01-01")

POS_LIMIT, POS_INIT = 0.15, 0.05
FEE_BUY, FEE_SELL = 0.0003, 0.0013
MAX_HOLD = 30
DEFENSIVE_HOLD = int(os.getenv("DEFENSIVE_HOLD", "8"))
GROUP_EXPOSURE = 0.15

ETF_TOP = {"518880", "513100", "510880", "510300"}
ETF_TOP_LIMIT = 0.50
ETF_INIT = 0.05
NO_STOP = {"518880", "510880"}
LB_ALL = {"513100"}
LB_INIT = {"513100": float(os.getenv("NDX_W", "0.25"))}
LB_STOP = float(os.getenv("LB_STOP", "0.5"))
LB_DIP = 0.25
LB_ADD = float(os.getenv("LB_ADD", "0.05"))
LB_RESTORE_MODE = os.getenv("LB_RESTORE_MODE", "shares")  # "shares" | "fixed"

GOLD = "518880"
GOLD_INIT = 0.15
GOLD_DROP = float(os.getenv("GOLD_DROP", "0.20"))
GOLD_REBOUND = float(os.getenv("GOLD_REBOUND", "0.15"))

DIV = "510880"
DIV_HIGH = 0.50
DIV_LOW = 0.10
CYB_DROP = float(os.getenv("CYB_DROP", "0.20"))

ZZ_WIN = int(os.getenv("ZZ_WIN", "30"))
ZZ_DROP = float(os.getenv("ZZ_DROP", "0.18"))
STAIR1 = float(os.getenv("STAIR1", "0.25"))
MAX_EXPOSURE = float(os.getenv("GROSS_CAP", "0.8"))
MIN_SCORE = float(os.getenv("MIN_SCORE", "50"))

# 仅用于复现原始 nd47（NDX_W=0 时因 513100 排在 pending['buy'] 首位 amt==0 触发 break 的历史行为）
LEGACY_NDX0_BREAK = os.getenv("LEGACY_NDX0_BREAK", "0") == "1"
# 可选：额外测试周选时是否排除行业走弱股（默认 0，与原始 v47 一致）
BUY_SKIP_WEAK_IND = os.getenv("BUY_SKIP_WEAK_IND", "0") == "1"


def w_bottom_score(win_close, win_low, cur_px):
    """蔡森式形态评分（几何识别）。返回 0-40 分。

    W 底：120日窗口内两个低点，价格相近(<6%)、第二个不破前低，
          颈线=两低之间最高点；当前价突破颈线 → 高分。
    """
    try:
        c = np.asarray(win_close, dtype=float)
        lo = np.asarray(win_low, dtype=float)
        if len(c) < 60 or not np.isfinite(cur_px):
            return 0.0
        seg = 60
        p1 = int(np.argmin(lo[:seg]))
        p2_off = int(np.argmin(lo[seg:]))
        p2 = seg + p2_off
        l1, l2 = lo[p1], lo[p2]
        if not (np.isfinite(l1) and np.isfinite(l2)) or l1 <= 0 or l2 <= 0:
            return 0.0
        near = abs(l2 - l1) / l1 <= 0.06
        hold = l2 >= l1 * 0.97
        if not (near and hold):
            return 0.0
        if p2 > p1 + 3:
            neck = float(np.nanmax(c[p1:p2 + 1]))
        else:
            return 0.0
        if not np.isfinite(neck) or neck <= 0:
            return 0.0
        depth = (neck - min(l1, l2)) / max(neck, 1e-9)
        if depth < 0.08:
            return 0.0
        if cur_px <= neck * 1.01:
            return 0.0
        brk = min(0.10, (cur_px / neck - 1))
        return 20.0 + brk / 0.10 * 20.0
    except Exception:
        return 0.0


def add_features(df):
    df = df.sort_values(["code", "date"]).reset_index(drop=True)
    g = df.groupby("code", group_keys=False)

    df["ma20"] = g["close"].apply(lambda s: s.rolling(20, min_periods=20).mean())
    df["ma60"] = g["close"].apply(lambda s: s.rolling(60, min_periods=60).mean())
    df["vma5"] = g["volume"].apply(lambda s: s.rolling(5).mean())
    df["vma20"] = g["volume"].apply(lambda s: s.rolling(20).mean())
    df["vol_ratio"] = (df["vma5"] / df["vma20"]).fillna(0)

    df["hi750"] = g["close"].apply(lambda s: s.rolling(750, min_periods=250).max())
    df["lo750"] = g["close"].apply(lambda s: s.rolling(750, min_periods=250).min())
    df["pct_pos"] = (df["close"] - df["lo750"]) / (df["hi750"] - df["lo750"] + 1e-9)

    ma20_prev = g["ma20"].apply(lambda s: s.shift(5))
    df["ma20_up"] = df["ma20"] > ma20_prev

    # 周线（按 W-FRI 聚合，延后一周生效，严格避免未来函数）
    df["week"] = df["date"].dt.to_period("W-FRI")
    wk = (
        df.groupby(["code", "week"])
        .agg(w_close=("close", "last"), w_high=("high", "max"))
        .reset_index()
        .sort_values(["code", "week"])
    )
    gw = wk.groupby("code", group_keys=False)
    wk["w_high26"] = gw["w_high"].apply(lambda s: s.rolling(26, min_periods=20).max().shift(1))
    wk["w_high52"] = gw["w_high"].apply(lambda s: s.rolling(52, min_periods=30).max().shift(1))
    wk["w_ma10"] = gw["w_close"].apply(lambda s: s.rolling(10, min_periods=8).mean())
    wk["w_weak"] = wk["w_close"] < wk["w_ma10"]

    wk2 = wk.copy()
    wk2["week"] = wk2["week"] + 1
    df = df.merge(
        wk2[["code", "week", "w_weak", "w_close", "w_high26", "w_high52", "w_ma10"]],
        on=["code", "week"],
        how="left",
    )

    # ===== v47 五因子打分制（满分 100）=====
    w_close = df["w_close"]
    w_hi26 = df["w_high26"]
    w_hi52 = df["w_high52"]

    sc = pd.Series(0.0, index=df.index)
    with np.errstate(invalid="ignore", divide="ignore"):
        # ① 周K突破（35分）：刚突破前26周高点(<=10%)得35分；已突破(>10%)或接近(>=95%)得20分
        rat = w_close / w_hi26
        sc += np.where(
            (rat > 1.0) & (rat <= 1.10),
            35,
            np.where(rat >= 0.95, 20, 0),
        )
        # ② 距前52周高点空间（20分）
        space = (w_hi52 - w_close) / w_close
        sc += np.where(space >= 0.15, 20, np.where(space >= 0.10, 12, np.where(space >= 0.05, 6, 0)))
        # ③ 历史位置分位（15分）
        pp = df["pct_pos"]
        sc += np.where(pp <= 0.30, 15, np.where(pp <= 0.50, 10, np.where(pp <= 0.70, 5, 0)))
        # ④ 日K趋势（20分）
        d_full = (df["ma20"] > df["ma60"]) & (df["close"] > df["ma20"]) & df["ma20_up"].fillna(False)
        d_part = (df["ma20"] > df["ma60"]) & df["ma20_up"].fillna(False)
        sc += np.where(d_full.fillna(False), 20, np.where(d_part.fillna(False), 10, 0))
        # ⑤ 量能放大（10分）
        vr = df["vol_ratio"]
        sc += np.where(vr >= 1.5, 10, np.where(vr >= 1.3, 7, np.where(vr >= 1.1, 3, 0)))

    df["score"] = sc.clip(0, 100).fillna(0)

    # ===== 月线（纳指20月线止损用，使用 Period('M')+1 避免跨年 12->13 bug）=====
    df["pm"] = df["date"].dt.to_period("M")
    mc = (
        df.groupby(["code", "pm"])
        .agg(m_close=("close", "last"))
        .reset_index()
        .sort_values(["code", "pm"])
    )
    gm = mc.groupby("code", group_keys=False)
    mc["ma20m"] = gm["m_close"].apply(lambda s: s.rolling(20, min_periods=12).mean())
    mc["pm"] = mc["pm"] + 1
    df = df.merge(mc[["code", "pm", "ma20m"]], on=["code", "pm"], how="left")
    return df


def build_industry_weak():
    """申万31个一级行业周K走弱：返回 ({行业代码: {W-FRI Period: bool}}, ind_df)。"""
    p = os.path.join(BT, "industry.json")
    if not os.path.exists(p):
        return {}, pd.DataFrame()
    raw = json.load(open(p, encoding="utf-8"))
    out = {}
    series_map = {}
    for ic, v in raw.items():
        rows = v.get("rows") or []
        if len(rows) < 50:
            continue
        s = pd.Series([float(r[4]) for r in rows], index=pd.to_datetime([r[0] for r in rows])).sort_index()
        series_map[ic] = s
        per = s.index.to_period("W-FRI")
        wk = s.groupby(per).last()
        ma10 = wk.rolling(10, min_periods=8).mean()
        weak = wk < ma10
        # 延后一周生效：上周五收盘算出的走弱信号，在本周（周一~周五）生效
        out[ic] = {wp + 1: bool(val) for wp, val in weak.dropna().items()}
    ind_df = pd.DataFrame(series_map).sort_index() if series_map else pd.DataFrame()
    return out, ind_df


def run():
    t0 = time.time()
    print("计算个股指标…", flush=True)
    st = pd.read_parquet(os.path.join(BT, "stocks.parquet"))
    n_raw = st["code"].nunique()
    st["date"] = pd.to_datetime(st["date"])
    st = st[st["code"].str[:1].isin(["0", "3", "6"]) & (st["close"] > 0)].copy()
    n_clean = st["code"].nunique()
    print(f"数据清洗：{n_raw} → {n_clean} 只（剔除北交所/异常价）", flush=True)

    idx_cons = {}
    _cp = os.path.join(BT, "index_cons.json")
    if os.path.exists(_cp):
        idx_cons = json.load(open(_cp, encoding="utf-8"))
        st = st[st["code"].isin(idx_cons.keys())].copy()
        print(f"股票池收窄：{n_clean} → {st['code'].nunique()} 只（四大指数成分股）", flush=True)
    print(f"个股 {st['code'].nunique()} 只 / {len(st)} 行 / {time.time()-t0:.0f}s", flush=True)

    print("计算 ETF 指标…", flush=True)
    et = pd.read_parquet(os.path.join(BT, "etfs.parquet"))
    et["date"] = pd.to_datetime(et["date"])
    et = et[et["close"] > 0].copy()
    print(f"并入 ETF {et['code'].nunique()} 个，合计 {len(st) + len(et)} 行", flush=True)

    df = pd.concat([st, et], ignore_index=True)
    df = add_features(df)

    print("计算行业指标…", flush=True)
    ind_weak, ind_df = build_industry_weak()
    ind_map = {}
    _ip = os.path.join(BT, "industry_map.json")
    if os.path.exists(_ip):
        ind_map = json.load(open(_ip, encoding="utf-8"))
    print(f"行业 {len(ind_weak)} 个 / {time.time()-t0:.0f}s", flush=True)

    # 全局弱市信号（DEFENSIVE_HOLD）：申万行业等权均值跌破 10 日均线（缺失交易日沿用前值）
    mkt_weak_ser = pd.Series(dtype=bool)
    if not ind_df.empty:
        _ind_mean = ind_df.mean(axis=1)
        mkt_weak_ser = _ind_mean < _ind_mean.rolling(10).mean()

    # 指数数据与择时
    idx_bars = json.load(open(os.path.join(BT, "index_bars.json"), encoding="utf-8")) if os.path.exists(os.path.join(BT, "index_bars.json")) else {}
    idx_weak = {}
    for _icode in ["000300", "000905", "000852"]:
        if _icode not in idx_bars:
            continue
        _rows = idx_bars[_icode]["rows"]
        _s = pd.Series([float(r[1]) for r in _rows], index=pd.to_datetime([r[0] for r in _rows])).sort_index()
        _per = _s.index.to_period("W-FRI")
        _wk = _s.groupby(_per).last()
        _ma5 = _wk.rolling(5, min_periods=2).mean()
        _w = _wk < _ma5
        idx_weak[_icode] = {wp + 1: bool(v) for wp, v in _w.dropna().items()}
    print(f"指数择时：{list(idx_weak.keys())}（周K<5周均线→该组≤15%仓位）", flush=True)

    idx500, idx500_pk = {}, {}
    if "000905" in idx_bars:
        rows5 = idx_bars["000905"]["rows"]
        s5 = pd.Series([float(r[1]) for r in rows5], index=[str(r[0])[:10] for r in rows5])
        idx500 = {k: float(v) for k, v in s5.items()}
        pk5 = s5.rolling(ZZ_WIN, min_periods=max(10, ZZ_WIN // 2)).max()
        idx500_pk = {k: float(v) for k, v in pk5.dropna().items()}

    idx_cyb = {}
    _bp = os.path.join(BT, "bench_extra.json")
    if os.path.exists(_bp):
        _be = json.load(open(_bp, encoding="utf-8"))
        if "创业板指" in _be:
            rows_c = _be["创业板指"]["rows"]
            idx_cyb = {str(r[0])[:10]: float(r[1]) for r in rows_c}
    print(f"指数映射：中证500 {len(idx500)} 天 / 创业板 {len(idx_cyb)} 天", flush=True)

    # 构建完整历史矩阵（2011~2026，保证 120 日形态窗口和 750 日分位无缝预热）
    dates = np.array(sorted(df["date"].unique()))
    codes = np.array(sorted(df["code"].unique()))
    cpos = {c: i for i, c in enumerate(codes)}
    nd, nc = len(dates), len(codes)
    dstr = [pd.Timestamp(d).strftime("%Y-%m-%d") for d in dates]
    weeks = [pd.Timestamp(d).to_period("W-FRI") for d in dates]

    mkt_weak_map = {}
    if not mkt_weak_ser.empty:
        _mw = mkt_weak_ser.reindex(pd.to_datetime(dates)).ffill()
        mkt_weak_map = {d.strftime("%Y-%m-%d"): bool(v) for d, v in _mw.dropna().items()}

    def build_mat(col):
        return df.pivot(index="date", columns="code", values=col).reindex(index=dates, columns=codes).values

    open_arr = build_mat("open")
    close_arr = build_mat("close")
    low_arr = build_mat("low")
    score_arr = build_mat("score")
    ma20m_arr = build_mat("ma20m")
    print(f"矩阵就绪 {nd}×{nc}", flush=True)

    # 释放长表内存
    del df, st
    print("已释放中间指标列内存", flush=True)

    start_ri = int(np.searchsorted(dates, START))
    print(f"回测 {dstr[start_ri]} ~ {dstr[-1]}，{nd - start_ri} 交易日", flush=True)

    def cl_of(ri, c):
        ci = cpos.get(c)
        if ci is None:
            return None
        for k in range(ri, max(-1, ri - 10), -1):
            v = close_arr[k, ci]
            if v == v and v > 0:
                return float(v)
        return None

    def px_of(ri, c):
        ci = cpos.get(c)
        if ci is None:
            return None
        v = open_arr[ri, ci]
        if v == v and v > 0:
            return float(v)
        return cl_of(ri, c)

    cash = 1.0
    positions = {}
    trades = []
    nav_list = []
    daily_hold = []

    _ndx_pk = 0.0
    _gold_low = 0.0
    _cyb_pk = 0.0
    _cyb_triggered = False
    _div_high_active = False
    _lvl = 0

    pending = {"sell": [], "buy": [], "add": [], "fbuy": []}

    # 预热 _ndx_pk（如果在 2013 之前有纳指高点？检查：2013-01-04 纳指刚创2011以来新高附近，从 start_ri 起追踪）
    for ri in range(start_ri, nd):
        ds = dstr[ri]
        cur_wk = weeks[ri]
        is_first_bt_day = (ri == start_ri)

        # ===== A. 开盘执行（执行昨日收盘决策）=====
        if not is_first_bt_day:
            nav_open = cash + sum(p["shares"] * (px_of(ri, c) or p["entry"]) for c, p in positions.items())

            # 1) 卖出 / 减仓（必须当日开盘有真实成交价，停牌日延迟到复牌再卖）
            for code, ratio, why in pending["sell"]:
                if code not in positions:
                    continue
                ci = cpos.get(code)
                if ci is None:
                    continue
                px = open_arr[ri, ci]
                if not (px == px and px > 0):
                    continue
                p = positions[code]
                sh = p["shares"] * min(1.0, ratio)
                if sh <= 0:
                    continue
                cash += sh * px * (1 - FEE_SELL)
                p["shares"] -= sh
                trades.append({
                    "date": ds, "code": code,
                    "act": "SELL" if ratio >= 0.999 else "REDUCE",
                    "why": why, "px": round(float(px), 2), "w": round(float(ratio), 3),
                })
                if p["shares"] <= 1e-6:
                    del positions[code]

            # 2) 强制买入（黄金 / 红利 / 纳指恢复）
            for code, wgt, why in pending["fbuy"]:
                ci = cpos.get(code)
                if ci is None:
                    continue
                px = open_arr[ri, ci]
                if not (px == px and px > 0):
                    continue
                amt = min(nav_open * wgt, cash)
                if amt <= 1e-9:
                    continue
                sh = amt / px
                cash -= sh * px * (1 + FEE_BUY)
                if code in positions:
                    positions[code]["shares"] += sh
                else:
                    positions[code] = {
                        "shares": sh, "entry": float(px), "high": float(px),
                        "entry_di": ri, "lb_level": 0, "cut_level": 0,
                    }
                trades.append({
                    "date": ds, "code": code, "act": "BUY",
                    "why": why, "px": round(float(px), 2), "w": round(float(wgt), 3),
                })

            # 3) 周选建仓
            for code, why, w in pending["buy"]:
                ci = cpos.get(code)
                if ci is None or code in positions:
                    continue
                px = open_arr[ri, ci]
                if not (px == px and px > 0):
                    continue
                amt = min(nav_open * w, cash)
                if amt <= 0:
                    if LEGACY_NDX0_BREAK:
                        break
                    continue
                sh = amt / px
                cash -= sh * px * (1 + FEE_BUY)
                positions[code] = {
                    "shares": sh, "entry": float(px), "high": float(px),
                    "entry_di": ri, "lb_level": 0, "cut_level": 0,
                }
                trades.append({
                    "date": ds, "code": code, "act": "BUY",
                    "why": why, "px": round(float(px), 2), "w": round(float(w), 3),
                })

            # 4) 加仓（纳指回落加仓）
            for code, add_w, why in pending["add"]:
                if code not in positions:
                    continue
                ci = cpos.get(code)
                if ci is None:
                    continue
                px = open_arr[ri, ci]
                if not (px == px and px > 0):
                    continue
                amt = min(nav_open * add_w, cash)
                if amt <= 1e-9:
                    continue
                sh = amt / px
                cash -= sh * px * (1 + FEE_BUY)
                positions[code]["shares"] += sh
                trades.append({
                    "date": ds, "code": code, "act": "ADD",
                    "why": why, "px": round(float(px), 2), "w": round(float(add_w), 3),
                })

            pending = {"sell": [], "buy": [], "add": [], "fbuy": []}

        # ===== B. 收盘决策（次日开盘执行）=====
        # B1) 大盘极端避险（中证500 较近30日高点回落 >= ZZ_DROP → 除纳指全清）
        _z5 = idx500.get(ds)
        _p30 = idx500_pk.get(ds)
        _cyb = idx_cyb.get(ds)
        if _cyb:
            _cyb_pk = max(_cyb_pk, _cyb)

        if _z5 and _p30 and _z5 <= _p30 * (1 - ZZ_DROP):
            _lvl = 2
            for _c in list(positions.keys()):
                if _c == "513100":
                    continue
                pending["sell"].append((_c, 1.0, "中证500跌25%清仓"))
        else:
            # 创业板自高点回落 20% → 红利一次性升至 50%（次日恢复 10%，还原 v47 行为）
            if (not _cyb_triggered) and _cyb and _cyb_pk > 0 and _cyb <= _cyb_pk * (1 - CYB_DROP):
                _lvl = 1
                _cyb_triggered = True
                _div_high_active = True
            else:
                _lvl = 0
                _div_high_active = False

        # B2) 红利底仓（510880）调仓
        if _lvl < 2 and DIV in cpos:
            _dci = cpos[DIV]
            _dpx_today = close_arr[ri, _dci]
            if _dpx_today == _dpx_today and _dpx_today > 0:
                _dtgt = DIV_HIGH if _div_high_active else DIV_LOW
                _dtot = cash + sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items())
                _dcur = positions[DIV]["shares"] * float(_dpx_today) / max(_dtot, 1e-9) if DIV in positions else 0.0
                if _dcur < _dtgt - 0.05:
                    pending["fbuy"].append((DIV, round(_dtgt - _dcur, 4), f"红利调至{int(_dtgt * 100)}%"))
                elif _dcur > _dtgt + 0.05 and DIV in positions:
                    _rt = max(0.05, min(1.0, 1.0 - _dtgt / max(_dcur, 1e-9)))
                    pending["sell"].append((DIV, round(_rt, 4), f"红利调至{int(_dtgt * 100)}%"))

        # B3) 纳指历史高点与黄金联动（518880）
        _ndx_px = cl_of(ri, "513100")
        if _ndx_px:
            _ndx_pk = max(_ndx_pk, _ndx_px)
            if _lvl < 2 and GOLD in cpos:
                _gpx_today = close_arr[ri, cpos[GOLD]]
                if _gpx_today == _gpx_today and _gpx_today > 0:
                    if GOLD not in positions and _ndx_px <= _ndx_pk * (1 - GOLD_DROP):
                        pending["fbuy"].append((GOLD, GOLD_INIT, f"纳指自高点回落{int(GOLD_DROP * 100)}%买金"))
                        _gold_low = _ndx_px
                    elif GOLD in positions:
                        _gold_low = min(_gold_low or _ndx_px, _ndx_px)
                        if _ndx_px >= _gold_low * (1 + GOLD_REBOUND):
                            pending["sell"].append((GOLD, 1.0, f"纳指自低点反弹{int(GOLD_REBOUND * 100)}%卖金"))

        # B4) 个股卖出（固定止损回落 25% + 行业周K走弱）
        sold_today = set(c for c, r, _ in pending["sell"] if r >= 0.999)
        if _lvl < 2:
            for code, p in positions.items():
                if code in NO_STOP or code in LB_ALL or code in sold_today:
                    continue
                _pc = cl_of(ri, code)
                if _pc and p.get("entry", 0) > 0:
                    if _pc / p["entry"] - 1 <= -STAIR1:
                        pending["sell"].append((code, 1.0, f"回落{int(STAIR1 * 100)}%清仓"))
                        sold_today.add(code)
                        continue
                _ic = ind_map.get(code)
                if _ic and ind_weak.get(_ic, {}).get(cur_wk, False):
                    pending["sell"].append((code, 1.0, "行业周K走弱"))
                    sold_today.add(code)
                    continue

        # B5) 指数组降仓：沪深300 / 中证500 / 中证1000 周K跌破5周线 → 该组压至 15% 以内
        if _lvl < 2 and idx_cons:
            _grp = {}
            for code in positions:
                if code in NO_STOP or code in LB_ALL or code in sold_today:
                    continue
                gi = idx_cons.get(code)
                if gi in idx_weak:
                    _grp.setdefault(gi, []).append(code)
            if _grp:
                _navc0 = cash + sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items())
                for gi, members in _grp.items():
                    if not idx_weak[gi].get(cur_wk, False):
                        continue
                    _gmv = sum(positions[c]["shares"] * (cl_of(ri, c) or 0.0) for c in members)
                    if _gmv <= GROUP_EXPOSURE * _navc0 + 1e-9:
                        continue
                    _need = _gmv - GROUP_EXPOSURE * _navc0
                    _ranked = sorted(members, key=lambda c: float(score_arr[ri, cpos[c]]) if c in cpos else 0.0)
                    for c in _ranked:
                        if _need <= 1e-9:
                            break
                        _v = positions[c]["shares"] * (cl_of(ri, c) or 0.0)
                        if _v <= 0:
                            continue
                        _rt = max(0.10, round(min(1.0, _need / _v), 2))
                        pending["sell"].append((c, _rt, "该指数组破5周线降仓"))
                        _need -= _v * _rt

        # B6) 纳指 20 月线止损与恢复 + 回落加仓
        for code in LB_ALL:
            if code not in positions:
                continue
            p = positions[code]
            ci = cpos.get(code)
            pc = close_arr[ri, ci] if ci is not None else np.nan
            m20 = ma20m_arr[ri, ci] if ci is not None else np.nan
            if (pc == pc and pc > 0) and (m20 == m20 and m20 > 0):
                if LB_STOP > 0 and pc < m20 * 0.99 and not p.get("lb_stopped"):
                    pending["sell"].append((code, LB_STOP, "纳指跌破20月线减仓"))
                    p["lb_stopped"] = True
                    p["pre_cut_shares"] = p["shares"]
                elif p.get("lb_stopped") and pc > m20:
                    if LB_RESTORE_MODE == "fixed":
                        pending["fbuy"].append((code, 0.50, "纳指站回20月线恢复"))
                    else:
                        _pre = p.get("pre_cut_shares", 0.0)
                        _need_sh = _pre - p["shares"]
                        if _need_sh > 1e-9:
                            _nav_t = cash + sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items())
                            _wgt = _need_sh * float(pc) / max(_nav_t, 1e-9)
                            pending["fbuy"].append((code, _wgt, "纳指站回20月线恢复"))
                    p["lb_stopped"] = False
                    p["pre_cut_shares"] = 0.0
            # 纳指回落加仓
            if _ndx_px and _ndx_pk > 0:
                if _ndx_px >= _ndx_pk * 0.98:
                    p["lb_level"] = 0
                lvl = int(abs(_ndx_px / _ndx_pk - 1) / LB_DIP)
                prev = p.get("lb_level", 0)
                if lvl > prev and lvl <= 3 and LB_ADD > 0:
                    pending["add"].append((code, (lvl - prev) * LB_ADD, f"纳指回落{int(lvl * LB_DIP * 100)}%加仓"))
                    p["lb_level"] = lvl

        # B7) 每周最后一个交易日收盘：行业+个股共振(周选)
        is_week_end = (ri == nd - 1) or (weeks[ri] != weeks[ri + 1])
        if is_week_end and _lvl < 2 and ri > start_ri:
            nav_close = cash + sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items())
            gross = sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items()) / max(nav_close, 1e-9)

            # 全局弱市持仓上限：申万行业均值 < 10日均线 → 持仓上限压至 DEFENSIVE_HOLD (8)
            _is_defensive = mkt_weak_map.get(ds, False)
            max_hold_now = DEFENSIVE_HOLD if _is_defensive else MAX_HOLD
            slots = max(0, max_hold_now - len(positions))

            # 统计各宽基指数组当前仓位（用于弱势组 <= 15% 买入约束，采用本周五新收盘生成的下周信号 next_wk）
            next_wk = cur_wk + 1
            grp_w_now = {}
            if idx_cons:
                for cc, pp in positions.items():
                    if cc in NO_STOP or cc in LB_ALL:
                        continue
                    gi = idx_cons.get(cc)
                    if gi in idx_weak:
                        grp_w_now[gi] = grp_w_now.get(gi, 0.0) + pp["shares"] * (cl_of(ri, cc) or pp["entry"]) / max(nav_close, 1e-9)

            # 纳指初始/清仓后周选入场（站上20月线时）
            if "513100" in cpos and "513100" not in positions and slots > 0:
                _w_ndx = LB_INIT.get("513100", 0.0)
                if _w_ndx > 0 or LEGACY_NDX0_BREAK:
                    _nci = cpos["513100"]
                    _npc = close_arr[ri, _nci]
                    _nm20 = ma20m_arr[ri, _nci]
                    if (_npc == _npc and _npc > 0) and (not (_nm20 == _nm20) or _npc > _nm20):
                        if gross + _w_ndx <= MAX_EXPOSURE + 1e-9 or _w_ndx <= 0:
                            pending["buy"].append(("513100", "行业+个股共振(周选)", _w_ndx))
                            gross += _w_ndx
                            slots -= 1

            if slots > 0 and gross + POS_INIT <= MAX_EXPOSURE + 1e-9:
                row = score_arr[ri]
                idx_ok = np.where(row >= MIN_SCORE)[0]
                cands = []
                for j in idx_ok:
                    c_ = codes[j]
                    if c_ in (GOLD, DIV) or c_ in positions:
                        continue
                    if c_ == "513100" and not LEGACY_NDX0_BREAK:
                        continue
                    if BUY_SKIP_WEAK_IND:
                        _ic = ind_map.get(c_)
                        if _ic and ind_weak.get(_ic, {}).get(cur_wk, False):
                            continue
                    cands.append((c_, float(row[j]), int(j)))

                if cands:
                    aug = []
                    for c_, s_, ci_ in cands:
                        ws_ = w_bottom_score(close_arr[max(0, ri - 120):ri, ci_], low_arr[max(0, ri - 120):ri, ci_], close_arr[ri, ci_])
                        aug.append((c_, s_ + ws_))
                    aug.sort(key=lambda x: -x[1])
                    picked = 0
                    for c_, _s in aug:
                        if picked >= slots or gross + POS_INIT > MAX_EXPOSURE + 1e-9:
                            break
                        gi = idx_cons.get(c_) if idx_cons else None
                        if gi in idx_weak and idx_weak[gi].get(next_wk, False):
                            if grp_w_now.get(gi, 0.0) + POS_INIT > GROUP_EXPOSURE + 1e-9:
                                continue
                        w_use = LB_INIT["513100"] if c_ == "513100" else POS_INIT
                        pending["buy"].append((c_, "行业+个股共振(周选)", w_use))
                        gross += w_use
                        if gi in idx_weak:
                            grp_w_now[gi] = grp_w_now.get(gi, 0.0) + w_use
                        picked += 1

        # ===== C. 记录净值与持仓（自 2013-01-07 起记录，与原始 v47 一致）=====
        if not is_first_bt_day:
            navc = cash + sum(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) for cc, pp in positions.items())
            wd_all = {}
            for cc, pp in positions.items():
                wd_all[cc] = round(pp["shares"] * (cl_of(ri, cc) or pp["entry"]) / max(navc, 1e-9), 4)
            etf_track = ["518880", "513100", "510880", "510300", "513500", "513030", "159920"]
            wd_etf = {k: wd_all.get(k, 0.0) for k in etf_track}
            nav_list.append({
                "date": ds, "nav": round(float(navc), 4),
                "pos": len(positions), "exp": round(float(sum(wd_all.values())), 4),
                "w": wd_etf,
            })
            if positions:
                daily_hold.append([[c, ds, wd_all.get(c, 0.0)] for c in positions])

    # ===== 汇总统计 =====
    total = nav_list[-1]["nav"] / nav_list[0]["nav"] - 1
    yrs = (pd.Timestamp(nav_list[-1]["date"]) - pd.Timestamp(nav_list[0]["date"])).days / 365.25
    annual = (1 + total) ** (1 / yrs) - 1
    peak = nav_list[0]["nav"]
    mdd = 0.0
    for x in nav_list:
        peak = max(peak, x["nav"])
        mdd = min(mdd, x["nav"] / peak - 1)
    rets = pd.Series([x["nav"] for x in nav_list]).pct_change().dropna()
    vol = float(rets.std() * np.sqrt(252)) if len(rets) > 2 else 0.0
    sharpe = float((annual - 0.02) / (vol + 1e-12)) if vol > 0 else 0.0
    summary = {
        "start": nav_list[0]["date"],
        "end": nav_list[-1]["date"],
        "total_return": round(float(total), 4),
        "annual": round(float(annual), 4),
        "mdd": round(float(mdd), 4),
        "sharpe": round(sharpe, 2),
        "vol": round(vol, 4),
        "win_days": round(float((rets > 0).mean()), 4) if len(rets) else 0.0,
        "trades": len(trades),
        "final_nav": round(float(nav_list[-1]["nav"]), 3),
    }

    # 基准与多基准
    bench = []
    bench_multi = []
    try:
        s0 = nav_list[0]["date"]
        src = {}
        if "000300" in idx_bars:
            rows300 = [r for r in idx_bars["000300"]["rows"] if str(r[0])[:10] >= s0]
            if len(rows300) >= 2:
                b0 = float(rows300[0][1])
                bench = [{"date": str(r[0])[:10], "nav": round(float(r[1]) / b0, 4)} for r in rows300]
                src["沪深300"] = [[r[0], r[1]] for r in idx_bars["000300"]["rows"]]
                print(f"基准沪深300 {len(rows300)} 点，区间收益 {(float(rows300[-1][1])/b0 - 1)*100:+.1f}%", flush=True)
        if os.path.exists(_bp):
            for nm, v in json.load(open(_bp, encoding="utf-8")).items():
                src[nm] = v["rows"]
        for nm, rows in src.items():
            mine = [r for r in rows if str(r[0])[:10] >= s0]
            if len(mine) < 2:
                continue
            b0 = float(mine[0][1])
            bench_multi.append({
                "name": nm,
                "rows": [{"date": str(r[0])[:10], "nav": round(float(r[1]) / b0, 4)} for r in mine],
            })
        print(f"多基准 {len(bench_multi)} 条: {[x['name'] for x in bench_multi]}", flush=True)
    except Exception as e:
        print("多基准失败", e, flush=True)

    # 净值变体
    variants = [{"name": "策略(含纳指)", "rows": [{"date": x["date"], "nav": x["nav"]} for x in nav_list]}]
    try:
        pn = os.path.join(BT, "backtest_result_v47_nondx.json")
        if not os.path.exists(pn):
            pn = os.path.join(BT, "backtest_result_nondx.json")
        if os.path.exists(pn):
            dn = json.load(open(pn, encoding="utf-8"))
            variants.append({"name": "策略(无纳指)", "rows": [{"date": x["date"], "nav": x["nav"]} for x in dn.get("nav", [])]})
    except Exception:
        pass
    try:
        e_s = et[(et["code"] == "513100") & (et["date"] >= START)].sort_values("date")
        if len(e_s) > 2:
            b0 = float(e_s["close"].iloc[0])
            variants.append({
                "name": "全仓纳指",
                "rows": [{"date": str(r["date"])[:10], "nav": round(float(r["close"]) / b0, 4)} for _, r in e_s.iterrows()],
            })
    except Exception:
        pass
    print(f"净值变体 {len(variants)} 条: {[x['name'] for x in variants]}", flush=True)

    by_stock = {}
    for t in trades:
        by_stock.setdefault(t["code"], []).append(t)
    print(f"交易明细 {len(trades)} 笔 / {len(by_stock)} 只股票", flush=True)

    out_suffix = os.getenv("OUT_SUFFIX", "_v47")
    out_path = os.path.join(BT, f"backtest_result{out_suffix}.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "summary": summary,
                "nav": nav_list,
                "bench": bench,
                "trades": trades,
                "by_stock": by_stock,
                "traded_codes": sorted(by_stock.keys()),
                "daily_hold": daily_hold,
                "bench_multi": bench_multi,
                "nav_variants": variants,
            },
            f,
            ensure_ascii=False,
            default=float,
        )
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    print(f"完成，输出 {out_path}，用时 {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    run()
