# -*- coding: utf-8 -*-
"""HT 交易系统轻量后端 API 服务（支持全市场 A 股搜索与实时按需分析）。

提供接口（通过 Caddy /api/* 反向代理到 127.0.0.1:8001）：
  - GET /api/health
  - GET /api/stock/search?q=<代码/简称/拼音>
  - GET /api/stock/analyze?code=<6位代码>[&name=<简称>][&refresh=1]
  - GET /api/stock/bars30?code=<6位代码>
  - GET /api/history/score?type=<asset|stock>&code=<代码>[&days=500][&refresh=1]
  - GET /api/paper/status
  - GET /api/paper/sync_status
  - POST /api/paper/reset
  - POST /api/paper/sync

完全复用现有评分口径（stock_algo.py）与基本面抓取（build_fundamentals.py），
零额外 Web 框架依赖，带内存 + 磁盘短时缓存，不影响现有静态站与定时任务。
"""
import os
import re
import sys
import json
import time
import signal
import argparse
import threading
import warnings
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote

import pandas as pd
import requests
import akshare as ak

warnings.filterwarnings("ignore")

TOOL_DIR = os.path.dirname(os.path.abspath(__file__))
if TOOL_DIR not in sys.path:
    sys.path.insert(0, TOOL_DIR)

from config import ROOT
import stock_algo as sa
import build_fundamentals as bf
import score_history as sh

DATA_DIR = os.path.join(ROOT, "HT_Trading_System_data")
ALL_SCREEN_PATH = os.path.join(DATA_DIR, "all_screen.js")
ONDEMAND_DIR = os.path.join(DATA_DIR, "ondemand")
CATALOG_PATH = os.path.join(ONDEMAND_DIR, "stock_catalog.json")

ANALYZE_CACHE_TTL = 1800   # 单股实时分析缓存 30 分钟
BARS30_CACHE_TTL = 900     # 30 分钟 K 线缓存 15 分钟
HIST_CACHE_TTL = 1800      # 历史评分回放缓存 30 分钟
CATALOG_TTL = 86400        # 全市场股票清单缓存 24 小时
MAX_DISK_CACHE = 300       # 磁盘最多保留 300 个按需分析缓存
HISTORY_START = "20050101" # 长历史日K起始（覆盖20年，兼顾速度与历史完整性）

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

_mem_analyze = {}          # code -> (ts, payload)
_mem_bars30 = {}           # code -> (ts, rows)
_mem_hist = {}             # "type|code|days" -> (ts, payload)
_code_locks = defaultdict(threading.Lock)
_hist_locks = defaultdict(threading.Lock)
_catalog_lock = threading.Lock()
_catalog_list = []         # [{"code": "000001", "name": "平安银行", "market": "sz"}, ...]
_catalog_map = {}          # code -> name
_catalog_ts = 0.0
_top20_map = {}            # code -> {"industry": ..., "rank": ...}
_top20_mtime = 0.0


def log(msg):
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}", flush=True)


def market_prefix(code):
    c = str(code).zfill(6)
    if c.startswith(("6", "90")):
        return "sh"
    if c.startswith(("0", "3")):
        return "sz"
    return "bj"


def is_valid_a_share(code):
    if not re.fullmatch(r"\d{6}", str(code)):
        return False
    return str(code).startswith(("60", "68", "00", "30", "43", "83", "87", "88", "92"))


def load_top20_map():
    """读取 all_screen.js 中已预生成的 620 只行业前 20 映射。"""
    global _top20_map, _top20_mtime
    try:
        mt = os.path.getmtime(ALL_SCREEN_PATH)
        if mt == _top20_mtime and _top20_map:
            return _top20_map
        with open(ALL_SCREEN_PATH, "r", encoding="utf-8") as f:
            raw = f.read()
        m = re.search(r"window\.HT_ALL_SCREEN=(.*);\s*$", raw, re.S)
        if not m:
            return _top20_map
        data = json.loads(m.group(1))
        mp = {}
        for ind in data.get("industries", []):
            iname = ind.get("name", "")
            icode = ind.get("code", "")
            for it in ind.get("items", []):
                mp[str(it["code"]).zfill(6)] = {
                    "industry": iname,
                    "industryCode": icode,
                    "rank": it.get("rank"),
                    "name": it.get("name", ""),
                }
        _top20_map = mp
        _top20_mtime = mt
    except Exception:
        pass
    return _top20_map


