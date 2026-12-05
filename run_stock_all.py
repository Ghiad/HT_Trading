# -*- coding: utf-8 -*-
"""每日选股流水线：全行业选股 → 同步申万有色选股（保证两页口径一致）。

由计划任务 HT_StockAllScreen 每日 17:30 调用。
用法：
    python run_stock_all.py            # 正常（增量拉取）
    python run_stock_all.py --cached   # 只读缓存重算（不拉网络，用于口径调整后快速重算）
"""
import subprocess
import time
import sys
import os
from datetime import datetime

TOOL_DIR = os.path.dirname(os.path.abspath(__file__))


def run(script, *args, retries=0, gap=8):
    """执行子脚本。retries>0 时失败自动重试；gap 为执行前静置秒数（避免上一进程资源未释放导致 C 扩展崩溃）。"""
    if gap:
        time.sleep(gap)
    cmd = [sys.executable, os.path.join(TOOL_DIR, script)] + list(args)
    rc = -1
    for attempt in range(retries + 1):
        print(f"[{datetime.now():%H:%M:%S}] 执行 {script} {' '.join(args)}"
              + (f"（第{attempt+1}次）" if attempt else ""), flush=True)
        rc = subprocess.call(cmd, cwd=TOOL_DIR)
        if rc == 0:
            return 0
        if attempt < retries:
            print(f"  返回码 {rc}，静置 15 秒后重试", flush=True)
            time.sleep(15)
    return rc


def main():
    args = [a for a in sys.argv[1:] if a == "--cached"]
    rc1 = run("build_stock_all.py", *args)
    print(f"[{datetime.now():%H:%M:%S}] 全行业选股返回码 {rc1}", flush=True)
    rc4 = run("enrich_bars.py", retries=2)
    print(f"[{datetime.now():%H:%M:%S}] 长历史日K返回码 {rc4}", flush=True)
    rc3 = run("build_stock_all_30m.py")
    print(f"[{datetime.now():%H:%M:%S}] 个股30分钟返回码 {rc3}", flush=True)
    rc5 = run("build_fundamentals.py")
    print(f"[{datetime.now():%H:%M:%S}] 基本面返回码 {rc5}", flush=True)
    rc2 = run("sync_sw_screen.py")
    print(f"[{datetime.now():%H:%M:%S}] 有色选股同步返回码 {rc2}", flush=True)
    if rc1 != 0 or rc2 != 0:
        sys.exit(1)
    print(f"[{datetime.now():%H:%M:%S}] 选股流水线完成", flush=True)


if __name__ == "__main__":
    main()
