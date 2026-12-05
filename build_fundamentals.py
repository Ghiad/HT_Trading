# -*- coding: utf-8 -*-
"""拉取全行业选股前20（620只）的基本面数据，供K线图下方可视化展示。

数据源（全部直连稳定 JSON 接口，无 V8/py_mini_racer 并发崩溃风险）：
  1) 东财 F10 CompanySurvey + BusinessAnalysis：
     - 公司与主营产品简介（ORG_PROFILE）
     - 年报/定期报告主营产品与经营评述（jyps，取自最新年报/中报原文）
     - 历史营业收入构成及毛利率拆分（zygcfx / RPT_F10_FN_MAINOP，含按产品/按行业/按地区）
  2) 东财数据中心 RPT_F10_FINANCE_MAINFINADATA（回退 ZYZBAjaxNew）：
     - 近12年年度营业总收入、归母净利润、毛利率、加权ROE + 最新报告期业绩
  3) 东财 F10 BonusFinancing(lnfhrz) + RPT_SHAREBONUS_DET：
     - 历年实际现金分红总金额（亿元，含中期/特别分红）及分红方案明细
  4) 腾讯行情 qt.gtimg.cn：
     - 批量获取 PE(TTM/动态)、PB、总市值（亿元）

用法：
  python build_fundamentals.py                 # 更新全部选股标的
  python build_fundamentals.py --only 000683,600519 --dry-run  # 抽样测试

输出：HT_Trading_System_data/fundamentals.js -> window.HT_FUNDAMENTALS
"""
import os
import re
import json
import time
import random
import argparse
import threading
import warnings
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

warnings.filterwarnings("ignore")

from config import ROOT

DATA = os.path.join(ROOT, "HT_Trading_System_data")
ALL_SCREEN = os.path.join(DATA, "all_screen.js")
OUT = os.path.join(DATA, "fundamentals.js")
SHARD_DIR = os.path.join(DATA, "fundamentals")

WORKERS = 8
MAX_YEARS = 12          # 核心财务 & 分红折线图展示近 12 年
MAX_SEG_ANNUAL = 8      # 营收构成历史展示近 8 个年报（外加最新中报）
MAX_SEG_ITEMS = 10      # 每个维度最多保留前 10 个核心业务/产品
MAX_REVIEW_CHARS = 1200 # 定期报告主营产品介绍最大保留字数
MAX_PROFILE_CHARS = 500 # 公司简介最大保留字数

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://emweb.securities.eastmoney.com/",
}

_tls = threading.local()