def _load_catalog_from_disk():
    global _catalog_list, _catalog_map, _catalog_ts
    if not os.path.exists(CATALOG_PATH):
        return False
    try:
        with open(CATALOG_PATH, "r", encoding="utf-8") as f:
            obj = json.load(f)
        items = obj.get("items") or []
        if items:
            _catalog_list = items
            _catalog_map = {x["code"]: x["name"] for x in items}
            _catalog_ts = float(obj.get("ts") or 0.0)
            return True
    except Exception:
        pass
    return False


def refresh_catalog_async(force=False):
    def _worker():
        global _catalog_list, _catalog_map, _catalog_ts
        with _catalog_lock:
            if not force and _catalog_list and (time.time() - _catalog_ts) < CATALOG_TTL:
                return
            try:
                t0 = time.time()
                df = ak.stock_info_a_code_name()
                if df is None or df.empty:
                    return
                items = []
                for _, r in df.iterrows():
                    c = str(r.get("code") or "").strip().zfill(6)
                    nm = re.sub(r"\s+", "", str(r.get("name") or "")).strip()
                    if is_valid_a_share(c) and nm:
                        items.append({"code": c, "name": nm, "market": market_prefix(c)})
                if items:
                    os.makedirs(ONDEMAND_DIR, exist_ok=True)
                    tmp = CATALOG_PATH + ".tmp"
                    now = time.time()
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump({"ts": now, "items": items}, f, ensure_ascii=False, separators=(",", ":"))
                    os.replace(tmp, CATALOG_PATH)
                    _catalog_list = items
                    _catalog_map = {x["code"]: x["name"] for x in items}
                    _catalog_ts = now
                    log(f"股票清单刷新完成：{len(items)} 只（{time.time()-t0:.1f}s）")
            except Exception as e:
                log(f"股票清单刷新失败：{e}")

    threading.Thread(target=_worker, daemon=True).start()


def search_stocks(query, limit=12):
    q = (query or "").strip()
    if not q:
        return []
    top20 = load_top20_map()
    results = []
    seen = set()

    # 1) 优先调用腾讯智能联想接口（支持代码 / 中文简称 / 全拼 / 首字母，实测 ~150ms）
    try:
        url = f"https://smartbox.gtimg.cn/s3/?v=2&q={quote(q)}&t=gp"
        resp = requests.get(url, headers={"User-Agent": UA}, timeout=4)
        if resp.status_code == 200 and resp.text:
            m = re.search(r'v_hint="([^"]*)"', resp.text)
            raw = m.group(1) if m else ""
            if raw and raw != "N":
                for entry in raw.split("^"):
                    parts = entry.split("~")
                    if len(parts) < 5:
                        continue
                    mkt, code, name_raw, pinyin, stype = parts[:5]
                    if mkt not in ("sh", "sz", "bj"):
                        continue
                    if not (stype.startswith("GP-A") or stype == "GP"):
                        continue
                    if not is_valid_a_share(code):
                        continue
                    try:
                        name = name_raw.encode("utf-8").decode("unicode_escape")
                    except Exception:
                        name = name_raw
                    name = re.sub(r"\s+", "", name).strip()
                    if code in seen:
                        continue
                    seen.add(code)
                    tinfo = top20.get(code)
                    results.append({
                        "code": code,
                        "name": name,
                        "market": mkt.upper(),
                        "pinyin": pinyin,
                        "inTop20": bool(tinfo),
                        "industry": tinfo["industry"] if tinfo else "",
                        "rank": tinfo["rank"] if tinfo else None,
                    })
                    if len(results) >= limit:
                        break
    except Exception:
        pass

    # 2) 本地全市场清单补齐 / 离线兜底
    if len(results) < limit and _catalog_list:
        ql = q.lower()
        exact = []
        prefix = []
        substr = []
        for item in _catalog_list:
            c, nm = item["code"], item["name"]
            if c in seen:
                continue
            if c == ql or nm.lower() == ql:
                exact.append(item)
            elif c.startswith(ql) or nm.lower().startswith(ql):
                prefix.append(item)
            elif ql in c or ql in nm.lower():
                substr.append(item)
        for item in exact + prefix + substr:
            c = item["code"]
            if c in seen:
                continue
            seen.add(c)
            tinfo = top20.get(c)
            results.append({
                "code": c,
                "name": item["name"],
                "market": item["market"].upper(),
                "pinyin": "",
                "inTop20": bool(tinfo),
                "industry": tinfo["industry"] if tinfo else "",
                "rank": tinfo["rank"] if tinfo else None,
            })
            if len(results) >= limit:
                break

    # 定期在后台刷新过期清单
    if (time.time() - _catalog_ts) > CATALOG_TTL:
        refresh_catalog_async(force=False)

    return results


