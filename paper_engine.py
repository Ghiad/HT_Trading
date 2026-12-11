# -*- coding: utf-8 -*-
"""HT 交易系统 · v47 策略实盘模拟盘引擎（零未来函数、真实A股手数/费用/停牌/涨停撮合）。

核心特性：
  1) 双账户并行验证：
       - v47_ndx   : v47 含纳指(25%) 完整组合（默认 100 万元）
       - v47_nondx : v47 纯A股/ETF(无纳指) 对照组合（默认 100 万元）
  2) 严格 T 日收盘算信号 → T+1 开盘真实价撮合，绝无未来函数：
       - T 日收盘更新持仓市值、净值与风控指标，并生成下一交易日待执行计划单（pending_orders）
       - T+1 日行情就绪后，按 T+1 真实开盘价执行挂单（A股/ETF 均按 100 股整数倍撮合；
         买单遇停牌或一字涨停记为未成交 MISSED；卖单遇停牌顺延至下一交易日 DEFERRED）
       - 真实费用：买入佣金 0.03%；A股卖出 0.13%（含印花税 0.10%），ETF 卖出 0.03%（免印花税）
       - 纳指ETF(513100) 使用真实上交所前复权价（paper_data/etf_513100_real.json），贴近实盘交易
  3) 幂等推进与一键重置：
       - `python paper_engine.py step`  : 仅处理 `date > last_date` 的新交易日（重复运行无副作用）
       - `python paper_engine.py reset [--account all|v47_ndx|v47_nondx] [--capital 1000000] [--start-date YYYY-MM-DD]`
       - `python paper_engine.py status`: 输出最新账户摘要

持久化状态文件：/opt/app/paper_data/paper_state.json（原子写盘 + 文件锁）
"""
import os
import sys
import json
import time
import fcntl
import shutil
import argparse
import warnings
import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")
from config import ROOT

BT = os.path.join(ROOT, "backtest_data")
PAPER_DIR = os.path.join(ROOT, "paper_data")
STATE_PATH = os.path.join(PAPER_DIR, "paper_state.json")
BACKUP_DIR = os.path.join(PAPER_DIR, "backups")
LOCK_PATH = "/tmp/ht_paper_engine.lock"

# ===== 严格对齐已发布的 backtest_engine_v47.py 参数 =====
POS_INIT = 0.05
MAX_HOLD = 30
DEFENSIVE_HOLD = 8
GROUP_EXPOSURE = 0.15
MAX_EXPOSURE = 0.80
MIN_SCORE = 50.0
STAIR1 = 0.25

FEE_BUY = 0.0003
FEE_SELL_STOCK = 0.0013
FEE_SELL_ETF = 0.0003

GOLD = "518880"
GOLD_INIT = 0.15
GOLD_DROP = 0.20
GOLD_REBOUND = 0.15

DIV = "510880"
DIV_HIGH = 0.50
DIV_LOW = 0.10
CYB_DROP = 0.20

ZZ_WIN = 30
ZZ_DROP = 0.18

LB_ALL = {"513100"}
NO_STOP = {"518880", "510880"}
LB_STOP = 0.50
LB_DIP = 0.25
LB_ADD = 0.05

DEFAULT_ACCOUNTS = {
    "v47_ndx": {
        "id": "v47_ndx",
        "name": "v47 含纳指 (25%)",
        "desc": "完整多资产策略：A股周选 + 纳指25%月线体系 + 黄金避险 + 红利10%底仓",
        "ndx_w": 0.25,
    },
    "v47_nondx": {
        "id": "v47_nondx",
        "name": "v47 纯A股/ETF (无纳指)",
        "desc": "纯本土验证组：仅 A股周选 + 红利10%底仓 + 黄金避险（不含纳指仓位）",
        "ndx_w": 0.0,
    },
}

SW_NAMES = {
    "801010": "农林牧渔", "801030": "基础化工", "801040": "钢铁", "801050": "有色金属",
    "801080": "电子", "801110": "家用电器", "801120": "食品饮料", "801130": "纺织服饰",
    "801140": "轻工制造", "801150": "医药生物", "801160": "公用事业", "801170": "交通运输",
    "801180": "房地产", "801200": "商贸零售", "801210": "社会服务", "801230": "综合",
    "801710": "建筑材料", "801720": "建筑装饰", "801730": "电力设备", "801740": "国防军工",
    "801750": "计算机", "801760": "传媒", "801770": "通信", "801780": "银行",
    "801790": "非银金融", "801880": "汽车", "801890": "机械设备", "801950": "煤炭",
    "801960": "石油石化", "801970": "环保", "801980": "美容护理",
}

IDX_NAMES = {
    "000300": "沪深300",
    "000905": "中证500",
    "000852": "中证1000",
    "932000": "中证2000",
}


def atomic_write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, default=float)
    os.replace(tmp, path)


def w_bottom_score(win_close, win_low, cur_px):
    """与 backtest_engine_v47.py 完全一致的 W 底形态评分（0~40）。"""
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
        if not (abs(l2 - l1) / l1 <= 0.06 and l2 >= l1 * 0.97):
            return 0.0
        if p2 <= p1 + 3:
            return 0.0
        neck = float(np.nanmax(c[p1:p2 + 1]))
        if not np.isfinite(neck) or neck <= 0:
            return 0.0
        if (neck - min(l1, l2)) / max(neck, 1e-9) < 0.08:
            return 0.0
        if cur_px <= neck * 1.01:
            return 0.0
        brk = min(0.10, (cur_px / neck - 1.0))
        return round(20.0 + brk / 0.10 * 20.0, 2)
    except Exception:
        return 0.0


def add_features(df):
    """与 backtest_engine_v47.py 完全一致的特征与五因子打分（严格无未来函数）。"""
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
    wk2 = wk.copy()
    wk2["week"] = wk2["week"] + 1
    df = df.merge(wk2[["code", "week", "w_close", "w_high26", "w_high52"]], on=["code", "week"], how="left")

    w_close = df["w_close"]
    w_hi26 = df["w_high26"]
    w_hi52 = df["w_high52"]
    sc = pd.Series(0.0, index=df.index)
    with np.errstate(invalid="ignore", divide="ignore"):
        rat = w_close / w_hi26
        sc += np.where((rat > 1.0) & (rat <= 1.10), 35, np.where(rat >= 0.95, 20, 0))
        space = (w_hi52 - w_close) / w_close
        sc += np.where(space >= 0.15, 20, np.where(space >= 0.10, 12, np.where(space >= 0.05, 6, 0)))
        pp = df["pct_pos"]
        sc += np.where(pp <= 0.30, 15, np.where(pp <= 0.50, 10, np.where(pp <= 0.70, 5, 0)))
        d_full = (df["ma20"] > df["ma60"]) & (df["close"] > df["ma20"]) & df["ma20_up"].fillna(False)
        d_part = (df["ma20"] > df["ma60"]) & df["ma20_up"].fillna(False)
        sc += np.where(d_full.fillna(False), 20, np.where(d_part.fillna(False), 10, 0))
        vr = df["vol_ratio"]
        sc += np.where(vr >= 1.5, 10, np.where(vr >= 1.3, 7, np.where(vr >= 1.1, 3, 0)))
    df["score"] = sc.clip(0, 100).fillna(0)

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


