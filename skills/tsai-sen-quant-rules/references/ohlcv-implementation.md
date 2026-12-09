# 蔡森 12 招 OHLCV 量化映射与 Python 参考骨架

本文档配合 `SKILL.md` 使用，提供原书 12 招与量化规则编号的逐一对照、推荐默认参数表，以及零未来函数 Python/NumPy 实现骨架（可直接移植到 `score_algo.py`、`stock_algo.py` 或 `backtest_engine.py`）。

---

## 一、原书 12 招 + 附注/附录 完整映射表

| 原书章节 | 方向 | 对应量化编号 | 核心 OHLCV 判定要素 | 止损基准 | 等幅满足公式 |
|---|---|---|---|---|---|
| 一、W底涨幅满足 | 买进 | **B2** | 双谷间距 10~100 根、高度差≤6%、深度≥8%、放量收破 $H_m$ | 颈线 / 突破长红低点（≤7%） | $T_1 = N + (N_{\text{mid}}-L_{\text{mid}})$，$T_2=T_1+D$ |
| 二、破底翻 | 买进 | **B1** | 盘跌后箱体 $[L_{\text{box}},H_{\text{box}}]$ 破下沿 1%~15%，15 根内放量收复 $L_{\text{box}}$ | $L_{\text{min}}$ 或 $L_{\text{box}}$（≤7%） | 上沿 $H_{\text{box}}$ 加码后按底部等幅 |
| 三、破底翻（W底） | 买进+加码 | **B1 → B2** | 右脚破底翻首买 + 放量破 W 底大颈线加码 | 破上沿颈线时加码止损、底仓止盈 | 同 B2 |
| 四、下飘旗形 | 买进/加码 | **B5** | 一浪涨≥15% → 缩量下倾回档≤55% → 放量破旗形上沿 | 旗形上沿 / 起量低点（≤7%） | 过前高 $P_1$ 确 $P_2$ 后 $T_1 = P_2+(P_1-P_0)$ |
| 五、上飘旗形 | 卖出/做空 | **S4d** | 一浪跌≥15% → 缩量上倾反弹≤55% → 破旗形下沿 | 旗形下沿 / 破线长黑高点（≤7%） | 破前低 $P_1$ 确 $P_2$ 后 $T_{d1} = P_2-(P_0-P_1)$ |
| 六、M头跌幅满足 | 卖出/做空 | **S4b** | 双顶间距 10~100 根、高度差≤6%、高度≥8%、破 $L_m$ | 颈线 / 破线长黑高点（≤7%） | $T_{d1} = N - (H_{\text{mid}}-N_{\text{mid}})$，$T_{d2}=T_{d1}-D$ |
| 七、假突破 | 卖出/做空 | **S4a** | 突破高档上沿后 1~10 根内收跌回上沿或破突破红K低点 | 假突破高点 / 颈线（≤7%） | 启动对称时间波危险期 $T_R=T_L$；破下沿按头部算 |
| 八、头肩顶 | 卖出/做空 | **S4b** | 三顶居中最高（高≥3%）、破两谷颈线；回测不过为逃命线 | 颈线 / 起跌高点（≤7%） | $T_{d1} = N - (H_H - N(i_H))$ |
| 九、假突破（头肩顶） | 卖出+加空 | **S4a → S4b** | 头部假突破先卖/首空 + 跌破头肩顶大颈线加空 | 先守上颈线，破大颈线后下移至大颈线 | 同 S4b |
| 十、头肩底 | 买进/加码 | **B3** | 三谷居中最低（深≥3%）、左右肩差≤8%、带量/跳空破颈线 | 颈线 / 长红低点 / 缺口下沿（≤7%） | $T_1 = N + (N(i_H)-L_H)$，$T_2=T_1+D$ |
| 十一、收敛三角头部 | 卖出/做空 | **S4c** | 进度 $\rho \in [0.50, 0.75]$ 破下沿；常伴「异常量」 | 颈线 / 长黑高点（≤7%） | $T_{d1} = N_L(t) - (H_{\text{base}}-L_{\text{base}})$ |
| 十二、收敛三角底部 | 买进 | **B4** | 前波跌≥15%、进度 $\rho \in [0.50, 0.75]$ 放量破上沿（含倒三角） | 颈线 / 长红低点（≤7%） | $T_1 = N_U(t) + (H_{\text{base}}-L_{\text{base}})$ |
| 附注：时间波 | 辅助过滤 | **S5 / G0** | 左侧整理 $T_L$ 根 → 右侧对称 $T_R \in [0.85 T_L, 1.15 T_L]$ 变盘窗 | 超期未启动/撑过危险期即失效 | 用于安全期/危险期与时间止损 |
| 实战小叮咛 | 移动保护 | **S3** | 强势急涨后收盘跌破前 3 日低点（周线前 3 周低点） | 高档爆量开高走低则全清 | 高档分批锁利 |
| 附录一、二 | 避坑退出 | **G0 / S4e** | 大跌爆量后反弹不过爆量高点、再破爆量低点 | 无条件最后停损 | 避开投机退市与压低出货陷阱 |

