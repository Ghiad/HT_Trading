# HT 交易系统核心架构与运行机制

> 最后核对日期：2026-12-11｜对应代码仓库：`/opt/app/update_tool`（`https://github.com/Ghiad/HT_Trading`）

---

## 1. 系统定位与前端九大视图

前端采用 **零构建工具模块化结构**（`frontend/template.html` + `style.css` + `app.js` + `paper.js`），由 `sync_frontend.py` / `build_html.py` 组装发布到 `/opt/app/HT_Trading_System.html` 与 `/opt/app/assets/`，通过 Caddy 直接对外服务。

| 页签名称 | 视图 ID | 核心功能 | 数据来源 |
| --- | --- | --- | --- |
| **技术分析总表** | `tableSheet` | 114 个期货、申万行业指数、中证指数与海外指数的四周期评分总览 | `HT_Trading_System.html` 内嵌 `DB`（每 30 分钟更新） |
| **K线与框架解释** | `chartSheet` | 日K / 30m K线（含 MA60、MACD、十字光标、策略防守/结构位）、三框架拆解与历史评分正确率 | `HT_Trading_System_data/*.js` + `/api/history/score` |
| **外盘数据** | `externalSheet` | LME 六大基本金属 + COMEX 金银四周期评分与 K 线 | `HT_Trading_System_data/external.js` |
| **申万有色选股** | `stockSheet` | 申万有色金属成分股 Top 20 精选（与全行业选股严格同口径） | `sync_sw_screen.py` 同步自全行业选股 |
| **全行业选股** | `allStockSheet` | 申万 31 个一级行业 × Top 20（620 只）评分、K线、财务图表、营收拆分 + 全市场 5,500+ 只实时搜索按需分析 | `all_screen.js`、`fundamentals/*.js` + `/api/stock/*` |
| **宏观分析** | `macroSheet` | 金融条件、中美/日欧实体经济、有色期货持仓情绪三周期宏观总分 | `HT_Trading_System_data/macro.js`（源：`宏观数据.xlsx`） |
| **策略回测** | `btSheet` | `v47` 零未来函数策略 2013~2026 历史净值曲线、多基准对比、逐笔交易与行业归因 | `/opt/app/backtest_data/backtest_result.json` |
| **模拟盘** | `paperSheet` | `v47` 双账户（含纳指 25% vs 纯 A 股）前向模拟盘、次日开盘计划单、持仓明细、Top 15 候选雷达与一键同步/重置 | `/api/paper/status`（状态存 `/opt/app/paper_data/paper_state.json`） |
| **★ 我的自选** | `watchlistSheet` | 跨品种/个股本地自选收藏与快速跳转分析 | 浏览器 `localStorage` + 实时数据关联 |

---

## 2. 部署与数据流架构

```mermaid
flowchart LR
    User["浏览器访问 :80"] --> Caddy["Caddy 静态服务与反代 (no-cache, gzip)"]
    Caddy -->|"静态 HTML / JS / JSON"| Static["/opt/app 静态与数据分片"]
    Caddy -->|"/api/*"| API["ht-api (api_server.py 127.0.0.1:8001)"]

    subgraph CronJobs["Cron 定时数据与计算管道"]
        C1["每30分钟: run_update.py"] --> Static
        C2["每日17:30: run_stock_all.py"] --> Static
        C3["交易日18:30/20:30: sync_backtest_data.py + paper_engine.py"] --> PaperData["/opt/app/paper_data & backtest_data"]
        C4["每日03:00: backtest_engine_v47.py"] --> PaperData
    end

    PaperData --> Static
    PaperData --> API
    API -->|"按需抓取/缓存"| ExtSrc["腾讯行情 / 新浪K线 / 东财F10 / AkShare"]
```

### 运行服务清单
- **Web 网关**：`caddy`（`/etc/caddy/Caddyfile`），监听 `:80` / `:8080`，将 `/api/*` 反向代理至 `127.0.0.1:8001`，其余请求直接托管 `/opt/app`，全站启用 `gzip` 与 `Cache-Control: no-cache`。
- **后端 API**：`systemd` 服务 `ht-api.service`，运行 `/opt/app/.venv/bin/python /opt/app/update_tool/api_server.py --host 127.0.0.1 --port 8001`（基于 Python 标准库 `ThreadingHTTPServer`，零外部 Web 框架依赖）。

---

## 3. 定时调度链路（Crontab）

当前服务器配置 5 类自动化任务（全部运行于 `/opt/app/update_tool`）：