def load_names():
    """加载股票与 ETF 中文名称映射。"""
    names = {}
    for fn in ("stock_names.json",):
        p = os.path.join(BT, fn)
        if os.path.exists(p):
            try:
                names.update(json.load(open(p, encoding="utf-8")))
            except Exception:
                pass
    up = os.path.join(BT, "universe.json")
    if os.path.exists(up):
        try:
            u = json.load(open(up, encoding="utf-8"))
            if isinstance(u.get("names"), dict):
                for k, v in u["names"].items():
                    names.setdefault(k, v)
        except Exception:
            pass
    ep = os.path.join(BT, "etf_meta.json")
    if os.path.exists(ep):
        try:
            em = json.load(open(ep, encoding="utf-8"))
            for k, v in em.items():
                if isinstance(v, dict) and v.get("name"):
                    names[k] = v["name"]
        except Exception:
            pass
    names.setdefault("513100", "纳指ETF")
    names.setdefault("510880", "红利ETF")
    names.setdefault("518880", "黄金ETF(华安)")
    return names


class MarketContext:
    """加载预热窗口内的全市场矩阵与行业/指数指标（严格无未来函数）。"""

    def __init__(self, earliest_needed_date):
        t0 = time.time()
        self.names = load_names()
        self.idx_cons = json.load(open(os.path.join(BT, "index_cons.json"), encoding="utf-8"))
        self.ind_map = json.load(open(os.path.join(BT, "industry_map.json"), encoding="utf-8"))

        # 预热窗口：earliest_needed_date 往前 4.2 年，保证 750 日分位 + 52 周高点 + 20 月线完全预热
        warmup_start = pd.Timestamp(earliest_needed_date) - pd.DateOffset(years=4, months=3)

        st = pd.read_parquet(os.path.join(BT, "stocks.parquet"))
        st["date"] = pd.to_datetime(st["date"])
        st = st[
            (st["date"] >= warmup_start)
            & st["code"].str[:1].isin(["0", "3", "6"])
            & (st["close"] > 0)
            & st["code"].isin(self.idx_cons.keys())
        ].copy()
        self.stocks_max_date = st["date"].max().strftime("%Y-%m-%d")
        valid_a_dates = set(st["date"].dt.strftime("%Y-%m-%d").unique())

        et = pd.read_parquet(os.path.join(BT, "etfs.parquet"))
        et["date"] = pd.to_datetime(et["date"])
        et = et[(et["date"] >= warmup_start) & (et["close"] > 0)].copy()
        self.etf_codes = set(et["code"].unique())
        self.etf_codes.add("513100")

        # 模拟盘用真实上交所 513100 ETF 前复权日K替换合成 .IXIC（按真实股价交易）
        real_513100_path = os.path.join(PAPER_DIR, "etf_513100_real.json")
        self.ndx_full_series = pd.Series(dtype=float)
        if os.path.exists(real_513100_path):
            raw_ndx = json.load(open(real_513100_path, encoding="utf-8"))
            rows = raw_ndx.get("rows") or []
            if rows:
                ndf = pd.DataFrame(rows, columns=["date", "open", "high", "low", "close", "volume"])
                ndf["date"] = pd.to_datetime(ndf["date"])
                ndf = ndf[ndf["close"] > 0].sort_values("date").reset_index(drop=True)
                self.ndx_full_series = ndf.set_index("date")["close"]
                ndf_win = ndf[(ndf["date"] >= warmup_start) & (ndf["date"].dt.strftime("%Y-%m-%d").isin(valid_a_dates))].copy()
                ndf_win["code"] = "513100"
                for col in ("open", "high", "low", "close", "volume"):
                    ndf_win[col] = ndf_win[col].astype("float32")
                et = pd.concat([et[et["code"] != "513100"], ndf_win[["code", "date", "open", "high", "low", "close", "volume"]]], ignore_index=True)

        self.etfs_max_date = et["date"].max().strftime("%Y-%m-%d")
        df = pd.concat([st, et], ignore_index=True)
        df = add_features(df)

        # 行业数据与弱市信号
        ind_raw = json.load(open(os.path.join(BT, "industry.json"), encoding="utf-8"))
        self.ind_weak = {}
        series_map = {}
        for ic, v in ind_raw.items():
            rows = v.get("rows") or []
            if len(rows) < 50:
                continue
            s = pd.Series([float(r[4]) for r in rows], index=pd.to_datetime([r[0] for r in rows])).sort_index()
            series_map[ic] = s
            wk = s.groupby(s.index.to_period("W-FRI")).last()
            ma10 = wk.rolling(10, min_periods=8).mean()
            weak = wk < ma10
            self.ind_weak[ic] = {wp + 1: bool(val) for wp, val in weak.dropna().items()}
        ind_df = pd.DataFrame(series_map).sort_index()
        self.industry_max_date = ind_df.index.max().strftime("%Y-%m-%d")
        ind_mean = ind_df.mean(axis=1)
        ind_ma10 = ind_mean.rolling(10).mean()
        mkt_weak_raw = ind_mean < ind_ma10

        # 宽基指数
        idx_bars = json.load(open(os.path.join(BT, "index_bars.json"), encoding="utf-8"))
        self.idx_weak = {}
        self.idx_close = {}
        self.index_max_date = "9999-99-99"
        for ic in ("000300", "000905", "000852"):
            if ic not in idx_bars:
                continue
            rows = idx_bars[ic]["rows"]
            s = pd.Series([float(r[1]) for r in rows], index=pd.to_datetime([r[0] for r in rows])).sort_index()
            self.idx_close[ic] = {d.strftime("%Y-%m-%d"): float(v) for d, v in s.items()}
            self.index_max_date = min(self.index_max_date, s.index.max().strftime("%Y-%m-%d"))
            wk = s.groupby(s.index.to_period("W-FRI")).last()
            ma5 = wk.rolling(5, min_periods=2).mean()
            self.idx_weak[ic] = {wp + 1: bool(v) for wp, v in (wk < ma5).dropna().items()}

        self.idx500 = self.idx_close.get("000905", {})
        self.idx500_pk = {}
        if "000905" in idx_bars:
            rows5 = idx_bars["000905"]["rows"]
            s5 = pd.Series([float(r[1]) for r in rows5], index=[str(r[0])[:10] for r in rows5])
            pk5 = s5.rolling(ZZ_WIN, min_periods=max(10, ZZ_WIN // 2)).max()
            self.idx500_pk = {k: float(v) for k, v in pk5.dropna().items()}

        self.idx_cyb = {}
        bp = os.path.join(BT, "bench_extra.json")
        if os.path.exists(bp):
            be = json.load(open(bp, encoding="utf-8"))
            if "创业板指" in be:
                self.idx_cyb = {str(r[0])[:10]: float(r[1]) for r in be["创业板指"]["rows"]}

        # 共同有效交易日上限（确保个股、ETF、行业、指数全部齐备再推进，绝不半残推进）
        self.common_max_date = min(self.stocks_max_date, self.etfs_max_date, self.industry_max_date, self.index_max_date)
        df = df[df["date"] <= pd.Timestamp(self.common_max_date)].copy()

        self.dates = np.array(sorted(df["date"].unique()))
        self.codes = np.array(sorted(df["code"].unique()))
        self.cpos = {c: i for i, c in enumerate(self.codes)}
        self.dstr = [pd.Timestamp(d).strftime("%Y-%m-%d") for d in self.dates]
        self.d2i = {d: i for i, d in enumerate(self.dstr)}
        self.weeks = [pd.Timestamp(d).to_period("W-FRI") for d in self.dates]

        def bmat(col):
            return df.pivot(index="date", columns="code", values=col).reindex(index=self.dates, columns=self.codes).values

        self.open_arr = bmat("open")
        self.high_arr = bmat("high")
        self.low_arr = bmat("low")
        self.close_arr = bmat("close")
        self.score_arr = bmat("score")
        self.ma20m_arr = bmat("ma20m")

        dt_idx = pd.to_datetime(self.dates)
        mw = mkt_weak_raw.reindex(dt_idx).ffill()
        self.mkt_weak_map = {d.strftime("%Y-%m-%d"): bool(v) for d, v in mw.dropna().items()}
        im_ff = ind_mean.reindex(dt_idx).ffill()
        ima_ff = ind_ma10.reindex(dt_idx).ffill()
        self.ind_mean_map = {d.strftime("%Y-%m-%d"): round(float(v), 2) for d, v in im_ff.dropna().items()}
        self.ind_ma10_map = {d.strftime("%Y-%m-%d"): round(float(v), 2) for d, v in ima_ff.dropna().items()}

        print(
            f"[MarketContext] ready in {time.time()-t0:.1f}s | common_max={self.common_max_date} "
            f"(st={self.stocks_max_date}, etf={self.etfs_max_date}, ind={self.industry_max_date}, idx={self.index_max_date}) "
            f"| mat={len(self.dates)}x{len(self.codes)}",
            flush=True,
        )

    def cl_of(self, ri, code):
        ci = self.cpos.get(code)
        if ci is None:
            return None
        for k in range(ri, max(-1, ri - 15), -1):
            v = self.close_arr[k, ci]
            if v == v and v > 0:
                return float(v)
        return None

    def prev_cl_of(self, ri, code):
        if ri <= 0:
            return None
        return self.cl_of(ri - 1, code)

    def open_of(self, ri, code):
        ci = self.cpos.get(code)
        if ci is None:
            return None
        v = self.open_arr[ri, ci]
        if v == v and v > 0:
            return float(v)
        return None

    def is_one_word_limit_up(self, ri, code):
        """A股开盘一字涨停无法买入检测（ETF不设一字涨停拦单）。"""
        if code in self.etf_codes:
            return False
        ci = self.cpos.get(code)
        if ci is None:
            return False
        o = self.open_arr[ri, ci]
        h = self.high_arr[ri, ci]
        l = self.low_arr[ri, ci]
        pc = self.prev_cl_of(ri, code)
        if not (o == o and h == h and l == l and pc and pc > 0):
            return False
        if abs(h - l) > 1e-4:
            return False
        lim = 0.198 if code.startswith(("30", "68")) else 0.098
        return (float(o) / pc - 1.0) >= lim

    def hist_peak_before(self, series, ds):
        if series is None or series.empty:
            return 0.0
        sub = series[series.index <= pd.Timestamp(ds)]
        return float(sub.max()) if not sub.empty else 0.0

    def is_week_end(self, ri):
        """判断 ri 是否为该周最后一个交易日。
        对最新交易日（ri == len(dates)-1）：按自然星期五或下周跨周判断，
        避免周二/周三收盘时误触发周五周选！
        """
        if ri < len(self.dates) - 1:
            return self.weeks[ri] != self.weeks[ri + 1]
        # 最新一天：严格要求是周五（weekday == 4），若遇长假前周四可后续通过下一交易日自动补判
        return pd.Timestamp(self.dates[ri]).weekday() == 4

    def meta_of(self, code):
        ic = self.ind_map.get(code)
        gi = self.idx_cons.get(code)
        is_etf = code in self.etf_codes
        return {
            "name": self.names.get(code, code),
            "industry": SW_NAMES.get(ic, "ETF" if is_etf else "—"),
            "ind_code": ic,
            "idx_group": IDX_NAMES.get(gi, "ETF" if is_etf else "—"),
            "idx_code": gi,
            "is_etf": is_etf,
        }


def new_account_state(acc_id, initial_capital, start_date, ctx):
    cfg = DEFAULT_ACCOUNTS[acc_id]
    # 纳指历史高点用实盘前历史预热（判断黄金联动/回落加仓）；创业板高点从建仓日起追踪（避免触发历史旧高点误拉50%红利）
    ndx_pk = ctx.hist_peak_before(ctx.ndx_full_series, start_date)
    cyb_pk = 0.0
    return {
        "config": {
            "id": cfg["id"],
            "name": cfg["name"],
            "desc": cfg["desc"],
            "ndx_w": cfg["ndx_w"],
            "initial_capital": round(float(initial_capital), 2),
            "start_date": start_date,
            "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        },
        "state": {
            "last_date": None,
            "cash": round(float(initial_capital), 2),
            "positions": {},
            "_ndx_pk": round(float(ndx_pk), 4),
            "_gold_low": 0.0,
            "_cyb_pk": round(float(cyb_pk), 4),
            "_cyb_triggered": False,
            "_div_high_active": False,
            "_lvl": 0,
            "pending_orders": [],
            "realized_pnl": 0.0,
            "total_fees": 0.0,
            "peak_nav": 1.0,
            "mdd": 0.0,
            "next_trade_id": 1,
            "bench_hs300_base": None,
            "bench_ndx_base": None,
            "closed_trades": 0,
            "win_trades": 0,
        },
        "nav_history": [],
        "trades": [],
        "order_events": [],
        "summary": {},
    }


def _round_lot(shares):
    return int(shares // 100) * 100


def _equity_at_open(ctx, ri, st):
    eq = float(st["cash"])
    for c, p in st["positions"].items():
        px = ctx.open_of(ri, c) or ctx.cl_of(ri, c) or p["cost_price"]
        eq += p["shares"] * px
    return eq


def _equity_at_close(ctx, ri, st):
    eq = float(st["cash"])
    for c, p in st["positions"].items():
        px = ctx.cl_of(ri, c) or p["cost_price"]
        eq += p["shares"] * px
    return eq


def step_account_one_day(acc, ctx, ri):
    """按严格顺序推进单个模拟账户 1 个交易日：
       A) 开盘执行前一日挂单（真实开盘价、100股整手、停牌顺延、涨停拦单）
       B) 收盘盯市估值并记录当日净值曲线
       C) 收盘运行 v47 策略风控与选股，生成下一交易日待执行挂单（pending_orders）
    """
    cfg = acc["config"]
    st = acc["state"]
    ds = ctx.dstr[ri]
    cur_wk = ctx.weeks[ri]
    is_first_day = (st["last_date"] is None)

    # ===== A. 开盘执行昨日 pending_orders =====
    deferred_sells = []
    if not is_first_day and st["pending_orders"]:
        nav_open = _equity_at_open(ctx, ri, st)

        # 按固定顺序执行：SELL/REDUCE → FBUY → BUY → ADD
        order_prio = {"SELL": 0, "REDUCE": 0, "FBUY": 1, "BUY": 2, "ADD": 3}
        orders_sorted = sorted(st["pending_orders"], key=lambda o: order_prio.get(o.get("order_type", "BUY"), 9))

        for od in orders_sorted:
            otype = od.get("order_type", "BUY")
            code = od["code"]
            meta = ctx.meta_of(code)
            fee_sell = FEE_SELL_ETF if meta["is_etf"] else FEE_SELL_STOCK

            if otype in ("SELL", "REDUCE"):
                if code not in st["positions"]:
                    continue
                px = ctx.open_of(ri, code)
                if px is None:
                    # 停牌顺延至下一交易日，不虚构价成交
                    od_next = dict(od)
                    od_next["deferred"] = int(od.get("deferred", 0)) + 1
                    deferred_sells.append(od_next)
                    acc["order_events"].append({
                        "date": ds, "signal_date": od.get("signal_date", ""),
                        "code": code, "name": meta["name"], "act": otype,
                        "status": "DEFERRED", "detail": "当日停牌，卖单顺延至下一交易日开盘",
                        "reason": od.get("reason", ""),
                    })
                    continue

                p = st["positions"][code]
                ratio = min(1.0, float(od.get("target_ratio", 1.0)))
                if ratio >= 0.999:
                    sh = int(p["shares"])
                else:
                    sh = _round_lot(p["shares"] * ratio)
                    if sh <= 0:
                        sh = min(int(p["shares"]), 100)
                    if p["shares"] - sh < 100:
                        sh = int(p["shares"])
                if sh <= 0:
                    continue

                gross_amt = sh * px
                fee = round(gross_amt * fee_sell, 2)
                cost_px = float(p["cost_price"])
                realized = round((px - cost_px) * sh - fee, 2)
                realized_pct = round((px / cost_px - 1.0), 4) if cost_px > 0 else 0.0

                st["cash"] = round(st["cash"] + gross_amt - fee, 2)
                st["realized_pnl"] = round(st["realized_pnl"] + realized, 2)
                st["total_fees"] = round(st["total_fees"] + fee, 2)
                p["shares"] = int(p["shares"] - sh)
                is_full = p["shares"] <= 0
                act_lbl = "SELL" if is_full else "REDUCE"
                if is_full:
                    st["closed_trades"] += 1
                    if realized > 0:
                        st["win_trades"] += 1
                    del st["positions"][code]

                acc["trades"].append({
                    "id": st["next_trade_id"],
                    "date": ds,
                    "signal_date": od.get("signal_date", ""),
                    "code": code,
                    "name": meta["name"],
                    "industry": meta["industry"],
                    "idx_group": meta["idx_group"],
                    "act": act_lbl,
                    "shares": sh,
                    "price": round(px, 4),
                    "amount": round(gross_amt, 2),
                    "fee": fee,
                    "cost_price": round(cost_px, 4),
                    "realized_pnl": realized,
                    "realized_pnl_pct": realized_pct,
                    "reason": od.get("reason", ""),
                    "score": od.get("score"),
                    "wb_score": od.get("wb_score"),
                    "cash_after": st["cash"],
                })
                st["next_trade_id"] += 1

            elif otype in ("FBUY", "BUY", "ADD"):
                if otype == "BUY" and code in st["positions"]:
                    continue
                if otype == "ADD" and code not in st["positions"]:
                    continue
                px = ctx.open_of(ri, code)
                if px is None:
                    acc["order_events"].append({
                        "date": ds, "signal_date": od.get("signal_date", ""),
                        "code": code, "name": meta["name"], "act": otype,
                        "status": "MISSED", "detail": "当日停牌/无开盘价，买单作废",
                        "reason": od.get("reason", ""),
                    })
                    continue
                if ctx.is_one_word_limit_up(ri, code):
                    acc["order_events"].append({
                        "date": ds, "signal_date": od.get("signal_date", ""),
                        "code": code, "name": meta["name"], "act": otype,
                        "status": "MISSED", "detail": f"开盘一字涨停（{px:.2f}），无法买入",
                        "reason": od.get("reason", ""),
                    })
                    continue

                wgt = float(od.get("weight", POS_INIT))
                target_amt = min(nav_open * wgt, st["cash"] / (1.0 + FEE_BUY))
                sh = _round_lot(target_amt / px)
                if sh <= 0:
                    acc["order_events"].append({
                        "date": ds, "signal_date": od.get("signal_date", ""),
                        "code": code, "name": meta["name"], "act": otype,
                        "status": "MISSED", "detail": f"可用资金不足 1 手（需 ¥{px*100:.0f}，现金 ¥{st['cash']:.0f}）",
                        "reason": od.get("reason", ""),
                    })
                    continue

                gross_amt = sh * px
                fee = round(gross_amt * FEE_BUY, 2)
                if gross_amt + fee > st["cash"] + 1e-6:
                    sh = _round_lot((st["cash"] / (1.0 + FEE_BUY)) / px)
                    if sh <= 0:
                        continue
                    gross_amt = sh * px
                    fee = round(gross_amt * FEE_BUY, 2)

                st["cash"] = round(st["cash"] - gross_amt - fee, 2)
                st["total_fees"] = round(st["total_fees"] + fee, 2)
                if code in st["positions"]:
                    p = st["positions"][code]
                    tot_sh = p["shares"] + sh
                    tot_cost = p["cost_price"] * p["shares"] + gross_amt + fee
                    p["shares"] = int(tot_sh)
                    p["cost_price"] = round(tot_cost / tot_sh, 4)
                    p["high"] = max(float(p.get("high", px)), px)
                    act_lbl = "ADD" if otype == "ADD" else "BUY"
                else:
                    st["positions"][code] = {
                        "shares": int(sh),
                        "cost_price": round((gross_amt + fee) / sh, 4),
                        "entry_date": ds,
                        "high": round(px, 4),
                        "lb_level": 0,
                        "lb_stopped": False,
                        "pre_cut_shares": 0,
                    }
                    act_lbl = "BUY"

                acc["trades"].append({
                    "id": st["next_trade_id"],
                    "date": ds,
                    "signal_date": od.get("signal_date", ""),
                    "code": code,
                    "name": meta["name"],
                    "industry": meta["industry"],
                    "idx_group": meta["idx_group"],
                    "act": act_lbl,
                    "shares": sh,
                    "price": round(px, 4),
                    "amount": round(gross_amt, 2),
                    "fee": fee,
                    "cost_price": st["positions"][code]["cost_price"],
                    "realized_pnl": 0.0,
                    "realized_pnl_pct": 0.0,
                    "reason": od.get("reason", ""),
                    "score": od.get("score"),
                    "wb_score": od.get("wb_score"),
                    "cash_after": st["cash"],
                })
                st["next_trade_id"] += 1

        st["pending_orders"] = []

    # ===== B. 收盘盯市估值 =====
    mv = 0.0
    unrealized = 0.0
    for code, p in st["positions"].items():
        cpx = ctx.cl_of(ri, code) or p["cost_price"]
        p["last_price"] = round(float(cpx), 4)
        p["high"] = round(max(float(p.get("high", cpx)), float(cpx)), 4)
        val = p["shares"] * float(cpx)
        mv += val
        unrealized += (float(cpx) - float(p["cost_price"])) * p["shares"]

    equity = round(st["cash"] + mv, 2)
    init_cap = float(cfg["initial_capital"])
    nav = round(equity / init_cap, 6)
    prev_nav = acc["nav_history"][-1]["nav"] if acc["nav_history"] else 1.0
    daily_ret = round(nav / prev_nav - 1.0, 6) if prev_nav > 0 else 0.0
    cum_ret = round(nav - 1.0, 6)
    exposure = round(mv / equity, 4) if equity > 0 else 0.0

    st["peak_nav"] = max(float(st.get("peak_nav", 1.0)), nav)
    dd_now = nav / st["peak_nav"] - 1.0
    st["mdd"] = round(min(float(st.get("mdd", 0.0)), dd_now), 6)

    hs300_px = ctx.idx_close.get("000300", {}).get(ds)
    ndx_px = ctx.cl_of(ri, "513100")
    if st["bench_hs300_base"] is None and hs300_px:
        st["bench_hs300_base"] = hs300_px
    if st["bench_ndx_base"] is None and ndx_px:
        st["bench_ndx_base"] = ndx_px
    b_hs300 = round(hs300_px / st["bench_hs300_base"], 4) if (hs300_px and st["bench_hs300_base"]) else 1.0
    b_ndx = round(ndx_px / st["bench_ndx_base"], 4) if (ndx_px and st["bench_ndx_base"]) else 1.0

    acc["nav_history"].append({
        "date": ds,
        "equity": equity,
        "nav": round(nav, 4),
        "cash": round(st["cash"], 2),
        "market_value": round(mv, 2),
        "exposure": exposure,
        "pos_count": len(st["positions"]),
        "daily_ret": daily_ret,
        "cum_ret": cum_ret,
        "unrealized_pnl": round(unrealized, 2),
        "realized_pnl": round(st["realized_pnl"], 2),
        "bench_hs300": b_hs300,
        "bench_ndx": b_ndx,
    })
    st["last_date"] = ds

    # ===== C. 收盘决策（严格对齐 backtest_engine_v47.py，生成次日开盘待执行挂单）=====
    new_orders = list(deferred_sells)
    sold_full = set(o["code"] for o in new_orders if o.get("order_type") == "SELL")

    def make_order(otype, code, reason, weight=0.0, target_ratio=1.0, score=None, wb_score=None):
        meta = ctx.meta_of(code)
        est_px = ctx.cl_of(ri, code) or 0.0
        if otype in ("SELL", "REDUCE"):
            p = st["positions"].get(code)
            if p:
                est_sh = int(p["shares"]) if target_ratio >= 0.999 else _round_lot(p["shares"] * target_ratio)
                if est_sh <= 0 and p["shares"] > 0:
                    est_sh = min(int(p["shares"]), 100)
            else:
                est_sh = 0
            est_amt = round(est_sh * est_px, 2)
        else:
            est_sh = _round_lot((equity * weight) / est_px) if est_px > 0 else 0
            est_amt = round(est_sh * est_px, 2)
        return {
            "order_type": otype,
            "code": code,
            "name": meta["name"],
            "industry": meta["industry"],
            "idx_group": meta["idx_group"],
            "weight": round(float(weight), 4),
            "target_ratio": round(float(target_ratio), 4),
            "est_px": round(float(est_px), 4),
            "est_shares": int(est_sh),
            "est_amount": est_amt,
            "score": round(float(score), 1) if score is not None else None,
            "wb_score": round(float(wb_score), 1) if wb_score is not None else None,
            "reason": reason,
            "signal_date": ds,
            "deferred": 0,
        }

    # C1) 大盘极端避险（中证500 较近30日高点回落 >= 18% → 除纳指外全部清仓）
    z5 = ctx.idx500.get(ds)
    p30 = ctx.idx500_pk.get(ds)
    cyb = ctx.idx_cyb.get(ds)
    if cyb:
        st["_cyb_pk"] = max(float(st["_cyb_pk"]), float(cyb))

    if z5 and p30 and z5 <= p30 * (1.0 - ZZ_DROP):
        st["_lvl"] = 2
        for c in list(st["positions"].keys()):
            if c == "513100" or c in sold_full:
                continue
            new_orders.append(make_order("SELL", c, f"中证500近30日回落{int(ZZ_DROP*100)}%极端避险清仓", target_ratio=1.0))
            sold_full.add(c)
    else:
        if (not st["_cyb_triggered"]) and cyb and st["_cyb_pk"] > 0 and cyb <= st["_cyb_pk"] * (1.0 - CYB_DROP):
            st["_lvl"] = 1
            st["_cyb_triggered"] = True
            st["_div_high_active"] = True
        else:
            st["_lvl"] = 0
            st["_div_high_active"] = False

    # C2) 红利底仓（510880）调仓
    if st["_lvl"] < 2 and DIV in ctx.cpos:
        dpx = ctx.cl_of(ri, DIV)
        if dpx and dpx > 0:
            dtgt = DIV_HIGH if st["_div_high_active"] else DIV_LOW
            dcur = (st["positions"][DIV]["shares"] * dpx / max(equity, 1e-9)) if DIV in st["positions"] else 0.0
            if dcur < dtgt - 0.05:
                new_orders.append(make_order("FBUY", DIV, f"红利底仓调至{int(dtgt*100)}%", weight=round(dtgt - dcur, 4)))
            elif dcur > dtgt + 0.05 and DIV in st["positions"] and DIV not in sold_full:
                rt = max(0.05, min(1.0, 1.0 - dtgt / max(dcur, 1e-9)))
                new_orders.append(make_order("REDUCE" if rt < 0.999 else "SELL", DIV, f"红利底仓调至{int(dtgt*100)}%", target_ratio=round(rt, 4)))

    # C3) 纳指历史高点与黄金联动（518880）
    if ndx_px and ndx_px > 0:
        st["_ndx_pk"] = max(float(st["_ndx_pk"]), float(ndx_px))
        if st["_lvl"] < 2 and GOLD in ctx.cpos:
            gpx = ctx.cl_of(ri, GOLD)
            if gpx and gpx > 0:
                if GOLD not in st["positions"] and ndx_px <= st["_ndx_pk"] * (1.0 - GOLD_DROP):
                    new_orders.append(make_order("FBUY", GOLD, f"纳指自高点回落{int(GOLD_DROP*100)}%买金对冲", weight=GOLD_INIT))
                    st["_gold_low"] = float(ndx_px)
                elif GOLD in st["positions"] and GOLD not in sold_full:
                    st["_gold_low"] = min(float(st["_gold_low"] or ndx_px), float(ndx_px))
                    if ndx_px >= st["_gold_low"] * (1.0 + GOLD_REBOUND):
                        new_orders.append(make_order("SELL", GOLD, f"纳指自低点反弹{int(GOLD_REBOUND*100)}%卖金", target_ratio=1.0))
                        sold_full.add(GOLD)

    # C4) 个股止损（自成本价回落25%清仓）+ 申万行业周K走弱清仓（严控零未来函数）
    if st["_lvl"] < 2:
        for code, p in list(st["positions"].items()):
            if code in NO_STOP or code in LB_ALL or code in sold_full:
                continue
            pc = ctx.cl_of(ri, code)
            if pc and p.get("cost_price", 0) > 0:
                if pc / p["cost_price"] - 1.0 <= -STAIR1:
                    new_orders.append(make_order("SELL", code, f"自入场价回落{int(STAIR1*100)}%止损清仓", target_ratio=1.0))
                    sold_full.add(code)
                    continue
            ic = ctx.ind_map.get(code)
            if ic and ctx.ind_weak.get(ic, {}).get(cur_wk, False):
                new_orders.append(make_order("SELL", code, f"行业周K走弱({SW_NAMES.get(ic, ic)}<10周线)", target_ratio=1.0))
                sold_full.add(code)
                continue

    # C5) 宽基指数组降仓：000300/000905/000852 周K < 5周线（严格延后一周生效）→ 压至 15% 以内
    if st["_lvl"] < 2:
        grp = {}
        for code in st["positions"]:
            if code in NO_STOP or code in LB_ALL or code in sold_full:
                continue
            gi = ctx.idx_cons.get(code)
            if gi in ctx.idx_weak:
                grp.setdefault(gi, []).append(code)
        for gi, members in grp.items():
            if not ctx.idx_weak[gi].get(cur_wk, False):
                continue
            gmv = sum(st["positions"][c]["shares"] * (ctx.cl_of(ri, c) or 0.0) for c in members)
            if gmv <= GROUP_EXPOSURE * equity + 1e-6:
                continue
            need = gmv - GROUP_EXPOSURE * equity
            ranked = sorted(members, key=lambda c: float(ctx.score_arr[ri, ctx.cpos[c]]) if c in ctx.cpos else 0.0)
            for c in ranked:
                if need <= 1e-6:
                    break
                v = st["positions"][c]["shares"] * (ctx.cl_of(ri, c) or 0.0)
                if v <= 0:
                    continue
                rt = max(0.10, round(min(1.0, need / v), 2))
                new_orders.append(make_order("SELL" if rt >= 0.999 else "REDUCE", c, f"{IDX_NAMES.get(gi, gi)}破5周线降仓至15%内", target_ratio=rt))
                need -= v * rt

    # C6) 纳指 20 月线止损与恢复 + 回落加仓（仅含纳指账户且已持仓时）
    ndx_w_cfg = float(cfg.get("ndx_w", 0.0))
    if ndx_w_cfg > 0 and "513100" in st["positions"]:
        p = st["positions"]["513100"]
        ci = ctx.cpos.get("513100")
        pc = ctx.close_arr[ri, ci] if ci is not None else np.nan
        m20 = ctx.ma20m_arr[ri, ci] if ci is not None else np.nan
        if (pc == pc and pc > 0) and (m20 == m20 and m20 > 0):
            if LB_STOP > 0 and pc < m20 * 0.99 and not p.get("lb_stopped"):
                new_orders.append(make_order("REDUCE", "513100", "纳指跌破20月线减半", target_ratio=LB_STOP))
                p["lb_stopped"] = True
                p["pre_cut_shares"] = int(p["shares"])
            elif p.get("lb_stopped") and pc > m20:
                need_sh = int(p.get("pre_cut_shares", 0)) - int(p["shares"])
                if need_sh >= 100:
                    wgt = need_sh * float(pc) / max(equity, 1e-9)
                    new_orders.append(make_order("FBUY", "513100", "纳指站回20月线买回减半前股数", weight=round(wgt, 4)))
                p["lb_stopped"] = False
                p["pre_cut_shares"] = 0
        if ndx_px and st["_ndx_pk"] > 0:
            if ndx_px >= st["_ndx_pk"] * 0.98:
                p["lb_level"] = 0
            lvl = int(abs(ndx_px / st["_ndx_pk"] - 1.0) / LB_DIP)
            prev_lvl = int(p.get("lb_level", 0))
            if lvl > prev_lvl and lvl <= 3 and LB_ADD > 0:
                new_orders.append(make_order("ADD", "513100", f"纳指自高点回落{int(lvl*LB_DIP*100)}%加仓", weight=(lvl - prev_lvl) * LB_ADD))
                p["lb_level"] = lvl

    # C7) 周末收盘周选建仓（每周最后一个交易日收盘选股，下周一开盘买入）
    if ctx.is_week_end(ri) and st["_lvl"] < 2:
        # 计算计入今日即将执行的强制买单（如红利/黄金）后的预计仓位
        fbuy_w = sum(o["weight"] for o in new_orders if o["order_type"] == "FBUY")
        gross = exposure + fbuy_w
        is_def = ctx.mkt_weak_map.get(ds, False)
        max_hold_now = DEFENSIVE_HOLD if is_def else MAX_HOLD
        planned_new_pos = sum(1 for o in new_orders if o["order_type"] == "FBUY" and o["code"] not in st["positions"])
        slots = max(0, max_hold_now - len(st["positions"]) - planned_new_pos)

        next_wk = cur_wk + 1
        grp_w_now = {}
        for cc, pp in st["positions"].items():
            if cc in NO_STOP or cc in LB_ALL or cc in sold_full:
                continue
            gi = ctx.idx_cons.get(cc)
            if gi in ctx.idx_weak:
                grp_w_now[gi] = grp_w_now.get(gi, 0.0) + pp["shares"] * (ctx.cl_of(ri, cc) or pp["cost_price"]) / max(equity, 1e-9)

        # 纳指初始/空仓建仓（站上20月线时）
        if ndx_w_cfg > 0 and "513100" in ctx.cpos and "513100" not in st["positions"] and slots > 0:
            nci = ctx.cpos["513100"]
            npc = ctx.close_arr[ri, nci]
            nm20 = ctx.ma20m_arr[ri, nci]
            if (npc == npc and npc > 0) and (not (nm20 == nm20) or npc > nm20):
                if gross + ndx_w_cfg <= MAX_EXPOSURE + 1e-9:
                    new_orders.append(make_order("BUY", "513100", "纳指站上20月线建底仓(25%)", weight=ndx_w_cfg))
                    gross += ndx_w_cfg
                    slots -= 1

        # A股周选（五因子打分 >= 50 + W底形态加分排序 + 弱势宽基组 <= 15% 约束）
        if slots > 0 and gross + POS_INIT <= MAX_EXPOSURE + 1e-9:
            row = ctx.score_arr[ri]
            idx_ok = np.where(row >= MIN_SCORE)[0]
            aug = []
            for j in idx_ok:
                c_ = ctx.codes[j]
                if c_ in (GOLD, DIV, "513100") or c_ in st["positions"]:
                    continue
                s_ = float(row[j])
                ws_ = w_bottom_score(ctx.close_arr[max(0, ri - 120):ri, j], ctx.low_arr[max(0, ri - 120):ri, j], ctx.close_arr[ri, j])
                aug.append((c_, s_, ws_, s_ + ws_))
            aug.sort(key=lambda x: (-x[3], x[0]))

            picked = 0
            for c_, s_, ws_, tot_ in aug:
                if picked >= slots or gross + POS_INIT > MAX_EXPOSURE + 1e-9:
                    break
                gi = ctx.idx_cons.get(c_)
                if gi in ctx.idx_weak and ctx.idx_weak[gi].get(next_wk, False):
                    if grp_w_now.get(gi, 0.0) + POS_INIT > GROUP_EXPOSURE + 1e-9:
                        continue
                reason = f"周选共振(打分{int(s_)}+W底{int(round(ws_))})" if ws_ > 0 else f"周选共振(打分{int(s_)})"
                new_orders.append(make_order("BUY", c_, reason, weight=POS_INIT, score=s_, wb_score=ws_))
                gross += POS_INIT
                if gi in ctx.idx_weak:
                    grp_w_now[gi] = grp_w_now.get(gi, 0.0) + POS_INIT
                picked += 1

    st["pending_orders"] = new_orders


def build_market_state(ctx, ri):
    """生成当日收盘的策略风控全景 + 全市场 Top 15 候选池快照（透明可审计）。"""
    ds = ctx.dstr[ri]
    cur_wk = ctx.weeks[ri]
    next_wk = cur_wk + 1
    is_def = ctx.mkt_weak_map.get(ds, False)

    idx_status = {}
    for ic in ("000300", "000905", "000852"):
        idx_status[ic] = {
            "code": ic,
            "name": IDX_NAMES[ic],
            "close": round(float(ctx.idx_close.get(ic, {}).get(ds, 0.0)), 2),
            "weak_cur": bool(ctx.idx_weak.get(ic, {}).get(cur_wk, False)),
            "weak_next": bool(ctx.idx_weak.get(ic, {}).get(next_wk, False)),
        }

    z5 = ctx.idx500.get(ds, 0.0)
    p30 = ctx.idx500_pk.get(ds, 0.0)
    dd30 = round(z5 / p30 - 1.0, 4) if (z5 and p30) else 0.0

    nci = ctx.cpos.get("513100")
    ndx_c = float(ctx.close_arr[ri, nci]) if (nci is not None and ctx.close_arr[ri, nci] == ctx.close_arr[ri, nci]) else (ctx.cl_of(ri, "513100") or 0.0)
    ndx_m20 = float(ctx.ma20m_arr[ri, nci]) if (nci is not None and ctx.ma20m_arr[ri, nci] == ctx.ma20m_arr[ri, nci]) else 0.0
    ndx_pk = ctx.hist_peak_before(ctx.ndx_full_series, ds)
    ndx_dd = round(ndx_c / ndx_pk - 1.0, 4) if (ndx_c and ndx_pk) else 0.0

    # Top 15 候选股预览
    row = ctx.score_arr[ri]
    idx_ok = np.where(row >= MIN_SCORE)[0]
    aug = []
    for j in idx_ok:
        c_ = ctx.codes[j]
        if c_ in (GOLD, DIV, "513100"):
            continue
        s_ = float(row[j])
        ws_ = w_bottom_score(ctx.close_arr[max(0, ri - 120):ri, j], ctx.low_arr[max(0, ri - 120):ri, j], ctx.close_arr[ri, j])
        aug.append((c_, s_, ws_, s_ + ws_, j))
    aug.sort(key=lambda x: (-x[3], x[0]))

    top_cands = []
    for c_, s_, ws_, tot_, j in aug[:15]:
        meta = ctx.meta_of(c_)
        ic = meta["ind_code"]
        gi = meta["idx_code"]
        cpx = float(ctx.close_arr[ri, j]) if ctx.close_arr[ri, j] == ctx.close_arr[ri, j] else 0.0
        top_cands.append({
            "code": c_,
            "name": meta["name"],
            "industry": meta["industry"],
            "idx_group": meta["idx_group"],
            "close": round(cpx, 2),
            "score": round(s_, 1),
            "wb_score": round(ws_, 1),
            "total_score": round(tot_, 1),
            "ind_weak": bool(ctx.ind_weak.get(ic, {}).get(cur_wk, False)) if ic else False,
            "idx_weak_next": bool(ctx.idx_weak.get(gi, {}).get(next_wk, False)) if gi in ctx.idx_weak else False,
        })

    return {
        "date": ds,
        "is_week_end": ctx.is_week_end(ri),
        "is_defensive": is_def,
        "max_hold_now": DEFENSIVE_HOLD if is_def else MAX_HOLD,
        "ind_mean": ctx.ind_mean_map.get(ds, 0.0),
        "ind_ma10": ctx.ind_ma10_map.get(ds, 0.0),
        "idx_status": idx_status,
        "zz500": {
            "close": round(float(z5), 2) if z5 else 0.0,
            "pk30": round(float(p30), 2) if p30 else 0.0,
            "dd30": dd30,
            "crash_threshold": -ZZ_DROP,
            "crash_alert": bool(z5 and p30 and z5 <= p30 * (1.0 - ZZ_DROP)),
        },
        "ndx": {
            "close": round(ndx_c, 4),
            "ma20m": round(ndx_m20, 4),
            "above_ma20m": bool(ndx_c > ndx_m20) if (ndx_c and ndx_m20) else True,
            "peak": round(ndx_pk, 4),
            "dd_from_peak": ndx_dd,
        },
        "qualified_count": int(len(aug)),
        "top_candidates": top_cands,
    }


def compute_summary(acc, ctx, market_state):
    cfg = acc["config"]
    st = acc["state"]
    hist = acc["nav_history"]
    init_cap = float(cfg["initial_capital"])
    if hist:
        last = hist[-1]
        equity = last["equity"]
        nav = last["nav"]
        cash = last["cash"]
        mv = last["market_value"]
        exp = last["exposure"]
        today_ret = last["daily_ret"]
        prev_eq = hist[-2]["equity"] if len(hist) >= 2 else init_cap
        today_pnl = round(equity - prev_eq, 2)
        hs300_ret = round(last["bench_hs300"] - 1.0, 4)
        ndx_ret = round(last["bench_ndx"] - 1.0, 4)
    else:
        equity, nav, cash, mv, exp = init_cap, 1.0, init_cap, 0.0, 0.0
        today_ret, today_pnl, hs300_ret, ndx_ret = 0.0, 0.0, 0.0, 0.0

    total_pnl = round(equity - init_cap, 2)
    total_ret = round(equity / init_cap - 1.0, 4) if init_cap > 0 else 0.0
    unrealized = round(sum((float(p.get("last_price", p["cost_price"])) - float(p["cost_price"])) * p["shares"] for p in st["positions"].values()), 2)

    # 拼装前端直接展示的持仓明细表
    holdings = []
    for code, p in st["positions"].items():
        meta = ctx.meta_of(code)
        lpx = float(p.get("last_price", p["cost_price"]))
        cpx = float(p["cost_price"])
        val = round(p["shares"] * lpx, 2)
        upnl = round((lpx - cpx) * p["shares"], 2)
        upct = round(lpx / cpx - 1.0, 4) if cpx > 0 else 0.0
        stop_px = None if (code in NO_STOP or code in LB_ALL) else round(cpx * (1.0 - STAIR1), 2)
        stop_buf = round(lpx / stop_px - 1.0, 4) if stop_px else None
        holdings.append({
            "code": code,
            "name": meta["name"],
            "industry": meta["industry"],
            "idx_group": meta["idx_group"],
            "is_etf": meta["is_etf"],
            "shares": int(p["shares"]),
            "cost_price": round(cpx, 4),
            "last_price": round(lpx, 4),
            "market_value": val,
            "weight": round(val / equity, 4) if equity > 0 else 0.0,
            "unrealized_pnl": upnl,
            "unrealized_pct": upct,
            "stop_price": stop_px,
            "stop_buffer": stop_buf,
            "entry_date": p.get("entry_date", ""),
            "lb_stopped": bool(p.get("lb_stopped", False)),
        })
    holdings.sort(key=lambda x: -x["market_value"])

    acc["holdings_view"] = holdings
    acc["summary"] = {
        "start_date": cfg["start_date"],
        "last_date": st["last_date"],
        "run_days": len(hist),
        "initial_capital": round(init_cap, 2),
        "equity": round(equity, 2),
        "nav": round(nav, 4),
        "cash": round(cash, 2),
        "market_value": round(mv, 2),
        "exposure": round(exp, 4),
        "total_pnl": total_pnl,
        "total_ret": total_ret,
        "today_pnl": today_pnl,
        "today_ret": round(today_ret, 4),
        "unrealized_pnl": unrealized,
        "realized_pnl": round(st["realized_pnl"], 2),
        "total_fees": round(st["total_fees"], 2),
        "mdd": round(float(st["mdd"]), 4),
        "pos_count": len(st["positions"]),
        "max_hold_now": market_state["max_hold_now"] if market_state else MAX_HOLD,
        "pending_count": len(st["pending_orders"]),
        "trade_count": len(acc["trades"]),
        "closed_trades": int(st["closed_trades"]),
        "win_trades": int(st["win_trades"]),
        "win_rate": round(st["win_trades"] / st["closed_trades"], 4) if st["closed_trades"] > 0 else None,
        "hs300_ret": hs300_ret,
        "ndx_ret": ndx_ret,
        "alpha_hs300": round(total_ret - hs300_ret, 4),
    }


def _load_or_init_state():
    if os.path.exists(STATE_PATH):
        return json.load(open(STATE_PATH, encoding="utf-8"))
    return None


def _backup_state():
    if os.path.exists(STATE_PATH):
        os.makedirs(BACKUP_DIR, exist_ok=True)
        dst = os.path.join(BACKUP_DIR, f"paper_state_{time.strftime('%Y%m%d_%H%M%S')}.json")
        shutil.copy2(STATE_PATH, dst)
        return dst
    return None


def _resolve_start_date(requested, ctx):
    if not requested or requested in ("latest", "today"):
        return ctx.common_max_date
    # 对齐到 >= requested 的首个有效交易日；若超出最新交易日，则取最新交易日
    for d in ctx.dstr:
        if d >= requested:
            return d
    return ctx.common_max_date


def run_step(auto_init_capital=1000000.0, auto_init_start="latest"):
    """幂等推进所有模拟账户到最新可用交易日。"""
    os.makedirs(PAPER_DIR, exist_ok=True)
    with open(LOCK_PATH, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            doc = _load_or_init_state()
            if doc and doc.get("accounts"):
                earliest = min(a["config"]["start_date"] for a in doc["accounts"].values())
            else:
                earliest = time.strftime("%Y-%m-%d") if auto_init_start in ("latest", "today") else auto_init_start

            ctx = MarketContext(earliest)
            if not doc or not doc.get("accounts"):
                sd = _resolve_start_date(auto_init_start, ctx)
                doc = {
                    "version": "v47_paper_1.0",
                    "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "accounts": {
                        acc_id: new_account_state(acc_id, auto_init_capital, sd, ctx)
                        for acc_id in DEFAULT_ACCOUNTS
                    },
                }

            advanced_total = 0
            for acc_id, acc in doc["accounts"].items():
                st = acc["state"]
                sd = acc["config"]["start_date"]
                if st["last_date"] is None:
                    ri_list = [i for i, d in enumerate(ctx.dstr) if d >= sd]
                else:
                    ri_list = [i for i, d in enumerate(ctx.dstr) if d > st["last_date"]]
                for ri in ri_list:
                    step_account_one_day(acc, ctx, ri)
                    advanced_total += 1

            last_ri = len(ctx.dstr) - 1
            mstate = build_market_state(ctx, last_ri)
            for acc in doc["accounts"].values():
                compute_summary(acc, ctx, mstate)

            doc["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
            doc["data_dates"] = {
                "common_max": ctx.common_max_date,
                "stocks": ctx.stocks_max_date,
                "etfs": ctx.etfs_max_date,
                "industry": ctx.industry_max_date,
                "index": ctx.index_max_date,
            }
            doc["market_state"] = mstate
            atomic_write_json(STATE_PATH, doc)
            print(f"[paper_step] advanced={advanced_total} account-days, common_max={ctx.common_max_date}", flush=True)
            return doc
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def run_reset(account="all", initial_capital=1000000.0, start_date="latest"):
    """重置指定模拟账户（或全部账户）并自动推进至最新交易日。"""
    cap = float(initial_capital)
    if cap < 50000 or cap > 1000000000:
        raise ValueError("初始资金须在 5 万 ~ 10 亿元之间")
    target_ids = list(DEFAULT_ACCOUNTS.keys()) if account == "all" else [account]
    for tid in target_ids:
        if tid not in DEFAULT_ACCOUNTS:
            raise ValueError(f"未知模拟账户: {tid}")

    os.makedirs(PAPER_DIR, exist_ok=True)
    with open(LOCK_PATH, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            bak = _backup_state()
            doc = _load_or_init_state() or {"version": "v47_paper_1.0", "accounts": {}}
            # 确定需要的最早预热日
            cand_dates = []
            if start_date and start_date not in ("latest", "today"):
                cand_dates.append(start_date)
            for aid, a in doc.get("accounts", {}).items():
                if aid not in target_ids:
                    cand_dates.append(a["config"]["start_date"])
            earliest = min(cand_dates) if cand_dates else time.strftime("%Y-%m-%d")

            ctx = MarketContext(earliest)
            sd = _resolve_start_date(start_date, ctx)
            for tid in target_ids:
                doc.setdefault("accounts", {})[tid] = new_account_state(tid, cap, sd, ctx)

            for aid in DEFAULT_ACCOUNTS:
                if aid not in doc["accounts"]:
                    doc["accounts"][aid] = new_account_state(aid, cap, sd, ctx)
                acc = doc["accounts"][aid]
                st = acc["state"]
                a_sd = acc["config"]["start_date"]
                if st["last_date"] is None:
                    ri_list = [i for i, d in enumerate(ctx.dstr) if d >= a_sd]
                else:
                    ri_list = [i for i, d in enumerate(ctx.dstr) if d > st["last_date"]]
                for ri in ri_list:
                    step_account_one_day(acc, ctx, ri)

            mstate = build_market_state(ctx, len(ctx.dstr) - 1)
            for acc in doc["accounts"].values():
                compute_summary(acc, ctx, mstate)

            doc["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
            doc["data_dates"] = {
                "common_max": ctx.common_max_date,
                "stocks": ctx.stocks_max_date,
                "etfs": ctx.etfs_max_date,
                "industry": ctx.industry_max_date,
                "index": ctx.index_max_date,
            }
            doc["market_state"] = mstate
            atomic_write_json(STATE_PATH, doc)
            print(f"[paper_reset] reset={target_ids}, cap={cap:.0f}, start={sd}, backup={bak}", flush=True)
            return doc
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def get_status():
    if os.path.exists(STATE_PATH):
        doc = json.load(open(STATE_PATH, encoding="utf-8"))
        ls_path = os.path.join(PAPER_DIR, "last_sync.json")
        if os.path.exists(ls_path):
            try:
                doc["last_sync"] = json.load(open(ls_path, encoding="utf-8"))
            except Exception:
                pass
        return doc
    return run_step()


def main():
    ap = argparse.ArgumentParser(description="HT v47 实盘模拟盘引擎")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("step", help="推进模拟盘至最新可用交易日（幂等）")
    p_rst = sub.add_parser("reset", help="重置模拟盘")
    p_rst.add_argument("--account", default="all", choices=["all", "v47_ndx", "v47_nondx"])
    p_rst.add_argument("--capital", type=float, default=1000000.0)
    p_rst.add_argument("--start-date", default="latest")
    sub.add_parser("status", help="输出当前模拟盘摘要")
    args = ap.parse_args()

    if args.cmd == "reset":
        doc = run_reset(account=args.account, initial_capital=args.capital, start_date=args.start_date)
    elif args.cmd == "status":
        doc = get_status()
    else:
        doc = run_step()

    out = {
        "updated_at": doc.get("updated_at"),
        "data_dates": doc.get("data_dates"),
        "market_state": {k: v for k, v in (doc.get("market_state") or {}).items() if k != "top_candidates"},
        "accounts": {
            k: {
                "summary": v.get("summary"),
                "pending_orders": v.get("state", {}).get("pending_orders", []),
            }
            for k, v in (doc.get("accounts") or {}).items()
        },
    }
    print(json.dumps(out, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