def get_session():
    s = getattr(_tls, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(HEADERS)
        _tls.session = s
    return s


def em_sec(code):
    """6位A股代码 -> 东财市场前缀代码（SH/SZ/BJ）。"""
    c = str(code).zfill(6)
    if c.startswith(("6", "90")):
        return "SH" + c
    if c.startswith(("0", "3")):
        return "SZ" + c
    return "BJ" + c


def qt_sym(code):
    return em_sec(code).lower()


def safe_float(x):
    if x is None or x == "" or x == "--":
        return None
    try:
        v = float(x)
        return v if v == v and abs(v) != float("inf") else None
    except Exception:
        return None


def r2(v):
    return None if v is None else round(v, 2)


def clean_text(text):
    if not text:
        return ""
    s = str(text).replace("\r", "\n")
    s = re.sub(r"[ \t\u3000]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def trim_review(text, max_chars=MAX_REVIEW_CHARS):
    """提取定期报告主营业务/产品介绍，尽量按句号截断并保持完整语义。"""
    s = clean_text(text)
    if not s:
        return ""
    if len(s) <= max_chars:
        return s
    cut = s[:max_chars]
    for sep in ("。", "\n", "；", ";"):
        pos = cut.rfind(sep)
        if pos >= int(max_chars * 0.65):
            return cut[: pos + 1].strip()
    return cut.strip() + "…"


def http_json(url, params=None, retries=3, timeout=10):
    s = get_session()
    for i in range(retries):
        try:
            resp = s.get(url, params=params, timeout=timeout)
            if resp.status_code == 200 and resp.text:
                return resp.json()
        except Exception:
            pass
        if i < retries - 1:
            time.sleep(0.25 * (i + 1) + random.uniform(0, 0.25))
    return None


def fetch_valuations(codes):
    """通过腾讯行情接口批量获取 PE(TTM/动)、PB、总市值（亿元）。"""
    val_map = {}
    s = requests.Session()
    s.headers.update({"User-Agent": HEADERS["User-Agent"]})
    batch_size = 60
    for idx in range(0, len(codes), batch_size):
        chunk = codes[idx : idx + batch_size]
        q = ",".join(qt_sym(c) for c in chunk)
        try:
            resp = s.get(f"https://qt.gtimg.cn/q={q}", timeout=10)
            if resp.status_code != 200:
                continue
            for line in resp.text.strip().splitlines():
                parts = line.split("~")
                if len(parts) < 47:
                    continue
                c = str(parts[2]).zfill(6)
                pe_dyn = safe_float(parts[39])
                mcap = safe_float(parts[45])
                pb = safe_float(parts[46])
                pe_ttm = safe_float(parts[52]) if len(parts) > 52 else None
                pe = pe_ttm if pe_ttm is not None else pe_dyn
                val_map[c] = {
                    "pe": r2(pe),
                    "pb": r2(pb),
                    "mcap": r2(mcap),
                }
        except Exception:
            continue
    return val_map


def parse_segments(rows):
    """将主营构成明细整理为按产品 / 按行业 / 按地区的多年度结构。"""
    if not rows:
        return None
    type_map = {"2": "byProduct", "1": "byIndustry", "3": "byRegion"}
    grouped = {k: defaultdict(list) for k in type_map.values()}

    for r in rows:
        t = str(r.get("MAINOP_TYPE") or "")
        dim = type_map.get(t)
        if not dim:
            continue
        rd = str(r.get("REPORT_DATE") or "")[:10]
        if len(rd) != 10:
            continue
        mmdd = rd[5:]
        if mmdd == "12-31":
            period = rd[:4]
        elif mmdd == "06-30":
            period = rd[:4] + "H1"
        else:
            continue
        name = clean_text(r.get("ITEM_NAME"))
        if not name:
            continue
        if any(bad in name for bad in ("内部抵销", "内部抵消", "分部间抵销", "分部间抵消", "合并抵销", "合计")):
            continue
        inc = safe_float(r.get("MAIN_BUSINESS_INCOME"))
        if inc is None or inc <= 0:
            continue
        cost = safe_float(r.get("MAIN_BUSINESS_COST"))
        ratio = safe_float(r.get("MBI_RATIO"))
        gm = safe_float(r.get("GROSS_RPOFIT_RATIO"))
        grouped[dim][period].append({
            "name": name,
            "rev": round(inc / 1e8, 2),
            "cost": round(cost / 1e8, 2) if cost is not None and cost >= 0 else None,
            "ratio": round(ratio * 100, 1) if ratio is not None else None,
            "gm": round(gm * 100, 1) if gm is not None else None,
        })

    out = {}
    for dim, pmap in grouped.items():
        if not pmap:
            continue
        annual_p = sorted([p for p in pmap.keys() if not p.endswith("H1")])[-MAX_SEG_ANNUAL:]
        h1_p = sorted([p for p in pmap.keys() if p.endswith("H1")])
        periods = list(annual_p)
        if h1_p:
            latest_h1 = h1_p[-1]
            if not annual_p or latest_h1[:4] > annual_p[-1]:
                periods.append(latest_h1)
        if not periods:
            continue

        ref_p = annual_p[-1] if annual_p else periods[-1]
        ref_rank = {}
        hist_sum = defaultdict(float)
        by_period_item = {}
        for p in periods:
            dedup = {}
            for it in pmap[p]:
                nm = it["name"]
                if nm not in dedup or it["rev"] > dedup[nm]["rev"]:
                    dedup[nm] = it
            by_period_item[p] = dedup
            for nm, it in dedup.items():
                hist_sum[nm] += it["rev"]
                if p == ref_p:
                    ref_rank[nm] = it["rev"]

        def sort_key(nm):
            is_other = 1 if (nm in ("其他", "其他(补充)", "其他业务", "其他业务收入")) else 0
            return (is_other, -(ref_rank.get(nm, 0.0)), -hist_sum[nm])

        chosen = sorted(hist_sum.keys(), key=sort_key)[:MAX_SEG_ITEMS]
        items = []
        for nm in chosen:
            revs, costs, ratios, gms = [], [], [], []
            for p in periods:
                it = by_period_item[p].get(nm)
                revs.append(it["rev"] if it else None)
                costs.append(it["cost"] if it else None)
                ratios.append(it["ratio"] if it else None)
                gms.append(it["gm"] if it else None)
            if any(v is not None for v in revs):
                items.append({
                    "name": nm,
                    "rev": revs,
                    "cost": costs,
                    "ratio": ratios,
                    "gm": gms,
                })
        if items:
            out[dim] = {"periods": periods, "items": items}
    return out if out else None


def fetch_one(code):
    code = str(code).zfill(6)
    sec = em_sec(code)
    out = {"code": code}

    # 1) 公司概况（主营简介 + 行业）
    cs = http_json(
        "https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax",
        params={"code": sec},
    )
    if cs and cs.get("jbzl"):
        jb = cs["jbzl"][0]
        prof = trim_review(jb.get("ORG_PROFILE"), MAX_PROFILE_CHARS)
        if prof:
            out["main"] = prof
        ind_str = clean_text(jb.get("INDUSTRYCSRC1"))
        if ind_str:
            out["industry"] = ind_str

    # 2) 经营分析：定期报告主营产品介绍(jyps) + 主营构成(zygcfx)
    ba = http_json(
        "https://emweb.securities.eastmoney.com/PC_HSF10/BusinessAnalysis/PageAjax",
        params={"code": sec},
    )
    zygcfx_rows = []
    if ba:
        if not out.get("main") and ba.get("zyfw"):
            out["main"] = trim_review(ba["zyfw"][0].get("BUSINESS_SCOPE"), MAX_PROFILE_CHARS)
        if ba.get("jyps"):
            j0 = ba["jyps"][0]
            rd = str(j0.get("REPORT_DATE") or "")[:10]
            rev_txt = trim_review(j0.get("BUSINESS_REVIEW"), MAX_REVIEW_CHARS)
            if rev_txt:
                out["reviewDate"] = rd
                out["review"] = rev_txt
        zygcfx_rows = ba.get("zygcfx") or []

    # 如 zygcfx 返回的年报期数不足 6 年，再用数据中心全量接口补齐更长历史
    ann_in_ba = {
        str(r.get("REPORT_DATE") or "")[:4]
        for r in zygcfx_rows
        if str(r.get("REPORT_DATE") or "")[5:10] == "12-31"
    }
    if len(ann_in_ba) < 6:
        dc_op = http_json(
            "https://datacenter-web.eastmoney.com/api/data/v1/get",
            params={
                "reportName": "RPT_F10_FN_MAINOP",
                "columns": "REPORT_DATE,MAINOP_TYPE,ITEM_NAME,MAIN_BUSINESS_INCOME,MBI_RATIO,MAIN_BUSINESS_COST,GROSS_RPOFIT_RATIO,RANK",
                "filter": f'(SECURITY_CODE="{code}")',
                "pageSize": 400,
                "sortColumns": "REPORT_DATE,RANK",
                "sortTypes": "-1,1",
            },
        )
        dc_rows = ((dc_op or {}).get("result") or {}).get("data") or []
        if len(dc_rows) > len(zygcfx_rows):
            zygcfx_rows = dc_rows

    segs = parse_segments(zygcfx_rows)
    if segs:
        out["segments"] = segs

    # 3) 核心财务指标：近 12 年年报 + 最新报告期
    fin_ann = http_json(
        "https://datacenter-web.eastmoney.com/api/data/v1/get",
        params={
            "reportName": "RPT_F10_FINANCE_MAINFINADATA",
            "columns": "REPORT_DATE,REPORT_TYPE,TOTALOPERATEREVE,PARENTNETPROFIT,XSMLL,ROEJQ",
            "filter": f'(SECURITY_CODE="{code}")(REPORT_TYPE="年报")',
            "pageSize": MAX_YEARS,
            "sortColumns": "REPORT_DATE",
            "sortTypes": "-1",
        },
    )
    ann_rows = ((fin_ann or {}).get("result") or {}).get("data") or []

    if not ann_rows:
        zy = http_json(
            "https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew",
            params={"type": 1, "code": sec},
        )
        ann_rows = (zy or {}).get("data") or []

    year_map = {}
    for r in ann_rows:
        rd = str(r.get("REPORT_DATE") or "")[:10]
        if len(rd) < 4:
            continue
        y = rd[:4]
        rev = safe_float(r.get("TOTALOPERATEREVE"))
        np_ = safe_float(r.get("PARENTNETPROFIT"))
        gm = safe_float(r.get("XSMLL"))
        roe = safe_float(r.get("ROEJQ"))
        item = {"y": y}
        if rev is not None:
            item["rev"] = round(rev / 1e8, 2)
        if np_ is not None:
            item["np"] = round(np_ / 1e8, 2)
        if gm is not None:
            item["gm"] = round(gm, 2)
        if roe is not None:
            item["roe"] = round(roe, 2)
        if len(item) > 1:
            year_map[y] = item

    # 最新报告期（含季报/中报）
    fin_lat = http_json(
        "https://datacenter-web.eastmoney.com/api/data/v1/get",
        params={
            "reportName": "RPT_F10_FINANCE_MAINFINADATA",
            "columns": "REPORT_DATE,REPORT_TYPE,TOTALOPERATEREVE,PARENTNETPROFIT,XSMLL,ROEJQ",
            "filter": f'(SECURITY_CODE="{code}")',
            "pageSize": 1,
            "sortColumns": "REPORT_DATE",
            "sortTypes": "-1",
        },
    )
    lat_rows = ((fin_lat or {}).get("result") or {}).get("data") or []
    if lat_rows:
        lr = lat_rows[0]
        rd = str(lr.get("REPORT_DATE") or "")[:10]
        rt = str(lr.get("REPORT_TYPE") or "")
        out["latestPeriod"] = f"{rd[:4]}{rt}" if (rd and rt) else rd
        lrev = safe_float(lr.get("TOTALOPERATEREVE"))
        lnp = safe_float(lr.get("PARENTNETPROFIT"))
        if lrev is not None:
            out["latestRev"] = round(lrev / 1e8, 2)
        if lnp is not None:
            out["latestNp"] = round(lnp / 1e8, 2)

    # 4) 历年现金分红总金额（亿元）+ 分红明细
    bf = http_json(
        "https://emweb.securities.eastmoney.com/PC_HSF10/BonusFinancing/PageAjax",
        params={"code": sec},
    )
    official_div = {}
    if bf and bf.get("lnfhrz"):
        for r in bf["lnfhrz"]:
            sy = str(r.get("STATISTICS_YEAR") or "").strip()
            td = safe_float(r.get("TOTAL_DIVIDEND"))
            if sy and td is not None:
                official_div[sy] = round(td / 1e8, 4)

    sb = http_json(
        "https://datacenter-web.eastmoney.com/api/data/v1/get",
        params={
            "reportName": "RPT_SHAREBONUS_DET",
            "columns": "REPORT_DATE,ASSIGN_PROGRESS,IMPL_PLAN_PROFILE,PRETAX_BONUS_RMB,TOTAL_SHARES",
            "filter": f'(SECURITY_CODE="{code}")',
            "pageSize": 40,
            "sortColumns": "REPORT_DATE",
            "sortTypes": "-1",
        },
    )
    sb_rows = ((sb or {}).get("result") or {}).get("data") or []
    calc_div_by_year = defaultdict(float)
    plan_by_year = defaultdict(list)
    div_events = []

    for r in sb_rows:
        rd = str(r.get("REPORT_DATE") or "")[:10]
        if len(rd) < 4:
            continue
        y = rd[:4]
        prog = clean_text(r.get("ASSIGN_PROGRESS"))
        plan = clean_text(r.get("IMPL_PLAN_PROFILE"))
        b10 = safe_float(r.get("PRETAX_BONUS_RMB"))
        shares = safe_float(r.get("TOTAL_SHARES"))
        if b10 is None or b10 <= 0:
            continue
        amt = round(b10 / 10.0 * shares / 1e8, 4) if (shares and shares > 0) else None
        if amt is not None and amt > 0:
            calc_div_by_year[y] += amt
        short_plan = re.sub(r"\(.*?\)", "", plan).strip() if plan else f"10派{b10:g}元"
        if short_plan:
            plan_by_year[y].append(short_plan)
        div_events.append({
            "report": rd,
            "y": y,
            "plan": short_plan,
            "amt": amt,
            "prog": prog,
        })

    # 合并分红金额到年度序列（与财务年度对齐，近 MAX_YEARS 年）
    sorted_years = sorted(year_map.keys())[-MAX_YEARS:]
    years = []
    for y in sorted_years:
        item = year_map[y]
        if y in official_div and (official_div[y] > 0 or y not in calc_div_by_year):
            div_amt = official_div[y]
        elif y in calc_div_by_year:
            div_amt = round(calc_div_by_year[y], 4)
        else:
            div_amt = 0.0
        item["div"] = div_amt
        if y in plan_by_year:
            item["divPlan"] = " / ".join(plan_by_year[y][:2])
        years.append(item)
    out["years"] = years

    latest_div_year = None
    for it in reversed(years):
        if (it.get("div") or 0) > 0:
            latest_div_year = {
                "y": it["y"],
                "amt": it["div"],
                "plan": it.get("divPlan") or "",
            }
            break
    if latest_div_year:
        out["divLatest"] = latest_div_year
    elif div_events:
        e0 = div_events[0]
        if e0.get("amt"):
            out["divLatest"] = {"y": e0["report"][:7], "amt": e0["amt"], "plan": e0["plan"]}

    if div_events:
        out["dividends"] = list(reversed(div_events[:12]))

    return code, out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", default="", help="逗号分隔的股票代码（用于测试）")
    parser.add_argument("--dry-run", action="store_true", help="仅打印抽样结果，不覆盖 fundamentals.js")
    args = parser.parse_args()

    if args.only:
        codes = [c.strip().zfill(6) for c in args.only.split(",") if c.strip()]
    else:
        with open(ALL_SCREEN, "r", encoding="utf-8") as f:
            data = json.loads(re.search(r"window\.HT_ALL_SCREEN=(.*);\s*$", f.read(), re.S).group(1))
        codes = []
        seen = set()
        for ind in data["industries"]:
            for it in ind["items"]:
                c = str(it["code"]).zfill(6)
                if c not in seen:
                    seen.add(c)
                    codes.append(c)

    t0 = time.time()
    val_map = fetch_valuations(codes)
    print(f"估值快照完成：{len(val_map)}/{len(codes)} 只（{time.time()-t0:.1f}s）", flush=True)

    result = {}
    stats = {"main": 0, "review": 0, "years": 0, "segments": 0, "div": 0}
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        futs = {ex.submit(fetch_one, c): c for c in codes}
        done = 0
        for fu in as_completed(futs):
            done += 1
            try:
                code, d = fu.result()
                v = val_map.get(code)
                if v:
                    if v.get("pe") is not None:
                        d["pe"] = v["pe"]
                    if v.get("pb") is not None:
                        d["pb"] = v["pb"]
                    if v.get("mcap") is not None:
                        d["mcap"] = v["mcap"]
                result[code] = d
                if d.get("main"):
                    stats["main"] += 1
                if d.get("review"):
                    stats["review"] += 1
                if d.get("years"):
                    stats["years"] += 1
                if d.get("segments"):
                    stats["segments"] += 1
                if d.get("divLatest"):
                    stats["div"] += 1
            except Exception:
                pass
            if done % 60 == 0 or done == len(codes):
                m_cnt, r_cnt, y_cnt, s_cnt, d_cnt = (
                    stats["main"], stats["review"], stats["years"], stats["segments"], stats["div"]
                )
                print(
                    f"  已处理 {done}/{len(codes)}，用时{time.time()-t0:.0f}s "
                    f"(主营{m_cnt} 评述{r_cnt} 财报{y_cnt} 拆分{s_cnt} 分红{d_cnt})",
                    flush=True,
                )

    if args.dry_run:
        for c in codes[:3]:
            print(f"\n=== DRY RUN {c} ===")
            print(json.dumps(result.get(c), ensure_ascii=False, indent=2)[:2400])
        return

    payload = {
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "unit": "yi",
        "source": "东财F10 / 定期报告 / 腾讯行情",
        "data": result,
    }
    tmp = OUT + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("window.HT_FUNDAMENTALS=" + json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + ";")
    os.replace(tmp, OUT)

    # 同步生成按个股拆分的轻量化分片（单文件 ~10KB），前端按需秒开
    os.makedirs(SHARD_DIR, exist_ok=True)
    meta = {"generatedAt": payload["generatedAt"], "unit": payload["unit"], "source": payload["source"]}
    for c, item in result.items():
        sp = os.path.join(SHARD_DIR, f"{c}.js")
        sp_tmp = sp + ".tmp"
        shard_obj = {"meta": meta, "item": item}
        with open(sp_tmp, "w", encoding="utf-8") as sf:
            sf.write(
                "window.HT_FUND_ITEMS=window.HT_FUND_ITEMS||{};"
                f'window.HT_FUND_ITEMS["{c}"]='
                + json.dumps(shard_obj, ensure_ascii=False, separators=(",", ":"))
                + ";"
            )
        os.replace(sp_tmp, sp)

    print(
        f"完成：{len(result)}/{len(codes)} 只，用时{time.time()-t0:.1f}s，"
        f"汇总文件 {os.path.getsize(OUT)/1024:.0f}KB，已写入 {len(result)} 个单股分片",
        flush=True,
    )


if __name__ == "__main__":
    main()
