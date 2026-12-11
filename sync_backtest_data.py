# -*- coding: utf-8 -*-
"""每日增量同步回测与模拟盘底层行情数据（零重复全量拉取，约 15~25 秒）。

同步内容：
  1) backtest_data/stocks.parquet  ← 增量合并 update_tool/data_stock/*.csv（含除权跳变自动对齐）
  2) backtest_data/industry.json   ← 增量合并 update_tool/data/801*_SI.csv（31个申万一级行业，失败兜底 akshare）
  3) backtest_data/index_bars.json ← 增量拉取 000300/000905/000852 日K（新浪）
  4) backtest_data/bench_extra.json← 增量拉取 创业板指/上证红利/中证红利 日K（新浪）
  5) backtest_data/etfs.parquet    ← 增量更新 41 只 ETF（新浪/东财）+ .IXIC 合成 513100（供历史回测）
  6) paper_data/etf_513100_real.json ← 真实上交所 513100 纳指ETF 前复权日K（供模拟盘按真实股价交易）

所有写盘均采用临时文件 + 原子替换，带文件锁防并发写坏。
"""
import os
import json
import time
import fcntl
import warnings
import numpy as np
import pandas as pd
import akshare as ak

warnings.filterwarnings("ignore")
from config import ROOT, DATA_DIR, TOOL_DIR

BT = os.path.join(ROOT, "backtest_data")
PAPER_DIR = os.path.join(ROOT, "paper_data")
STOCK_CSV_DIR = os.path.join(TOOL_DIR, "data_stock")
LOCK_PATH = "/tmp/ht_sync_bt_data.lock"

SW_INDS = {
    "801010": "农林牧渔", "801030": "基础化工", "801040": "钢铁", "801050": "有色金属",
    "801080": "电子", "801110": "家用电器", "801120": "食品饮料", "801130": "纺织服饰",
    "801140": "轻工制造", "801150": "医药生物", "801160": "公用事业", "801170": "交通运输",
    "801180": "房地产", "801200": "商贸零售", "801210": "社会服务", "801230": "综合",
    "801710": "建筑材料", "801720": "建筑装饰", "801730": "电力设备", "801740": "国防军工",
    "801750": "计算机", "801760": "传媒", "801770": "通信", "801780": "银行",
    "801790": "非银金融", "801880": "汽车", "801890": "机械设备", "801950": "煤炭",
    "801960": "石油石化", "801970": "环保", "801980": "美容护理",
}


def atomic_write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def atomic_write_parquet(path, df):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    df.to_parquet(tmp, index=False)
    os.replace(tmp, path)


