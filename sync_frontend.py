# -*- coding: utf-8 -*-
"""同步拆分后的前端代码（frontend/template.html + style.css + app.js）到 /opt/app。

功能：
  1) 将 update_tool/frontend/style.css、app.js 复制到 /opt/app/frontend/
  2) 从现有 /opt/app/HT_Trading_System.html 读取最新的 `const DB=...;` 数据块
  3) 将其注入 frontend/template.html，生成带内容哈希版本号的新 HTML，
     原子替换 /opt/app/HT_Trading_System.html 并同步到 /opt/app/index.html

说明：
  - 保留 `const DB={...};` 格式不变，与现有定时任务
    (fetch_data.py / build_bars.py / build_html.py / build_excel.py 等) 100% 兼容。
"""
import os
import re
import json
import shutil
import hashlib

from config import ROOT, HTML_PATH, TOOL_DIR

SRC_DIR = os.path.join(TOOL_DIR, "frontend")
DST_DIR = os.path.join(ROOT, "frontend")
TPL_PATH = os.path.join(SRC_DIR, "template.html")
INDEX_PATH = os.path.join(ROOT, "index.html")


def asset_version():
    h = hashlib.sha1()
    for fn in ("style.css", "app.js", "paper.js", "template.html"):
        p = os.path.join(SRC_DIR, fn)
        if os.path.exists(p):
            with open(p, "rb") as f:
                h.update(f.read())
    return h.hexdigest()[:8]


def main():
    if not os.path.exists(HTML_PATH):
        raise RuntimeError(f"未找到现网 HTML：{HTML_PATH}")
    with open(HTML_PATH, "r", encoding="utf-8") as f:
        live_html = f.read()
    m = re.search(r"const DB=(\{.*?\});", live_html, re.S)
    if not m:
        raise RuntimeError("无法从现网 HTML 中提取 const DB 数据块")
    db_json = m.group(1)
    db = json.loads(db_json)

    ver = asset_version()
    os.makedirs(DST_DIR, exist_ok=True)
    for fn in ("style.css", "app.js", "paper.js"):
        src = os.path.join(SRC_DIR, fn)
        if not os.path.exists(src):
            continue
        dst = os.path.join(DST_DIR, fn)
        tmp = dst + ".tmp"
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)

    with open(TPL_PATH, "r", encoding="utf-8") as f:
        tpl = f.read()
    if "__DB_JSON__" not in tpl:
        raise RuntimeError("template.html 缺少 __DB_JSON__ 占位符")

    rendered = tpl.replace("__ASSET_VER__", ver).replace("__DB_JSON__", db_json)
    # 写前校验：确保 build_html.py 使用的正则完全匹配
    chk = re.search(r"const DB=(\{.*?\});", rendered, re.S)
    if not chk:
        raise RuntimeError("渲染结果未能匹配 const DB 正则")
    json.loads(chk.group(1))

    bak = os.path.join(TOOL_DIR, "backup_before_split_frontend.html")
    if not os.path.exists(bak):
        shutil.copyfile(HTML_PATH, bak)

    tmp_html = HTML_PATH + ".tmp"
    with open(tmp_html, "w", encoding="utf-8") as f:
        f.write(rendered)
    os.replace(tmp_html, HTML_PATH)

    tmp_idx = INDEX_PATH + ".tmp"
    shutil.copyfile(HTML_PATH, tmp_idx)
    os.replace(tmp_idx, INDEX_PATH)

    print(
        f"前端同步完成：ver={ver}，保留 DB {len(db.get('items', []))} 品种（{db.get('generatedAt')}）\n"
        f"  HTML: {os.path.getsize(HTML_PATH)/1024:.1f}KB -> {HTML_PATH}\n"
        f"  CSS : {os.path.getsize(os.path.join(DST_DIR, 'style.css'))/1024:.1f}KB\n"
        f"  JS  : {os.path.getsize(os.path.join(DST_DIR, 'app.js'))/1024:.1f}KB"
    )


if __name__ == "__main__":
    main()