def resolve_stock_name(code, hint_name=""):
    if hint_name and hint_name.strip():
        return re.sub(r"\s+", "", hint_name).strip()
    top20 = load_top20_map()
    if code in top20 and top20[code].get("name"):
        return top20[code]["name"]
    if code in _catalog_map:
        return _catalog_map[code]
    try:
        sym = market_prefix(code) + code
        r = requests.get(f"https://qt.gtimg.cn/q={sym}", headers={"User-Agent": UA}, timeout=4)
        if r.status_code == 200 and "~" in r.text:
            parts = r.text.split("~")
            if len(parts) > 2 and parts[1].strip():
                return re.sub(r"\s+", "", parts[1]).strip()
    except Exception:
        pass
    return code


def fetch_daily_qfq(code):
    """拉取单只股票长历史前复权日K（新浪接口，约 0.45s）。"""
    sym = market_prefix(code) + code
    end = date.today().strftime("%Y%m%d")
    df = None
    for start in (HISTORY_START, "20150101"):
        for attempt in range(2):
            try:
                tmp = ak.stock_zh_a_daily_sina(symbol=sym, start_date=start, end_date=end, adjust="qfq")
                if tmp is not None and not tmp.empty:
                    df = tmp
                    break
            except Exception:
                time.sleep(0.4)
        if df is not None and not df.empty:
            break
    if df is None or df.empty:
        return []

    bars_dict = []
    bars_compact = []
    seen_dates = set()
    for _, r in df.iterrows():
        try:
            d = pd.to_datetime(r["date"]).strftime("%Y-%m-%d")
            if d in seen_dates:
                continue
            o = float(r["open"])
            h = float(r["high"])
            l = float(r["low"])
            c = float(r["close"])
            if any(v != v for v in (o, h, l, c)):
                continue
            v = 0 if pd.isna(r.get("volume")) else int(float(r["volume"]))
            seen_dates.add(d)
            bars_dict.append({"date": d, "open": o, "high": h, "low": l, "close": c, "volume": float(v)})
            bars_compact.append([d, round(o, 2), round(h, 2), round(l, 2), round(c, 2), v])
        except Exception:
            continue
    return bars_dict, bars_compact


def fetch_bars30_ondemand(code):
    now = time.time()
    cached = _mem_bars30.get(code)
    if cached and (now - cached[0]) < BARS30_CACHE_TTL:
        return cached[1], True

    sym = market_prefix(code) + code
    rows = []
    for attempt in range(2):
        try:
            df = ak.stock_zh_a_hist_min_sina(symbol=sym, period="30")
            if df is not None and not df.empty:
                for _, r in df.iterrows():
                    try:
                        t = str(r["day"]).strip()
                        o = round(float(r["open"]), 2)
                        h = round(float(r["high"]), 2)
                        l = round(float(r["low"]), 2)
                        c = round(float(r["close"]), 2)
                        v = int(float(r["volume"])) if r.get("volume") == r.get("volume") else 0
                        rows.append([t, o, h, l, c, v])
                    except Exception:
                        continue
                break
        except Exception:
            time.sleep(0.4)
    if rows:
        rows = rows[-1000:]
        _mem_bars30[code] = (now, rows)
    return rows, False


def _prune_disk_cache():
    try:
        files = [
            os.path.join(ONDEMAND_DIR, fn)
            for fn in os.listdir(ONDEMAND_DIR)
            if fn.endswith(".json") and fn != "stock_catalog.json"
        ]
        if len(files) <= MAX_DISK_CACHE:
            return
        files.sort(key=lambda p: os.path.getmtime(p))
        for p in files[: len(files) - MAX_DISK_CACHE]:
            try:
                os.remove(p)
            except OSError:
                pass
    except Exception:
        pass