def sync_stocks():
    """从 update_tool/data_stock/*.csv 增量合并个股日K到 stocks.parquet。"""
    pq_path = os.path.join(BT, "stocks.parquet")
    st = pd.read_parquet(pq_path)
    st["date"] = pd.to_datetime(st["date"])
    old_max = st["date"].max()

    # 每只股票在 parquet 中的最后日期与对应收盘价（用于检测新除权并平滑前复权）
    last_rows = st.sort_values(["code", "date"]).groupby("code", as_index=False).last()
    last_dt_map = dict(zip(last_rows["code"], last_rows["date"]))
    last_cl_map = dict(zip(last_rows["code"], last_rows["close"].astype(float)))

    # 覆盖范围：已有股票 + 四大指数成分股
    codes = set(last_dt_map.keys())
    idx_cons_path = os.path.join(BT, "index_cons.json")
    if os.path.exists(idx_cons_path):
        codes.update(json.load(open(idx_cons_path, encoding="utf-8")).keys())

    new_frames = []
    rescale_map = {}
    scanned = 0
    for code in sorted(codes):
        csv_p = os.path.join(STOCK_CSV_DIR, f"{code}.csv")
        if not os.path.exists(csv_p):
            continue
        scanned += 1
        try:
            df = pd.read_csv(csv_p)
            if df.empty or "date" not in df.columns or "close" not in df.columns:
                continue
            df["date"] = pd.to_datetime(df["date"], errors="coerce")
            df = df.dropna(subset=["date", "close"])
            df = df[df["close"] > 0]
            if df.empty:
                continue
            prev_dt = last_dt_map.get(code)
            if prev_dt is not None:
                if df["date"].max() <= prev_dt:
                    continue
                # 检查重叠日期是否因新除权导致前复权基准变化
                ov = df[df["date"] == prev_dt]
                if not ov.empty:
                    c_csv = float(ov["close"].iloc[-1])
                    c_pq = last_cl_map.get(code, 0.0)
                    if c_pq > 0 and c_csv > 0 and abs(c_csv / c_pq - 1.0) > 0.005:
                        rescale_map[code] = c_csv / c_pq
                add_df = df[df["date"] > prev_dt]
            else:
                add_df = df
            if add_df.empty:
                continue
            out = add_df[["date", "open", "high", "low", "close", "volume"]].copy()
            out["code"] = code
            new_frames.append(out)
        except Exception:
            continue

    added = 0
    if rescale_map:
        for code, factor in rescale_map.items():
            mask = st["code"] == code
            for col in ("open", "high", "low", "close"):
                st.loc[mask, col] = (st.loc[mask, col].astype("float64") * factor).astype("float32")

    if new_frames:
        add_all = pd.concat(new_frames, ignore_index=True)
        for col in ("open", "high", "low", "close", "volume"):
            add_all[col] = pd.to_numeric(add_all[col], errors="coerce").fillna(0).astype("float32")
        added = len(add_all)
        st = pd.concat([st, add_all[["date", "open", "high", "low", "close", "volume", "code"]]], ignore_index=True)
        st = st.drop_duplicates(subset=["code", "date"], keep="last")
        st = st.sort_values(["code", "date"]).reset_index(drop=True)
        atomic_write_parquet(pq_path, st)

    new_max = st["date"].max()
    valid_dates = set(st["date"].dt.strftime("%Y-%m-%d").unique())
    print(
        f"[stocks] scanned={scanned}, added={added}, rescaled={len(rescale_map)}, "
        f"max_date: {old_max.strftime('%Y-%m-%d')} -> {new_max.strftime('%Y-%m-%d')}",
        flush=True,
    )
    return new_max.strftime("%Y-%m-%d"), added, valid_dates


def sync_industry():
    """增量合并申万31个一级行业日K（优先本地 data/801*_SI.csv，缺失兜底 akshare）。"""
    path = os.path.join(BT, "industry.json")
    data = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    added_total = 0
    max_dt = ""

    for code, name in SW_INDS.items():
        entry = data.get(code) or {"name": name, "rows": []}
        row_map = {str(r[0])[:10]: r for r in entry.get("rows", [])}
        old_n = len(row_map)
        last_dt = max(row_map.keys()) if row_map else "2010-06-01"

        # 1) 本地 run_update.py 每日更新的 CSV
        csv_p = os.path.join(DATA_DIR, f"{code}_SI.csv")
        if os.path.exists(csv_p):
            try:
                df = pd.read_csv(csv_p)
                if not df.empty and "date" in df.columns:
                    df["date"] = pd.to_datetime(df["date"], errors="coerce")
                    df = df.dropna(subset=["date", "close"])
                    for _, r in df[df["date"] > pd.Timestamp(last_dt)].iterrows():
                        ds = r["date"].strftime("%Y-%m-%d")
                        row_map[ds] = [
                            ds, float(r["open"]), float(r["high"]),
                            float(r["low"]), float(r["close"]), float(r.get("volume", 0) or 0),
                        ]
            except Exception:
                pass

        # 2) 如果本地未覆盖或较旧，兜底拉 akshare
        cur_max = max(row_map.keys()) if row_map else ""
        if cur_max <= last_dt:
            try:
                df = ak.index_hist_sw(symbol=code, period="day")
                if df is not None and not df.empty:
                    df["日期"] = pd.to_datetime(df["日期"])
                    for _, r in df[df["日期"] > pd.Timestamp(last_dt)].iterrows():
                        ds = r["日期"].strftime("%Y-%m-%d")
                        row_map[ds] = [
                            ds, float(r["开盘"]), float(r["最高"]),
                            float(r["最低"]), float(r["收盘"]), float(r.get("成交量", 0) or 0),
                        ]
            except Exception:
                pass

        rows = [row_map[k] for k in sorted(row_map.keys())]
        added_total += max(0, len(rows) - old_n)
        if rows:
            max_dt = max(max_dt, rows[-1][0])
        data[code] = {"name": name, "rows": rows}

    if added_total > 0:
        atomic_write_json(path, data)
    print(f"[industry] 31 inds, added={added_total}, max_date={max_dt}", flush=True)
    return max_dt, added_total