| 触发周期 | 执行命令 | 职责与产出 | 日志文件 |
| --- | --- | --- | --- |
| **每 30 分钟** (`*/30 * * * *`) | `python run_update.py` | 拉取 114 个期货/指数/申万行业日K与 30m K线 → 切片 → 计算四周期评分并回写 HTML → 生成 Excel 底稿 → 宏观评分 → 外盘 8 品种更新 | `/opt/app/logs/cron_update.log` |
| **每日 17:30** (`30 17 * * *`) | `python run_stock_all.py` | 申万 31 行业全量个股日K增量拉取与 Top 20 筛选（`build_stock_all.py`）→ 补齐长历史日K（`enrich_bars.py`）→ 30m K线（`build_stock_all_30m.py`）→ 东财 F10 财务基本面（`build_fundamentals.py`）→ 同步有色选股页（`sync_sw_screen.py`） | `/opt/app/logs/cron_stock.log` |
| **交易日 18:30 & 20:30** (`30 18,20 * * 1-5`) | `python sync_backtest_data.py && python paper_engine.py step` | 增量同步回测/模拟盘底层 parquet/json 行情与真实 `513100` 日K（约 15~50 秒）→ 幂等推进模拟盘至最新交易日收盘并生成下一交易日开盘挂单（20:30 为延迟行情二次兜底） | `/opt/app/logs/cron_paper.log` |
| **每日 03:00** (`0 3 * * *`) | `NDX_W=0 OUT_SUFFIX=_v47_nondx ... && NDX_W=0.25 OUT_SUFFIX="" ...` | 依次重算无纳指对照回测（`backtest_result_v47_nondx.json`）与现网完整版 `v47` 回测（`backtest_result.json`） | `/opt/app/logs/cron_bt.log` |
| **每 30 分钟兜底** (`*/30 * * * *`) | 检测 `backtest_result.json` 缺失且无运行进程时自动补跑 | 防止磁盘清理或异常中断导致「策略回测」页无数据 | `/opt/app/logs/cron_bt_retry.log` |

> **关键设计约束**：`run_update.py` 不再执行旧的 `build_stock.py`，申万有色选股统一由 `run_stock_all.py` 末尾的 `sync_sw_screen.py` 同步，确保「申万有色选股」与「全行业选股 → 有色金属」排名、分数完全一致。

---

## 4. 后端 API 接口总览（`api_server.py`）

| 方法与路径 | 参数 | 功能说明 | 缓存与并发保护 |
| --- | --- | --- | --- |
| `GET /api/health` | — | 健康检查 | 无 |
| `GET /api/stock/search` | `q`（代码/简称/拼音）, `limit` | 全市场 A 股模糊搜索（腾讯 `smartbox.gtimg.cn` 优先，本地 `stock_catalog.json` 兜底，标注是否入选行业 Top 20） | 股票清单 24h 磁盘+内存缓存 |
| `GET /api/stock/analyze` | `code`, `name`(可选), `refresh=1`(可选) | 任意 A 股实时按需分析：双线程并行拉取新浪 20 年前复权日K + 东财 F10 财报与腾讯估值，调用 `stock_algo.score_stock` 生成同口径评分 | 内存 + 磁盘（`ondemand/{code}.json`，最多保留 300 份）TTL 30 分钟，单票互斥锁防并发穿透 |
| `GET /api/stock/bars30` | `code` | 任意 A 股最近 1,000 根 30 分钟 K 线（新浪接口） | 内存 TTL 15 分钟 |
| `GET /api/history/score` | `type=asset\|stock`, `code`, `days=500`, `refresh=1` | 单标的历史评分轨迹与零未来函数正确率检验（`score_history.py`） | 内存 TTL 30 分钟（上限 400 条），按 Key 互斥锁 |
| `GET /api/paper/status` | — | 读取 `paper_state.json` 双账户实时状态与同步状态 | 实时读盘（`no-store`） |
| `GET /api/paper/sync_status` | — | 轮询后台行情同步与推演任务进度 | 内存状态 |
| `POST /api/paper/sync` | — | 异步后台触发 `sync_backtest_data.sync_all()` + `paper_engine.run_step()` | 全局操作锁 `_paper_op_lock`，防重复触发 |
| `POST /api/paper/reset` | `account`, `initial_capital`, `start_date` | 重置模拟盘起始日与初始资金（重置前自动备份旧账本至 `paper_data/backups/`） | 与后台同步互斥（同步中返回 `409`） |

---

## 5. 目录与核心文件索引

```text
/opt/app/
├── HT_Trading_System.html             # 编译后的主页面（含 DB 内嵌数据）
├── assets/                            # 前端静态资源（app.js, paper.js, style.css）
├── HT_Trading_System_data/            # 看盘与选股数据分片（all_screen.js, external.js, macro.js, fundamentals/, ondemand/）
├── backtest_data/                     # 回测与模拟盘共享行情底层（stocks.parquet, etfs.parquet, industry.json, index_bars.json, bench_extra.json, index_cons.json, industry_map.json, backtest_result*.json）
├── paper_data/                        # 模拟盘持久化目录（paper_state.json, etf_513100_real.json, backups/）
└── update_tool/                       # Git 仓库根目录
    ├── config.py                      # 全局路径、起始日与海外指数映射
    ├── score_algo.py                  # 全品种四周期技术评分（缠论+蔡森+道氏）
    ├── stock_algo.py                  # 全行业 A 股日线+周线启动评分
    ├── macro_algo.py                  # 宏观三维情绪评分
    ├── score_history.py               # 零未来函数历史评分回放与正确率统计
    ├── build_stock_all.py             # 申万 31 行业全量筛选与 Top 20 产出
    ├── build_fundamentals.py          # 东财 F10 财务/营收拆分/分红/年报介绍 + 腾讯估值
    ├── backtest_engine_v47.py         # v47 零未来函数量化回测引擎
    ├── sync_backtest_data.py          # 回测与模拟盘底层行情每日增量同步
    ├── paper_engine.py                # v47 双账户实盘级模拟盘引擎
    ├── api_server.py                  # 实时分析、历史评分与模拟盘后端 API
    ├── frontend/                      # 前端源码（template.html, style.css, app.js, paper.js）
    ├── doc/                           # 核心文档目录
    └── skills/                        # Agent Skill 规则目录
```