def analyze_stock(code, hint_name="", force_refresh=False):
    code = str(code).strip().zfill(6)
    if not is_valid_a_share(code):
        raise ValueError(f"无效的 A 股代码：{code}")

    disk_path = os.path.join(ONDEMAND_DIR, f"{code}.json")
    now = time.time()

    if not force_refresh:
        mem = _mem_analyze.get(code)
        if mem and (now - mem[0]) < ANALYZE_CACHE_TTL:
            out = dict(mem[1])
            out["cached"] = True
            return out
        if os.path.exists(disk_path):
            try:
                if (now - os.path.getmtime(disk_path)) < ANALYZE_CACHE_TTL:
                    with open(disk_path, "r", encoding="utf-8") as f:
                        obj = json.load(f)
                    _mem_analyze[code] = (os.path.getmtime(disk_path), obj)
                    obj["cached"] = True
                    return obj
            except Exception:
                pass

    with _code_locks[code]:
        # 二次检查缓存（避免并发穿透）
        if not force_refresh:
            mem = _mem_analyze.get(code)
            if mem and (time.time() - mem[0]) < ANALYZE_CACHE_TTL:
                out = dict(mem[1])
                out["cached"] = True
                return out

        t0 = time.time()

        def task_kline():
            return fetch_daily_qfq(code)

        def task_fund():
            vals = bf.fetch_valuations([code])
            _, fdict = bf.fetch_one(code)
            v = vals.get(code)
            if v:
                for k in ("pe", "pb", "mcap"):
                    if v.get(k) is not None:
                        fdict[k] = v[k]
            return fdict

        with ThreadPoolExecutor(max_workers=2) as ex:
            fk = ex.submit(task_kline)
            ff = ex.submit(task_fund)
            kres = fk.result()
            fdict = ff.result()

        if not kres or not kres[0]:
            raise RuntimeError(f"未能获取到 {code} 的历史日K数据，请检查代码是否为有效 A 股")

        bars_dict, bars_compact = kres
        name = resolve_stock_name(code, hint_name)
        top20 = load_top20_map().get(code)
        scored = sa.score_stock(bars_dict)

        last_bar = bars_compact[-1]
        if scored:
            stock_obj = {
                "rank": top20["rank"] if top20 else None,
                "code": code,
                "name": name,
                "industry": (top20["industry"] if top20 else "") or fdict.get("industry", ""),
                "inTop20": bool(top20),
                "dailyScore": scored["dailyScore"],
                "weeklyScore": scored["weeklyScore"],
                "rankScore": scored["rankScore"],
                "justStarted": scored["justStarted"],
                "strictMatch": scored["strictMatch"],
                "substitute": False,
                "reason": scored["reason"],
                "close": round(scored["close"], 2),
                "lastDate": scored["lastDate"],
                "barCount": len(bars_compact),
                "bars": bars_compact,
                "onDemand": True,
            }
        else:
            stock_obj = {
                "rank": top20["rank"] if top20 else None,
                "code": code,
                "name": name,
                "industry": (top20["industry"] if top20 else "") or fdict.get("industry", ""),
                "inTop20": bool(top20),
                "dailyScore": None,
                "weeklyScore": None,
                "rankScore": None,
                "justStarted": False,
                "strictMatch": False,
                "substitute": False,
                "reason": f"有效日K仅 {len(bars_compact)} 根（完整周线/日线评分需≥121根），仍可查看K线与基本面",
                "close": last_bar[4],
                "lastDate": last_bar[0],
                "barCount": len(bars_compact),
                "bars": bars_compact,
                "onDemand": True,
            }

        gen_at = time.strftime("%Y-%m-%d %H:%M:%S")
        elapsed_ms = int((time.time() - t0) * 1000)
        payload = {
            "ok": True,
            "cached": False,
            "elapsedMs": elapsed_ms,
            "generatedAt": gen_at,
            "stock": stock_obj,
            "fundamentals": {
                "meta": {
                    "generatedAt": gen_at,
                    "unit": "yi",
                    "source": "东财F10 / 定期报告 / 腾讯行情（实时生成）",
                },
                "item": fdict,
            },
        }

        _mem_analyze[code] = (time.time(), payload)
        try:
            os.makedirs(ONDEMAND_DIR, exist_ok=True)
            tmp = disk_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, disk_path)
            _prune_disk_cache()
        except Exception:
            pass

        log(f"实时分析完成：{code} {name}（{len(bars_compact)}根K线，耗时{elapsed_ms}ms）")
        return payload