def sync_indices():
    """增量更新 index_bars.json 与 bench_extra.json。"""
    ib_path = os.path.join(BT, "index_bars.json")
    ib = json.load(open(ib_path, encoding="utf-8")) if os.path.exists(ib_path) else {}
    idx_specs = [
        ("000300", "沪深300", "sh000300"),
        ("000905", "中证500", "sh000905"),
        ("000852", "中证1000", "sh000852"),
    ]
    ib_added = 0
    ib_max = ""
    for code, name, sym in idx_specs:
        entry = ib.get(code) or {"name": name, "rows": []}
        row_map = {str(r[0])[:10]: r for r in entry.get("rows", [])}
        old_n = len(row_map)
        try:
            df = ak.index_zh_daily_sina(symbol=sym)
            if df is not None and not df.empty:
                c0 = df.columns[0]
                df[c0] = pd.to_datetime(df[c0])
                df = df[df[c0] >= pd.Timestamp("2014-01-01")]
                for _, r in df.iterrows():
                    ds = r[c0].strftime("%Y-%m-%d")
                    row_map[ds] = [
                        ds, float(r["close"]), float(r["open"]),
                        float(r["high"]), float(r["low"]), float(r.get("volume", 0) or 0),
                    ]
        except Exception as e:
            print(f"  [index] {code} warn: {str(e)[:60]}", flush=True)
        rows = [row_map[k] for k in sorted(row_map.keys())]
        ib_added += max(0, len(rows) - old_n)
        if rows:
            ib_max = max(ib_max, rows[-1][0])
        ib[code] = {"name": name, "rows": rows}
        time.sleep(0.15)
    if ib_added > 0:
        atomic_write_json(ib_path, ib)

    # bench_extra.json
    be_path = os.path.join(BT, "bench_extra.json")
    be = json.load(open(be_path, encoding="utf-8")) if os.path.exists(be_path) else {}
    be_specs = [
        ("创业板指", "sz399006"),
        ("上证红利", "sh000015"),
        ("中证红利", "sh000922"),
    ]
    be_added = 0
    for nm, sym in be_specs:
        entry = be.get(nm) or {"name": nm, "rows": []}
        row_map = {str(r[0])[:10]: r for r in entry.get("rows", [])}
        old_n = len(row_map)
        try:
            df = ak.index_zh_daily_sina(symbol=sym)
            if df is not None and not df.empty:
                c0 = df.columns[0]
                df[c0] = pd.to_datetime(df[c0])
                df = df[df[c0] >= pd.Timestamp("2013-01-01")]
                for _, r in df.iterrows():
                    ds = r[c0].strftime("%Y-%m-%d")
                    row_map[ds] = [ds, round(float(r["close"]), 4)]
        except Exception as e:
            print(f"  [bench_extra] {nm} warn: {str(e)[:60]}", flush=True)
        rows = [row_map[k] for k in sorted(row_map.keys())]
        be_added += max(0, len(rows) - old_n)
        be[nm] = {"name": nm, "rows": rows}
        time.sleep(0.15)
    if be_added > 0:
        atomic_write_json(be_path, be)

    print(f"[indices] index_bars added={ib_added} (max={ib_max}), bench_extra added={be_added}", flush=True)
    return ib_max, ib_added + be_added


