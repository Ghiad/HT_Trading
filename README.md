# HT 交易系统（HT_Trading）

HT 交易系统是一套集 **多资产看盘评分、全行业 A 股筛选与财务可视化、宏观情绪跟踪、历史评分胜率验证、`v47` 零未来函数量化回测、双账户实盘模拟盘** 于一体的自动化投研与交易验证平台。

---

## 核心逻辑文档导航

| 文档 | 内容覆盖 | 对应核心代码 |
| --- | --- | --- |
| [系统总览与工程架构](doc/SYSTEM_CORE_LOGIC.md) | 9 大前端视图、Caddy + API 部署架构、5 条定时调度链路、9 个后端 API 与缓存策略 | `run_update.py`、`run_stock_all.py`、`api_server.py`、`frontend/*` |
| [看盘评分、选股、基本面与宏观逻辑](doc/SCORING_AND_SCREENING.md) | 114 品种 + 8 外盘四周期技术评分（缠论/蔡森/道氏）、申万 31 行业个股日周共振选股、东财 F10 基本面与营收拆分、宏观三维情绪分、零未来函数历史评分胜率回放 | `score_algo.py`、`stock_algo.py`、`build_stock_all.py`、`build_fundamentals.py`、`macro_algo.py`、`score_history.py` |
| [`v47` 量化策略与实盘模拟盘逻辑](doc/V47_STRATEGY_AND_PAPER_TRADING.md) | 标的池与增量同步、五因子 100 分 + W 底形态加分、仓位管理与四层风控、红利/纳指/黄金 ETF 轮动机制、模拟盘真实撮合规则（手数/费率/停牌/一字涨停）与基准绩效 | `backtest_engine_v47.py`、`paper_engine.py`、`sync_backtest_data.py`、`frontend/paper.js` |
| [蔡森《多空转折一手抓》定量 OHLCV 规则库](doc/tsai-sen-quant-rules.md) | 12 种经典量价转折形态的确定性零未来函数公式、止损/等幅目标与对称时间波（参考规则库，配套 `skills/tsai-sen-quant-rules/SKILL.md`） | `doc/tsai-sen-quant-rules.md` |

---

## 快速定位：系统内两套评分体系的区别

本系统同时服务于 **“主动看盘选股”** 与 **“自动化组合交易”** 两大场景，对应两套独立算法，请勿混淆：

| 维度 | 看盘与选股评分体系 | `v47` 策略回测与模拟盘体系 |
| --- | --- | --- |
| **适用页面** | 「技术分析总表」「申万有色选股」「全行业选股」「宏观分析」 | 「策略回测」「模拟盘」 |
| **核心模块** | `score_algo.py`（-100 ~ +100）、`stock_algo.py`（日线 48% + 周线 52%） | `backtest_engine_v47.py`、`paper_engine.py` |
| **打分维度** | 品种：缠论 + 蔡森 + 道氏四周期；个股：日线 MA20/60 趋势 + 周线 10 周线/MACD 刚启动 | 五因子 100 分（周突破 35 + 空间 20 + 750 日分位 15 + 日趋势 20 + 量比 10）+ W 底形态加分（0~40） |
| **定位** | 辅助主观复盘、筛选强势行业与启动个股，并提供逐日历史胜率检验 | 完整自动化组合引擎（含仓位约束、行业/宽基/大盘四层风控、红利/纳指/黄金底仓轮动与 T+1 实盘撮合） |