def get_score_history(kind, code, days=500, force_refresh=False):
    kind = str(kind or "").strip().lower()
    if kind not in ("asset", "stock"):
        raise ValueError("参数 type 必须为 asset 或 stock")
    code = str(code or "").strip()
    if not code:
        raise ValueError("缺少标的代码参数 code")
    if kind == "stock":
        code = code.zfill(6)
        if not is_valid_a_share(code):
            raise ValueError(f"无效的 A 股代码：{code}")
    days = max(120, min(800, int(days)))
    key = f"{kind}|{code}|{days}"
    now = time.time()

    if not force_refresh:
        mem = _mem_hist.get(key)
        if mem and (now - mem[0]) < HIST_CACHE_TTL:
            out = dict(mem[1])
            out["cached"] = True
            return out

    with _hist_locks[key]:
        if not force_refresh:
            mem = _mem_hist.get(key)
            if mem and (time.time() - mem[0]) < HIST_CACHE_TTL:
                out = dict(mem[1])
                out["cached"] = True
                return out

        if kind == "asset":
            payload = sh.compute_asset_history(code, days=days)
        else:
            payload = sh.compute_stock_history(code, days=days, fetch_qfq_fn=fetch_daily_qfq)

        payload["cached"] = False
        _mem_hist[key] = (time.time(), payload)
        # 控制内存缓存体积
        if len(_mem_hist) > 400:
            oldest = sorted(_mem_hist.items(), key=lambda kv: kv[1][0])[:80]
            for k, _ in oldest:
                _mem_hist.pop(k, None)
        log(f"历史评分计算完成：{kind} {code}（{payload.get('obs', 0)}日，耗时{payload.get('elapsedMs', 0)}ms）")
        return payload


_paper_op_lock = threading.Lock()
_paper_sync_state = {
    "running": False,
    "started_at": None,
    "finished_at": None,
    "last_result": None,
    "error": None,
}