---

## 二、日线 vs 周线默认参数建议

| 参数 | 日线默认 | 周线默认 | 说明 |
|---|---|---|---|
| `pivot_k` | `3`（或 `5` 滤大波） | `2` | 因果确认延迟，时刻 $t$ 仅确认 $t-k$ |
| `min_swing_pct` | `0.05`（或 `2.5*ATR14`） | `0.08`（或 `2.0*ATR14`） | 过滤微小噪声波动 |
| `vol_break_vr10` | `1.5` | `1.4` | 突破/破位「带量攻击」最低量比 |
| `vol_shrink_ratio` | `0.70` | `0.75` | 关前整理/旗形回档缩量阈值 |
| `max_stop_pct` | `0.07`（指数 `0.04`） | `0.07`（指数 `0.05`） | 蔡森单笔刚性止损上限 |
| `tri_progress` | `[0.50, 0.75]` | `[0.50, 0.75]` | 收敛三角形有效突破区间，$>0.80$ 舍弃 |
| `false_break_win` | `10` 根 | `6` 根 | 突破后回落跌破颈线/红K低点的判定窗口 |
| `trail_low_bars` | `3` 根 | `3` 根 | 强势喷出三日/三周低点减仓保护 |

---

## 三、零未来函数 OHLCV Python 检测骨架