def _sina_etf_sym(code):
    return ("sh" if code.startswith(("5", "6")) else "sz") + code


def sync_etfs(valid_a_dates):
    """增量更新 etfs.parquet（含 41 只 ETF + .IXIC 合成 513100）以及真实 513100 ETF 日K。"""
    pq_path = os.path.join(BT, "etfs.parquet")
    et = pd.read_parquet(pq_path)
    et["date"] = pd.to_datetime(et["date"])
    old_max = et["date"].max()

    codes = sorted(c for c in et["code"].unique() if c != "513100")
    last_rows = et[et["code"] != "513100"].sort_values(["code", "date"]).groupby("code", as_index=False).last()
    last_dt_map = dict(zip(last_rows["code"], last_rows["date"]))
    last_cl_map = dict(zip(last_rows["code"], last_rows["close"].astype(float)))

    new_frames = []
    rescale_map = {}
    for code in codes:
        prev_dt = last_dt_map.get(code)
        df = None
        try:
            s = ak.fund_etf_hist_sina(symbol=_sina_etf_sym(code))
            if s is not None and not s.empty:
                df = pd.DataFrame({
                    "date": pd.to_datetime(s["date"]),
                    "open": pd.to_numeric(s["open"], errors="coerce"),
                    "high": pd.to_numeric(s["high"], errors="coerce"),
                    "low": pd.to_numeric(s["low"], errors="coerce"),
                    "close": pd.to_numeric(s["close"], errors="coerce"),
                    "volume": pd.to_numeric(s["volume"], errors="coerce").fillna(0),
                })
        except Exception:
            df = None

        if df is None or df.empty:
            continue
        df = df.dropna(subset=["date", "close"])
        df = df[df["close"] > 0]
        if df.empty or (prev_dt is not None and df["date"].max() <= prev_dt):
            continue

        if prev_dt is not None:
            ov = df[df["date"] == prev_dt]
            if not ov.empty:
                c_new = float(ov["close"].iloc[-1])
                c_old = last_cl_map.get(code, 0.0)
                if c_old > 0 and c_new > 0 and abs(c_new / c_old - 1.0) > 0.005:
                    rescale_map[code] = c_new / c_old
            add_df = df[df["date"] > prev_dt].copy()
        else:
            add_df = df.copy()

        if not add_df.empty:
            add_df["code"] = code
            new_frames.append(add_df)
        time.sleep(0.08)

    if rescale_map:
        for code, factor in rescale_map.items():
            mask = et["code"] == code
            for col in ("open", "high", "low", "close"):
                et.loc[mask, col] = (et.loc[mask, col].astype("float64") * factor).astype("float32")

    added = 0
    if new_frames:
        add_all = pd.concat(new_frames, ignore_index=True)
        for col in ("open", "high", "low", "close", "volume"):
            add_all[col] = add_all[col].astype("float32")
        added = len(add_all)
        et = pd.concat([et, add_all[["code", "date", "open", "high", "low", "close", "volume"]]], ignore_index=True)

    # 同步合成 513100（供 2011~至今 历史回测引擎保持连续）
    try:
        ix = ak.stock_us_daily_sina(symbol=".IXIC")
        if ix is not None and not ix.empty:
            ix["date"] = pd.to_datetime(ix["date"])
            ix = ix[ix["date"] >= pd.Timestamp("2011-01-01")].sort_values("date").reset_index(drop=True)
            base = float(ix["close"].iloc[0])
            for col in ("open", "high", "low", "close"):
                ix[col] = (ix[col].astype("float64") / base).astype("float32")
            ix["volume"] = pd.to_numeric(ix["volume"], errors="coerce").fillna(0).astype("float32")
            ix = ix[ix["date"].dt.strftime("%Y-%m-%d").isin(valid_a_dates)].reset_index(drop=True)
            ix["code"] = "513100"
            ndx_df = ix[["code", "date", "open", "high", "low", "close", "volume"]].copy()
            et = pd.concat([et[et["code"] != "513100"], ndx_df], ignore_index=True)
    except Exception as e:
        print(f"  [etf] .IXIC synth warn: {str(e)[:60]}", flush=True)

    et = et.drop_duplicates(subset=["code", "date"], keep="last").sort_values(["code", "date"]).reset_index(drop=True)
    atomic_write_parquet(pq_path, et)
    new_max = et["date"].max().strftime("%Y-%m-%d")

    # 真实上交所 513100 前复权日K（供模拟盘按真实股价撮合交易）
    real_path = os.path.join(PAPER_DIR, "etf_513100_real.json")
    real_max = ""
    real_df = None
    try:
        em = ak.fund_etf_hist_em(symbol="513100", period="daily", start_date="20130101", end_date="20991231", adjust="qfq")
        if em is not None and len(em) > 500:
            real_df = pd.DataFrame({
                "date": pd.to_datetime(em["日期"]).dt.strftime("%Y-%m-%d"),
                "open": pd.to_numeric(em["开盘"], errors="coerce"),
                "high": pd.to_numeric(em["最高"], errors="coerce"),
                "low": pd.to_numeric(em["最低"], errors="coerce"),
                "close": pd.to_numeric(em["收盘"], errors="coerce"),
                "volume": pd.to_numeric(em["成交量"], errors="coerce").fillna(0),
            }).dropna(subset=["date", "close"])
    except Exception:
        real_df = None

    if real_df is None or real_df.empty:
        try:
            s = ak.fund_etf_hist_sina(symbol="sh513100")
            if s is not None and len(s) > 500:
                real_df = pd.DataFrame({
                    "date": pd.to_datetime(s["date"]).dt.strftime("%Y-%m-%d"),
                    "open": pd.to_numeric(s["open"], errors="coerce"),
                    "high": pd.to_numeric(s["high"], errors="coerce"),
                    "low": pd.to_numeric(s["low"], errors="coerce"),
                    "close": pd.to_numeric(s["close"], errors="coerce"),
                    "volume": pd.to_numeric(s["volume"], errors="coerce").fillna(0),
                }).dropna(subset=["date", "close"])
        except Exception:
            real_df = None

    if real_df is not None and not real_df.empty:
        real_df = real_df[real_df["close"] > 0].drop_duplicates(subset=["date"], keep="last").sort_values("date")
        rows = [
            [r.date, round(float(r.open), 4), round(float(r.high), 4),
             round(float(r.low), 4), round(float(r.close), 4), float(r.volume)]
            for r in real_df.itertuples(index=False)
        ]
        real_max = rows[-1][0]
        atomic_write_json(real_path, {"code": "513100", "name": "纳指ETF", "rows": rows})

    print(
        f"[etfs] added={added}, rescaled={len(rescale_map)}, "
        f"etfs.parquet max={old_max.strftime('%Y-%m-%d')}->{new_max}, real_513100 max={real_max}",
        flush=True,
    )
    return new_max, real_max, added


def sync_all():
    t0 = time.time()
    os.makedirs(PAPER_DIR, exist_ok=True)
    with open(LOCK_PATH, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            st_max, st_added, valid_dates = sync_stocks()
            ind_max, ind_added = sync_industry()
            idx_max, idx_added = sync_indices()
            etf_max, ndx_real_max, etf_added = sync_etfs(valid_dates)
            res = {
                "ok": True,
                "synced_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "stocks_max_date": st_max,
                "industry_max_date": ind_max,
                "index_max_date": idx_max,
                "etfs_max_date": etf_max,
                "ndx_real_max_date": ndx_real_max,
                "added": {
                    "stocks": st_added,
                    "industry": ind_added,
                    "indices": idx_added,
                    "etfs": etf_added,
                },
                "elapsed_sec": round(time.time() - t0, 1),
            }
            atomic_write_json(os.path.join(PAPER_DIR, "last_sync.json"), res)
            print(f"[sync_all] done in {res['elapsed_sec']}s", flush=True)
            return res
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


if __name__ == "__main__":
    print(json.dumps(sync_all(), ensure_ascii=False, indent=2), flush=True)