def _run_paper_sync_bg():
    global _paper_sync_state
    try:
        import sync_backtest_data as sbd
        import paper_engine as pe
        sync_res = sbd.sync_all()
        doc = pe.run_step()
        _paper_sync_state.update({
            "running": False,
            "finished_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "last_result": {
                "sync": sync_res,
                "data_dates": doc.get("data_dates"),
                "updated_at": doc.get("updated_at"),
            },
            "error": None,
        })
        log(f"模拟盘行情同步并推进完成：{doc.get('data_dates')}")
    except Exception as e:
        _paper_sync_state.update({
            "running": False,
            "finished_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "error": str(e),
        })
        log(f"模拟盘同步异常：{e}")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 仅保留关键业务日志，避免健康检查刷屏
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        try:
            if path == "/api/health":
                self.send_json({
                    "ok": True,
                    "catalogCount": len(_catalog_list),
                    "top20Count": len(load_top20_map()),
                    "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                })
                return

            if path == "/api/stock/search":
                q = (qs.get("q") or [""])[0]
                limit = min(20, max(1, int((qs.get("limit") or ["12"])[0])))
                items = search_stocks(q, limit=limit)
                self.send_json({"ok": True, "query": q, "items": items})
                return

            if path == "/api/stock/analyze":
                code = (qs.get("code") or [""])[0].strip()
                name = (qs.get("name") or [""])[0].strip()
                refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                if not code:
                    self.send_json({"ok": False, "error": "缺少股票代码参数 code"}, status=400)
                    return
                # 如果用户直接传了名称而非6位代码，先搜索定位第一条匹配
                if not re.fullmatch(r"\d{6}", code):
                    hits = search_stocks(code, limit=1)
                    if not hits:
                        self.send_json({"ok": False, "error": f"未找到匹配「{code}」的 A 股"}, status=404)
                        return
                    code = hits[0]["code"]
                    name = name or hits[0]["name"]
                res = analyze_stock(code, hint_name=name, force_refresh=refresh)
                self.send_json(res)
                return

            if path == "/api/stock/bars30":
                code = (qs.get("code") or [""])[0].strip().zfill(6)
                if not is_valid_a_share(code):
                    self.send_json({"ok": False, "error": f"无效的 A 股代码：{code}"}, status=400)
                    return
                rows, cached = fetch_bars30_ondemand(code)
                if not rows:
                    self.send_json({"ok": False, "error": "该股票暂无30分钟K线数据"}, status=404)
                    return
                self.send_json({"ok": True, "code": code, "cached": cached, "bars30": rows})
                return

            if path == "/api/history/score":
                kind = (qs.get("type") or [""])[0].strip().lower()
                code = (qs.get("code") or [""])[0].strip()
                days_raw = (qs.get("days") or ["500"])[0].strip()
                refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                try:
                    days = int(days_raw)
                except ValueError:
                    days = 500
                res = get_score_history(kind, code, days=days, force_refresh=refresh)
                self.send_json(res)
                return

            if path == "/api/paper/status":
                import paper_engine as pe
                doc = pe.get_status()
                self.send_json({"ok": True, "data": doc, "sync_state": dict(_paper_sync_state)})
                return

            if path == "/api/paper/sync_status":
                self.send_json({"ok": True, "sync_state": dict(_paper_sync_state)})
                return

            self.send_json({"ok": False, "error": "Not Found"}, status=404)
        except ValueError as e:
            self.send_json({"ok": False, "error": str(e)}, status=400)
        except Exception as e:
            log(f"API 异常 {path}: {e}")
            self.send_json({"ok": False, "error": str(e)}, status=500)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            clen = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(min(clen, 1024 * 64)) if clen > 0 else b"{}"
            body = json.loads(raw.decode("utf-8")) if raw else {}
            if not isinstance(body, dict):
                body = {}

            if path == "/api/paper/reset":
                import paper_engine as pe
                account = str(body.get("account") or "all").strip()
                capital = float(body.get("initial_capital") or 1000000.0)
                start_date = str(body.get("start_date") or "latest").strip()
                if start_date not in ("latest", "today", "") and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", start_date):
                    raise ValueError("起始日期格式须为 YYYY-MM-DD 或 latest")
                with _paper_op_lock:
                    if _paper_sync_state.get("running"):
                        self.send_json({"ok": False, "error": "行情同步正在运行中，请稍后再重置"}, status=409)
                        return
                    doc = pe.run_reset(account=account, initial_capital=capital, start_date=start_date or "latest")
                log(f"模拟盘重置完成：account={account}, capital={capital:.0f}, start={start_date}")
                self.send_json({"ok": True, "data": doc, "sync_state": dict(_paper_sync_state)})
                return

            if path == "/api/paper/sync":
                with _paper_op_lock:
                    if _paper_sync_state.get("running"):
                        self.send_json({"ok": True, "started": False, "message": "同步任务已在后台运行中", "sync_state": dict(_paper_sync_state)})
                        return
                    _paper_sync_state.update({
                        "running": True,
                        "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                        "finished_at": None,
                        "error": None,
                    })
                    threading.Thread(target=_run_paper_sync_bg, daemon=True).start()
                log("触发模拟盘后台行情同步与推进任务")
                self.send_json({"ok": True, "started": True, "message": "已开始同步最新行情并推进模拟盘（约 30~50 秒）", "sync_state": dict(_paper_sync_state)})
                return

            self.send_json({"ok": False, "error": "Not Found"}, status=404)
        except ValueError as e:
            self.send_json({"ok": False, "error": str(e)}, status=400)
        except Exception as e:
            log(f"API POST 异常 {path}: {e}")
            self.send_json({"ok": False, "error": str(e)}, status=500)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8001)
    args = parser.parse_args()

    os.makedirs(ONDEMAND_DIR, exist_ok=True)
    load_top20_map()
    if not _load_catalog_from_disk():
        refresh_catalog_async(force=True)
    else:
        log(f"已从磁盘加载股票清单：{len(_catalog_list)} 只")
        if (time.time() - _catalog_ts) > CATALOG_TTL:
            refresh_catalog_async(force=False)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True

    def _stop(signum, frame):
        log(f"收到信号 {signum}，正在关闭 API 服务…")
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    log(f"HT 交易系统实时分析 API 已启动：http://{args.host}:{args.port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