```python
import numpy as np


def compute_primitives(o, h, l, c, v):
    """输入升序 numpy 数组（前复权），返回严格零未来函数的基础序列。"""
    n = len(c)
    prev_c = np.concatenate([[c[0]], c[:-1]])
    tr = np.maximum(h - l, np.maximum(np.abs(h - prev_c), np.abs(l - prev_c)))
    atr14 = np.full(n, np.nan)
    mav5 = np.full(n, np.nan)
    mav10 = np.full(n, np.nan)
    mav20 = np.full(n, np.nan)
    for i in range(n):
        if i >= 13:
            atr14[i] = tr[i - 13 : i + 1].mean()
        if i >= 4:
            mav5[i] = v[i - 4 : i + 1].mean()
        if i >= 9:
            mav10[i] = v[i - 9 : i + 1].mean()
        if i >= 19:
            mav20[i] = v[i - 19 : i + 1].mean()
    # 使用 t-1 均量计算当日量比，避免当日放量拉高分母
    prev_m10 = np.concatenate([[np.nan], mav10[:-1]])
    prev_m20 = np.concatenate([[np.nan], mav20[:-1]])
    vr10 = v / np.where(prev_m10 > 0, prev_m10, np.nan)
    vr20 = v / np.where(prev_m20 > 0, prev_m20, np.nan)
    return {"atr14": atr14, "mav5": mav5, "mav10": mav10, "mav20": mav20, "vr10": vr10, "vr20": vr20}


def causal_pivots(h, l, c, atr14, t, k=3, min_pct=0.05):
    """在时刻 t 仅使用 0..t 提取交替波段顶底，绝不偷看未来。"""
    raw = []
    for i in range(k, t - k + 1):
        if h[i] == h[i - k : i + k + 1].max():
            raw.append((i, "H", float(h[i])))
        if l[i] == l[i - k : i + k + 1].min():
            raw.append((i, "L", float(l[i])))
    pivots = []
    for idx, kind, val in raw:
        if not pivots:
            pivots.append((idx, kind, val))
            continue
        p_idx, p_kind, p_val = pivots[-1]
        if kind == p_kind:
            if (kind == "H" and val > p_val) or (kind == "L" and val < p_val):
                pivots[-1] = (idx, kind, val)
        else:
            atr_i = atr14[idx] if np.isfinite(atr14[idx]) else 0.0
            min_move = max(2.5 * atr_i, min_pct * c[idx])
            if abs(val - p_val) >= min_move:
                pivots.append((idx, kind, val))
    return pivots


def check_false_breakdown_buy(o, h, l, c, v, prim, t, box_min=15, box_max=90):
    """B1 破底翻定量检测（时刻 t）。命中返回信号字典，否则 None。"""
    if t < box_max + 20 or not np.isfinite(prim["vr10"][t]):
        return None
    # 1) 寻找破底前箱体 [t-15 .. t-box_max]
    hist_hi = h[max(0, t - 180) : t - 15].max()
    # 在过去 1~15 根内定位破底最低点
    break_win_l = l[t - 15 : t]
    rel_min = int(np.argmin(break_win_l))
    t_min = t - 15 + rel_min
    l_min = float(l[t_min])
    # 前置箱体取 t_min 之前 [box_min, box_max] 根
    b_start = max(0, t_min - box_max)
    b_end = t_min - 1
    if b_end - b_start < box_min:
        return None
    l_box = float(np.percentile(l[b_start:b_end], 10))
    h_box = float(np.percentile(h[b_start:b_end], 90))
    if (hist_hi - l_box) / hist_hi < 0.15:
        return None
    box_amp = (h_box - l_box) / l_box
    if not (0.06 <= box_amp <= 0.28):
        return None
    # 2) 破底幅度 1% ~ 15%
    drop_depth = (l_box - l_min) / l_box
    if not (0.01 <= drop_depth <= 0.15):
        return None
    # 3) 当日收盘翻回下沿颈线之上 + 放量 + 前一日尚未完全站稳
    if not (c[t] > l_box * 1.005 and c[t - 1] <= l_box * 1.01 and c[t] > o[t]):
        return None
    if prim["vr10"][t] < 1.3:
        return None
    # 4) 止损与空间校验（风控上限 7%）
    entry = float(c[t])
    stop_tech = l_min * 0.995 if (entry - l_min) / entry <= 0.07 else l_box * 0.99
    stop_init = max(stop_tech, entry * 0.93)
    risk = (entry - stop_init) / entry
    if risk <= 0 or risk > 0.075 or (h_box - entry) < 1.5 * (entry - stop_init):
        return None
    return {
        "signal": "BUY_B1_FALSE_BREAKDOWN",
        "entry": round(entry, 3),
        "stop": round(stop_init, 3),
        "risk_pct": round(risk * 100, 2),
        "box_low": round(l_box, 3),
        "box_high": round(h_box, 3),
        "time_wave_TL": b_end - b_start,
    }


def check_false_breakout_sell(o, h, l, c, v, prim, t, lookback=10):
    """S4a 假突破定量检测（时刻 t）。命中返回卖出/做空信号字典，否则 None。"""
    if t < 60 or not np.isfinite(prim["vr10"][t]):
        return None
    # 高档整理箱体：取 [t-lookback-40, t-lookback] 上沿
    z_start = max(0, t - lookback - 40)
    z_end = t - lookback
    if z_end - z_start < 12:
        return None
    h_top = float(np.percentile(h[z_start:z_end], 92))
    # 近 lookback 根内是否出现突破 h_top 的交易日
    break_days = [i for i in range(t - lookback, t) if h[i] > h_top * 1.005]
    if not break_days:
        return None
    t_u = break_days[0]
    peak_hi = float(h[t_u : t + 1].max())
    # 当日收盘跌回上沿之下，或跌破突破红K低点
    fell_below_neck = c[t] < h_top * 0.995
    fell_below_red_low = (c[t_u] > o[t_u]) and (c[t] < l[t_u] * 0.995)
    if not (fell_below_neck or fell_below_red_low):
        return None
    if c[t] >= o[t] and not fell_below_neck:
        return None
    return {
        "signal": "SELL_S4A_FALSE_BREAKOUT",
        "neckline": round(h_top, 3),
        "break_bar_low": round(float(l[t_u]), 3),
        "short_stop": round(min(peak_hi * 1.01, float(c[t]) * 1.07), 3),
        "danger_wave_TL": z_end - z_start,
    }


def check_position_exit(pos, o, h, l, c, v, prim, t, is_false_breakout=False, is_head_break=False):
    """持仓逐日卖出决策（按 S1 -> S4 -> S2 -> S3 -> S5 优先级执行）。"""
    # S1: 刚性止损
    if c[t] < pos["stop"] or c[t] <= pos["entry"] * 0.93:
        return ("SELL_ALL", "S1_STOP_LOSS", 1.0)
    if pos.get("breakout_red_low") and c[t] < pos["breakout_red_low"] * 0.995:
        return ("SELL_ALL", "S1B_BREAK_ATTACK_LOW", 1.0)
    # S4: 头部反转 / 假突破
    if is_false_breakout:
        return ("SELL_ALL", "S4A_FALSE_BREAKOUT", 1.0)
    if is_head_break:
        return ("SELL_ALL", "S4B_HEAD_BREAKDOWN", 1.0)
    # S2: 等幅满足止盈
    t2 = pos.get("target2")
    t1 = pos.get("target1")
    if t2 and h[t] >= 0.95 * t2:
        return ("SELL_ALL", "S2_TARGET2_REACHED", 1.0)
    low3 = float(l[t - 3 : t].min()) if t >= 3 else 0.0
    if t1 and h[t] >= 0.95 * t1 and not pos.get("reduced_t1"):
        if prim["vr20"][t] >= 2.5 or c[t] < low3:
            return ("REDUCE", "S2_TARGET1_PARTIAL", 0.5)
    # S3: 强势喷出首破三日低点
    gain = (c[t] - pos["entry"]) / pos["entry"]
    if gain >= 0.15 and t >= 3 and c[t] < low3:
        if prim["vr10"][t] >= 2.0 and c[t] < o[t]:
            return ("SELL_ALL", "S3_HIGH_VOL_REVERSAL", 1.0)
        return ("REDUCE", "S3_BREAK_3DAY_LOW", 0.5)
    # S5: 破底翻超对称时间波未突破上沿
    if pos.get("setup") == "B1" and pos.get("time_wave_TL"):
        held = t - pos["entry_idx"]
        if held > int(1.15 * pos["time_wave_TL"]) and c[t] < pos["box_high"]:
            return ("SELL_ALL", "S5_TIME_WAVE_EXPIRED", 1.0)
    return ("HOLD", None, 0.0)
```
