// =========================================================================
// HT Trading System · v47 Paper Trading Module (paperSheet)
// 严格 T 日收盘算信号 → T+1 开盘真实价撮合（双账户并行验证）
// =========================================================================

let ppData = null;
let ppActiveAcc = 'v47_ndx'; // 'v47_ndx' | 'v47_nondx' | 'compare'
let ppLogTab = 'trades';     // 'trades' | 'events'
let ppShowCands = false;
let ppSyncTimer = null;
let ppTipEl = null;

function ppEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ppMoney(v, signed = false) {
  const n = Number(v || 0);
  const abs = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (signed) return (n > 0 ? '+¥' : (n < 0 ? '-¥' : '¥')) + abs;
  return (n < 0 ? '-¥' : '¥') + abs;
}

function ppPct(v, digits = 2, signed = true) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v) * 100;
  const p = (signed && n > 0 ? '+' : '') + n.toFixed(digits) + '%';
  return p;
}

function ppColor(v) {
  const n = Number(v || 0);
  if (n > 0) return '#ff7c82';
  if (n < 0) return '#62d6a5';
  return 'var(--text)';
}

function ppActBadge(act) {
  const map = {
    BUY: ['买入', 'pp-tag-buy'],
    FBUY: ['调仓买', 'pp-tag-buy'],
    ADD: ['加仓', 'pp-tag-buy'],
    REDUCE: ['减仓', 'pp-tag-sell'],
    SELL: ['卖出', 'pp-tag-sell'],
  };
  const [lbl, cls] = map[act] || [act || '—', 'pp-tag-neu'];
  return `<span class="pp-tag ${cls}">${ppEsc(lbl)}</span>`;
}

function ppTip() {
  if (!ppTipEl) {
    ppTipEl = document.createElement('div');
    ppTipEl.id = 'ppTip';
    ppTipEl.style.cssText = 'position:fixed;pointer-events:none;background:rgba(16,21,30,.97);border:1px solid #263244;border-radius:8px;padding:8px 11px;font-size:12px;color:#edf1f7;z-index:99999;display:none;white-space:nowrap;line-height:1.6;box-shadow:0 6px 20px rgba(0,0,0,.5)';
    document.body.appendChild(ppTipEl);
  }
  return ppTipEl;
}

function setStatusText(msg, tone = 'muted') {
  const el = document.getElementById('ppStatusBar');
  if (!el) return;
  const col = tone === 'ok' ? '#62d6a5' : (tone === 'warn' ? '#cbb27a' : (tone === 'err' ? '#ff7c82' : 'var(--muted)'));
  el.innerHTML = `<span style="color:${col}">${ppEsc(msg)}</span>`;
}

async function fetchPaperStatus() {
  const res = await fetch('/api/paper/status?v=' + Date.now(), { cache: 'no-store' });
  const j = await res.json();
  if (!res.ok || !j.ok) throw new Error(j.error || '加载模拟盘状态失败');
  ppData = j.data;
  handleSyncState(j.sync_state);
  return ppData;
}

function handleSyncState(st) {
  const syncBtn = document.getElementById('ppSyncBtn');
  if (!st) return;
  if (st.running) {
    if (syncBtn) {
      syncBtn.disabled = true;
      syncBtn.textContent = '同步中…';
    }
    setStatusText(`后台正在同步最新日K行情并推进模拟盘（始于 ${st.started_at || '刚刚'}，约 30~50 秒）…`, 'warn');
    if (!ppSyncTimer) {
      ppSyncTimer = setInterval(pollSyncStatus, 2500);
    }
  } else {
    if (ppSyncTimer) {
      clearInterval(ppSyncTimer);
      ppSyncTimer = null;
    }
    if (syncBtn) {
      syncBtn.disabled = false;
      syncBtn.textContent = '同步最新行情';
    }
    if (st.error) {
      setStatusText(`上次同步失败：${st.error}`, 'err');
    } else if (ppData) {
      const dd = ppData.data_dates || {};
      const ls = ppData.last_sync || {};
      const syncAt = ls.synced_at || ppData.updated_at || '—';
      setStatusText(`行情最新日期：${dd.common_max || '—'}（个股 ${dd.stocks || '—'} · 行业 ${dd.industry || '—'} · 指数 ${dd.index || '—'}）｜最近同步：${syncAt}｜每日 18:30 自动同步并撮合`, 'muted');
    }
  }
}

async function pollSyncStatus() {
  try {
    const res = await fetch('/api/paper/sync_status?v=' + Date.now(), { cache: 'no-store' });
    const j = await res.json();
    if (!j.ok) return;
    if (!j.sync_state || !j.sync_state.running) {
      handleSyncState(j.sync_state);
      await fetchPaperStatus();
      renderPaperAll();
      if (j.sync_state && !j.sync_state.error) {
        const dd = (ppData && ppData.data_dates) || {};
        setStatusText(`同步完成！最新行情日期：${dd.common_max || '—'}（${j.sync_state.finished_at || ''}）`, 'ok');
      }
    }
  } catch (_) {
    // 忽略瞬时轮询网络抖动
  }
}

function renderRegime(ms) {
  const el = document.getElementById('ppRegime');
  if (!el) return;
  if (!ms) {
    el.innerHTML = '';
    return;
  }
  const idx = ms.idx_status || {};
  const zz = ms.zz500 || {};
  const ndx = ms.ndx || {};
  const pill = (title, val, sub, cls) =>
    `<div class="pp-regime-item ${cls}"><span class="pp-r-lbl">${ppEsc(title)}</span><b>${ppEsc(val)}</b><small>${ppEsc(sub)}</small></div>`;

  const defCls = ms.is_defensive ? 'pp-r-warn' : 'pp-r-ok';
  const defVal = ms.is_defensive ? `弱市防守 · 上限 ${ms.max_hold_now} 只` : `常态运行 · 上限 ${ms.max_hold_now} 只`;
  const defSub = `申万均值 ${ms.ind_mean} ${ms.is_defensive ? '<' : '≥'} MA10(${ms.ind_ma10})`;

  const idxParts = ['000300', '000905', '000852'].map(k => {
    const x = idx[k];
    if (!x) return '';
    return `${x.name}:${x.weak_cur ? '弱' : '强'}`;
  }).filter(Boolean).join(' · ');
  const anyIdxWeak = ['000300', '000905', '000852'].some(k => idx[k] && idx[k].weak_cur);
  const idxSub = '弱势组持仓与新买均压至 ≤15%';

  const zzCls = zz.crash_alert ? 'pp-r-danger' : (zz.dd30 <= -0.12 ? 'pp-r-warn' : 'pp-r-ok');
  const zzVal = zz.crash_alert ? '触发清仓避险!' : `正常 (${ppPct(zz.dd30, 1)})`;
  const zzSub = `近30日高点回撤阈值 -18%`;

  const ndxCls = ndx.above_ma20m ? 'pp-r-ok' : 'pp-r-warn';
  const ndxVal = ndx.above_ma20m ? `站上20月线 (¥${Number(ndx.close || 0).toFixed(3)})` : `跌破20月线减半 (¥${Number(ndx.close || 0).toFixed(3)})`;
  const ndxSub = `MA20月 ${Number(ndx.ma20m || 0).toFixed(3)} · 距高点 ${ppPct(ndx.dd_from_peak, 1)}（-20%买金）`;

  const wkCls = ms.is_week_end ? 'pp-r-gold' : 'pp-r-ok';
  const wkVal = ms.is_week_end ? `本周周选日 (${ms.date})` : `日度风控日 (${ms.date})`;
  const wkSub = `全市场打分≥50 候选 ${ms.qualified_count || 0} 只`;

  el.innerHTML = [
    pill('全局仓位模式', defVal, defSub, defCls),
    pill('宽基5周线分组', idxParts || '—', idxSub, anyIdxWeak ? 'pp-r-warn' : 'pp-r-ok'),
    pill('中证500 极端风控', zzVal, zzSub, zzCls),
    pill('纳指513100 月线', ndxVal, ndxSub, ndxCls),
    pill('策略日历状态', wkVal, wkSub, wkCls),
  ].join('');
}

function renderCompareView(accs) {
  const kpiEl = document.getElementById('ppKpi');
  const a1 = accs.v47_ndx;
  const a2 = accs.v47_nondx;
  if (!kpiEl || !a1 || !a2) return;
  const s1 = a1.summary || {};
  const s2 = a2.summary || {};
  const row = (label, v1, v2, c1 = 'var(--text)', c2 = 'var(--text)') =>
    `<tr><td>${ppEsc(label)}</td><td class="num" style="color:${c1};font-weight:600">${v1}</td><td class="num" style="color:${c2};font-weight:600">${v2}</td></tr>`;
  kpiEl.innerHTML = `
    <div class="card bt-box">
      <h3 style="margin:0 0 10px;font-size:14px">双账户实盘对比（起始日 ${ppEsc(s1.start_date || '—')} · 最新 ${ppEsc(s1.last_date || '—')} · 已运行 ${s1.run_days || 0} 交易日）</h3>
      <div style="overflow-x:auto">
        <table class="bt-table">
          <thead><tr><th>指标</th><th class="num">v47 含纳指 (25%)</th><th class="num">v47 纯A股/ETF (无纳指)</th></tr></thead>
          <tbody>
            ${row('初始资金', ppMoney(s1.initial_capital), ppMoney(s2.initial_capital))}
            ${row('当前总资产', ppMoney(s1.equity), ppMoney(s2.equity), 'var(--gold)', 'var(--gold)')}
            ${row('累计盈亏', `${ppMoney(s1.total_pnl, true)} (${ppPct(s1.total_ret)})`, `${ppMoney(s2.total_pnl, true)} (${ppPct(s2.total_ret)})`, ppColor(s1.total_pnl), ppColor(s2.total_pnl))}
            ${row('今日盈亏', `${ppMoney(s1.today_pnl, true)} (${ppPct(s1.today_ret)})`, `${ppMoney(s2.today_pnl, true)} (${ppPct(s2.today_ret)})`, ppColor(s1.today_pnl), ppColor(s2.today_pnl))}
            ${row('最新净值 / 沪深300超额', `${Number(s1.nav || 1).toFixed(4)} (${ppPct(s1.alpha_hs300)})`, `${Number(s2.nav || 1).toFixed(4)} (${ppPct(s2.alpha_hs300)})`, ppColor(s1.alpha_hs300), ppColor(s2.alpha_hs300))}
            ${row('最大回撤', ppPct(s1.mdd, 2, false), ppPct(s2.mdd, 2, false), '#62d6a5', '#62d6a5')}
            ${row('当前仓位 / 持仓数', `${ppPct(s1.exposure, 1, false)} (${s1.pos_count || 0}/${s1.max_hold_now || 30} 只)`, `${ppPct(s2.exposure, 1, false)} (${s2.pos_count || 0}/${s2.max_hold_now || 30} 只)`)}
            ${row('可用现金', ppMoney(s1.cash), ppMoney(s2.cash))}
            ${row('浮动盈亏 / 已实现盈亏', `${ppMoney(s1.unrealized_pnl, true)} / ${ppMoney(s1.realized_pnl, true)}`, `${ppMoney(s2.unrealized_pnl, true)} / ${ppMoney(s2.realized_pnl, true)}`)}
            ${row('累计成交笔数 / 明日挂单', `${s1.trade_count || 0} 笔 / ${s1.pending_count || 0} 单`, `${s2.trade_count || 0} 笔 / ${s2.pending_count || 0} 单`)}
            ${row('累计手续费', ppMoney(s1.total_fees), ppMoney(s2.total_fees), 'var(--muted)', 'var(--muted)')}
          </tbody>
        </table>
      </div>
    </div>`;
}

function renderSingleKpi(acc) {
  const kpiEl = document.getElementById('ppKpi');
  if (!kpiEl || !acc) return;
  const s = acc.summary || {};
  const winTxt = s.win_rate === null || s.win_rate === undefined ? '—' : `${(s.win_rate * 100).toFixed(0)}% (${s.win_trades}/${s.closed_trades})`;
  const cells = [
    ['当前总资产', ppMoney(s.equity), 'var(--gold)', `初始 ${ppMoney(s.initial_capital)} · 净值 ${Number(s.nav || 1).toFixed(4)}`],
    ['累计盈亏', ppMoney(s.total_pnl, true), ppColor(s.total_pnl), `收益率 ${ppPct(s.total_ret)} · 超额沪深300 ${ppPct(s.alpha_hs300)}`],
    ['今日盈亏', ppMoney(s.today_pnl, true), ppColor(s.today_pnl), `日涨跌 ${ppPct(s.today_ret)} · 估值日 ${s.last_date || '—'}`],
    ['仓位 / 可用现金', ppPct(s.exposure, 1, false), 'var(--text)', `现金 ${ppMoney(s.cash)} · 市值 ${ppMoney(s.market_value)}`],
    ['持仓标的数', `${s.pos_count || 0} / ${s.max_hold_now || 30}`, 'var(--text)', `明日待执行挂单 ${s.pending_count || 0} 笔`],
    ['最大回撤', ppPct(s.mdd, 2, false), '#62d6a5', `已运行 ${s.run_days || 0} 交易日（起 ${s.start_date || '—'}）`],
    ['浮盈 / 已实现', ppMoney(s.unrealized_pnl, true), ppColor(s.unrealized_pnl), `已实现 ${ppMoney(s.realized_pnl, true)} · 胜率 ${winTxt}`],
    ['成交笔数 / 费用', `${s.trade_count || 0} 笔`, 'var(--text)', `累计佣金印花税 ${ppMoney(s.total_fees)}`],
  ];
  kpiEl.innerHTML = `<div class="pp-kpi-grid">${cells.map(([t, v, c, sub]) =>
    `<div class="cell"><span>${ppEsc(t)}</span><b style="color:${c}">${ppEsc(v)}</b><small>${ppEsc(sub)}</small></div>`
  ).join('')}</div>`;
}

function renderPending(acc, allAccs) {
  const wrap = document.getElementById('ppPendingWrap');
  if (!wrap) return;
  const targets = ppActiveAcc === 'compare'
    ? [allAccs.v47_ndx, allAccs.v47_nondx].filter(Boolean)
    : [acc].filter(Boolean);

  const blocks = targets.map(a => {
    const orders = (a.state && a.state.pending_orders) || [];
    const title = ppActiveAcc === 'compare' ? `（${a.config.name}）` : '';
    if (!orders.length) {
      return `
        <div class="pp-subblock">
          <div class="pp-subhead">
            <h3 style="margin:0;font-size:14px">下一交易日开盘待执行计划单 ${ppEsc(title)}</h3>
            <span style="font-size:12px;color:var(--muted)">当前无待执行委托（非周五选股日且无风控/底仓触发）</span>
          </div>
          <div style="color:var(--muted);font-size:12.5px;padding:10px 2px">
            策略按「每日收盘风控（止损/行业周K/宽基5周线/红利黄金）+ 每周五收盘周选新股」自动生成挂单，下一交易日开盘自动按真实开盘价撮合。
          </div>
        </div>`;
    }
    const rows = orders.map(o => {
      const scTxt = o.score !== null && o.score !== undefined
        ? `${o.score}${o.wb_score > 0 ? ` + W${o.wb_score}` : ''}`
        : '—';
      const tgtTxt = (o.order_type === 'SELL' || o.order_type === 'REDUCE')
        ? `卖 ${(Number(o.target_ratio || 1) * 100).toFixed(0)}%`
        : `仓位 ${(Number(o.weight || 0) * 100).toFixed(1)}%`;
      const defTag = o.deferred > 0 ? ` <span class="pp-tag pp-tag-warn">顺延×${o.deferred}</span>` : '';
      return `<tr>
        <td>${ppActBadge(o.order_type)}${defTag}</td>
        <td><b style="color:var(--gold)">${ppEsc(o.code)}</b> <span style="color:var(--muted)">${ppEsc(o.name)}</span></td>
        <td>${ppEsc(o.industry || '—')}</td>
        <td class="num">${Number(o.est_shares || 0).toLocaleString('zh-CN')} 股</td>
        <td class="num">¥${Number(o.est_px || 0).toFixed(3)}</td>
        <td class="num">${ppMoney(o.est_amount)}</td>
        <td class="num">${ppEsc(tgtTxt)}</td>
        <td class="num">${ppEsc(scTxt)}</td>
        <td class="why">${ppEsc(o.reason || '')}</td>
      </tr>`;
    }).join('');
    return `
      <div class="pp-subblock">
        <div class="pp-subhead">
          <h3 style="margin:0;font-size:14px">下一交易日开盘待执行计划单 ${ppEsc(title)} <span class="pp-badge">${orders.length} 笔</span></h3>
          <span style="font-size:12px;color:var(--muted)">信号生成日：${ppEsc(orders[0].signal_date || '—')} 收盘｜撮合方式：下一交易日开盘价 · 100股整手</span>
        </div>
        <div style="overflow-x:auto">
          <table class="bt-table">
            <thead><tr><th>方向</th><th>标的</th><th>行业</th><th class="num">预计股数</th><th class="num">参考收盘价</th><th class="num">预计金额</th><th class="num">目标仓位</th><th class="num">评分/W底</th><th>触发原因</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  }).join('');

  wrap.innerHTML = blocks;
}

function renderEquityChart(accs) {
  const box = document.getElementById('ppChart');
  if (!box) return;
  const a1 = accs.v47_ndx;
  const a2 = accs.v47_nondx;
  const h1 = (a1 && a1.nav_history) || [];
  const h2 = (a2 && a2.nav_history) || [];
  const baseHist = h1.length >= h2.length ? h1 : h2;

  if (baseHist.length < 2) {
    const d0 = baseHist[0] ? baseHist[0].date : '—';
    box.innerHTML = `
      <div class="pp-empty-chart">
        <div style="color:var(--gold);font-weight:600;font-size:14px;margin-bottom:6px">模拟盘已于 ${ppEsc(d0)} 全新启动（初始净值 1.0000 · ¥1,000,000）</div>
        <div style="color:var(--muted);font-size:12.5px;line-height:1.7">
          当前已记录第 1 个基准日，待下一交易日收盘同步后自动绘制「v47 含纳指」vs「v47 纯A股」vs「沪深300」实盘净值对比曲线。<br>
          若想提前检验近期走势，也可点击右上角「重置模拟盘」选择 1 个月前起始日体验，之后随时再重置回今日。
        </div>
      </div>`;
    return;
  }

  const dates = baseHist.map(x => x.date);
  const m1 = Object.fromEntries(h1.map(x => [x.date, x.nav]));
  const m2 = Object.fromEntries(h2.map(x => [x.date, x.nav]));
  const m300 = Object.fromEntries(baseHist.map(x => [x.date, x.bench_hs300]));

  const series = [];
  if (ppActiveAcc === 'v47_ndx' || ppActiveAcc === 'compare') {
    series.push({ name: 'v47 含纳指(25%)', color: '#cbb27a', width: 2.3, dash: '', arr: dates.map(d => m1[d]) });
  }
  if (ppActiveAcc === 'v47_nondx' || ppActiveAcc === 'compare') {
    series.push({ name: 'v47 纯A股(无纳指)', color: '#ff9f43', width: 2.0, dash: '', arr: dates.map(d => m2[d]) });
  }
  series.push({ name: '沪深300基准', color: '#5a6b80', width: 1.5, dash: '5 3', arr: dates.map(d => m300[d]) });

  const allv = [];
  series.forEach(s => s.arr.forEach(v => { if (v != null && Number.isFinite(v)) allv.push(v); }));
  const mn = Math.min(...allv, 0.995);
  const mx = Math.max(...allv, 1.005);
  const lo = mn - (mx - mn) * 0.1;
  const hi = mx + (mx - mn) * 0.1;

  const W = 1200, H = 300, p = { l: 64, r: 22, t: 18, b: 32 }, n = dates.length;
  const X = i => p.l + (n > 1 ? (i / (n - 1)) : 0.5) * (W - p.l - p.r);
  const Y = v => p.t + (1 - (v - lo) / (hi - lo || 1)) * (H - p.t - p.b);

  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = lo + (hi - lo) * k / 4;
    const yy = Y(v);
    g += `<line x1="${p.l}" y1="${yy.toFixed(1)}" x2="${W - p.r}" y2="${yy.toFixed(1)}" stroke="#1e2836"/>`;
    g += `<text x="${p.l - 8}" y="${(yy + 4).toFixed(1)}" fill="#8f9bad" font-size="11" text-anchor="end">${v.toFixed(3)}</text>`;
  }
  // 基准 1.0 水平参考线
  if (1.0 >= lo && 1.0 <= hi) {
    const y1 = Y(1.0);
    g += `<line x1="${p.l}" y1="${y1.toFixed(1)}" x2="${W - p.r}" y2="${y1.toFixed(1)}" stroke="#39495f" stroke-dasharray="2 3"/>`;
  }
  const tickIdx = Array.from(new Set([0, Math.floor(n / 3), Math.floor(2 * n / 3), n - 1]));
  tickIdx.forEach(i => {
    const anc = i === 0 ? 'start' : (i === n - 1 ? 'end' : 'middle');
    g += `<text x="${X(i).toFixed(1)}" y="${H - 8}" fill="#8f9bad" font-size="11" text-anchor="${anc}">${ppEsc(dates[i])}</text>`;
  });

  series.forEach(sv => {
    const pts = [];
    sv.arr.forEach((v, i) => { if (v != null && Number.isFinite(v)) pts.push([i, v]); });
    if (pts.length < 2) return;
    const dpath = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
    if (sv === series[0]) {
      g += `<path d="${dpath}L${X(pts[pts.length - 1][0]).toFixed(1)},${H - p.b}L${X(pts[0][0]).toFixed(1)},${H - p.b}Z" fill="rgba(203,178,122,.07)"/>`;
    }
    g += `<path d="${dpath}" fill="none" stroke="${sv.color}" stroke-width="${sv.width}" ${sv.dash ? `stroke-dasharray="${sv.dash}"` : ''}/>`;
  });

  const legend = series.map(s => {
    const lv = s.arr[s.arr.length - 1];
    const ret = lv != null ? ` (${ppPct(lv - 1, 2)})` : '';
    return `<span><i style="background:${s.color}"></i>${ppEsc(s.name)}${ppEsc(ret)}</span>`;
  }).join('');

  box.innerHTML = `<div class="bt-legend">${legend}</div><svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto">${g}</svg>`;

  // 鼠标悬停十字光标
  const svg = box.querySelector('svg');
  if (!svg) return;
  const cross = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  cross.setAttribute('y1', p.t);
  cross.setAttribute('y2', H - p.b);
  cross.setAttribute('stroke', '#cbb27a');
  cross.setAttribute('stroke-dasharray', '3 3');
  cross.setAttribute('stroke-width', '1');
  cross.style.display = 'none';
  svg.appendChild(cross);

  const tip = ppTip();
  svg.addEventListener('mousemove', e => {
    const r = svg.getBoundingClientRect();
    const sx = (e.clientX - r.left) / r.width * W;
    const ratio = Math.max(0, Math.min(1, (sx - p.l) / (W - p.l - p.r)));
    const i = Math.round(ratio * (n - 1));
    const xp = X(i);
    cross.setAttribute('x1', xp);
    cross.setAttribute('x2', xp);
    cross.style.display = '';
    let html = `<b style="color:#cbb27a">${ppEsc(dates[i])}</b>`;
    series.forEach(sv => {
      const v = sv.arr[i];
      if (v == null) return;
      html += `<br><span style="color:${sv.color}">●</span> ${ppEsc(sv.name)}: <b>${Number(v).toFixed(4)}</b> (${ppPct(v - 1, 2)})`;
    });
    tip.innerHTML = html;
    tip.style.display = 'block';
    const tw = tip.offsetWidth || 150;
    tip.style.left = Math.min(e.clientX + 14, window.innerWidth - tw - 12) + 'px';
    tip.style.top = (e.clientY + 16) + 'px';
  });
  svg.addEventListener('mouseleave', () => {
    tip.style.display = 'none';
    cross.style.display = 'none';
  });
}

function renderHoldings(acc) {
  const wrap = document.getElementById('ppHoldWrap');
  if (!wrap) return;
  if (ppActiveAcc === 'compare') {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  const list = (acc && acc.holdings_view) || [];
  const head = `<div class="pp-subhead"><h3 style="margin:0;font-size:14px">当前模拟持仓明细 <span class="pp-badge">${list.length} 只</span></h3><span style="font-size:12px;color:var(--muted)">市值按最新收盘价盯市；止损线为自成本价 -25%（ETF 走专属风控）</span></div>`;
  if (!list.length) {
    wrap.innerHTML = `${head}<div style="color:var(--muted);font-size:12.5px;padding:12px 2px">当前空仓（现金 100%），待上方待执行计划单在下一交易日开盘撮合成交后自动记入持仓。</div>`;
    return;
  }
  const rows = list.map(h => {
    const stopTxt = h.stop_price ? `¥${Number(h.stop_price).toFixed(2)} (安全垫 ${ppPct(h.stop_buffer, 1, false)})` : (h.code === '513100' ? '20月线体系' : '避险/底仓ETF');
    return `<tr>
      <td><b style="color:var(--gold)">${ppEsc(h.code)}</b> <span style="color:var(--muted)">${ppEsc(h.name)}</span></td>
      <td>${ppEsc(h.industry)}</td>
      <td>${ppEsc(h.idx_group)}</td>
      <td class="num">${Number(h.shares).toLocaleString('zh-CN')}</td>
      <td class="num">¥${Number(h.cost_price).toFixed(3)}</td>
      <td class="num">¥${Number(h.last_price).toFixed(3)}</td>
      <td class="num">${ppMoney(h.market_value)}</td>
      <td class="num">${ppPct(h.weight, 1, false)}</td>
      <td class="num" style="color:${ppColor(h.unrealized_pnl)};font-weight:600">${ppMoney(h.unrealized_pnl, true)} (${ppPct(h.unrealized_pct)})</td>
      <td style="color:var(--muted);font-size:12px">${ppEsc(stopTxt)}</td>
      <td style="color:var(--muted)">${ppEsc(h.entry_date)}</td>
    </tr>`;
  }).join('');
  wrap.innerHTML = `${head}<div style="overflow-x:auto"><table class="bt-table"><thead><tr><th>标的</th><th>行业</th><th>宽基组</th><th class="num">股数</th><th class="num">成本价</th><th class="num">最新价</th><th class="num">市值</th><th class="num">仓位</th><th class="num">浮动盈亏</th><th>止损/风控</th><th>建仓日</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderCandidates(ms) {
  const wrap = document.getElementById('ppCandsWrap');
  if (!wrap) return;
  const list = (ms && ms.top_candidates) || [];
  const toggleLbl = ppShowCands ? '收起候选池 ▲' : `展开查看最新打分 Top ${list.length}（全市场达标 ${ms ? ms.qualified_count : 0} 只） ▼`;
  let body = '';
  if (ppShowCands) {
    if (!list.length) {
      body = '<div style="color:var(--muted);font-size:12.5px;padding:10px 2px">暂无达标候选标的</div>';
    } else {
      const rows = list.map((c, idx) => `<tr>
        <td class="num" style="color:var(--muted)">#${idx + 1}</td>
        <td><b style="color:var(--gold)">${ppEsc(c.code)}</b> <span style="color:var(--muted)">${ppEsc(c.name)}</span></td>
        <td>${ppEsc(c.industry)}</td>
        <td>${ppEsc(c.idx_group)}</td>
        <td class="num">¥${Number(c.close || 0).toFixed(2)}</td>
        <td class="num">${c.score}</td>
        <td class="num" style="color:${c.wb_score > 0 ? '#cbb27a' : 'var(--muted)'}">${c.wb_score > 0 ? '+' + c.wb_score : '0'}</td>
        <td class="num" style="font-weight:600;color:#ff7c82">${c.total_score}</td>
        <td>${c.ind_weak ? '<span class="pp-tag pp-tag-warn">行业周弱</span>' : '<span class="pp-tag pp-tag-ok">行业强</span>'}</td>
        <td>${c.idx_weak_next ? '<span class="pp-tag pp-tag-warn">组弱≤15%</span>' : '<span class="pp-tag pp-tag-ok">组正常</span>'}</td>
      </tr>`).join('');
      body = `<div style="overflow-x:auto;margin-top:10px"><table class="bt-table"><thead><tr><th class="num">排名</th><th>标的</th><th>行业</th><th>宽基组</th><th class="num">最新收盘</th><th class="num">五因子分</th><th class="num">W底加分</th><th class="num">总分</th><th>行业周K</th><th>下周组风控</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
  }
  wrap.innerHTML = `
    <div class="pp-subhead">
      <h3 style="margin:0;font-size:14px">v47 选股雷达（${ppEsc(ms ? ms.date : '—')} 收盘透明快照）</h3>
      <button class="btn" id="ppToggleCandsBtn" type="button">${ppEsc(toggleLbl)}</button>
    </div>${body}`;
  const btn = document.getElementById('ppToggleCandsBtn');
  if (btn) {
    btn.onclick = () => {
      ppShowCands = !ppShowCands;
      renderCandidates(ms);
    };
  }
}

function renderLogs(acc) {
  const wrap = document.getElementById('ppTradesWrap');
  if (!wrap) return;
  if (ppActiveAcc === 'compare') {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  const trades = (acc && acc.trades) || [];
  const events = (acc && acc.order_events) || [];
  const filterVal = (document.getElementById('ppTradeSearch') && document.getElementById('ppTradeSearch').value) || '';

  const head = `
    <div class="pp-subhead" style="margin-bottom:10px">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn ${ppLogTab === 'trades' ? 'active' : ''}" id="ppTabTrades" type="button">已成交明细 (${trades.length})</button>
        <button class="btn ${ppLogTab === 'events' ? 'active' : ''}" id="ppTabEvents" type="button">未成交/顺延审计 (${events.length})</button>
      </div>
      <input id="ppTradeSearch" class="search" style="max-width:220px" placeholder="过滤代码或名称…" value="${ppEsc(filterVal)}">
    </div>`;

  const q = filterVal.trim().toLowerCase();
  let tableHtml = '';
  if (ppLogTab === 'trades') {
    const list = trades.filter(t => !q || String(t.code).toLowerCase().includes(q) || String(t.name || '').toLowerCase().includes(q)).slice().reverse();
    if (!list.length) {
      tableHtml = '<div style="color:var(--muted);font-size:12.5px;padding:12px 2px">暂无成交记录（将在下一个交易日开盘自动执行挂单后记账）</div>';
    } else {
      const rows = list.slice(0, 200).map(t => {
        const isSell = t.act === 'SELL' || t.act === 'REDUCE';
        const pnlHtml = isSell
          ? `<span style="color:${ppColor(t.realized_pnl)};font-weight:600">${ppMoney(t.realized_pnl, true)} (${ppPct(t.realized_pnl_pct)})</span>`
          : '<span style="color:var(--muted)">—</span>';
        return `<tr>
          <td>${ppEsc(t.date)}</td>
          <td style="color:var(--muted)">${ppEsc(t.signal_date || '—')}</td>
          <td>${ppActBadge(t.act)}</td>
          <td><b style="color:var(--gold)">${ppEsc(t.code)}</b> <span style="color:var(--muted)">${ppEsc(t.name)}</span></td>
          <td class="num">${Number(t.shares).toLocaleString('zh-CN')}</td>
          <td class="num">¥${Number(t.price).toFixed(3)}</td>
          <td class="num">${ppMoney(t.amount)}</td>
          <td class="num" style="color:var(--muted)">¥${Number(t.fee || 0).toFixed(2)}</td>
          <td class="num">${pnlHtml}</td>
          <td class="why">${ppEsc(t.reason || '')}</td>
        </tr>`;
      }).join('');
      tableHtml = `<div style="overflow-x:auto;max-height:460px"><table class="bt-table"><thead><tr><th>成交日</th><th>信号日</th><th>方向</th><th>标的</th><th class="num">股数</th><th class="num">开盘成交价</th><th class="num">成交额</th><th class="num">费用</th><th class="num">已实现盈亏</th><th>策略原因</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
  } else {
    const list = events.filter(e => !q || String(e.code).toLowerCase().includes(q) || String(e.name || '').toLowerCase().includes(q)).slice().reverse();
    if (!list.length) {
      tableHtml = '<div style="color:var(--muted);font-size:12.5px;padding:12px 2px">暂无停牌顺延或一字涨停未成交记录</div>';
    } else {
      const rows = list.slice(0, 150).map(e => `<tr>
        <td>${ppEsc(e.date)}</td>
        <td style="color:var(--muted)">${ppEsc(e.signal_date || '—')}</td>
        <td>${ppActBadge(e.act)}</td>
        <td><b style="color:var(--gold)">${ppEsc(e.code)}</b> <span style="color:var(--muted)">${ppEsc(e.name)}</span></td>
        <td><span class="pp-tag ${e.status === 'DEFERRED' ? 'pp-tag-warn' : 'pp-tag-neu'}">${e.status === 'DEFERRED' ? '停牌顺延' : '未成交'}</span></td>
        <td class="why">${ppEsc(e.detail || '')}</td>
        <td class="why">${ppEsc(e.reason || '')}</td>
      </tr>`).join('');
      tableHtml = `<div style="overflow-x:auto;max-height:420px"><table class="bt-table"><thead><tr><th>交易日</th><th>信号日</th><th>方向</th><th>标的</th><th>状态</th><th>说明</th><th>原触发原因</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
  }

  wrap.innerHTML = head + tableHtml;
  const b1 = document.getElementById('ppTabTrades');
  const b2 = document.getElementById('ppTabEvents');
  const inp = document.getElementById('ppTradeSearch');
  if (b1) b1.onclick = () => { ppLogTab = 'trades'; renderLogs(acc); };
  if (b2) b2.onclick = () => { ppLogTab = 'events'; renderLogs(acc); };
  if (inp) {
    inp.oninput = () => renderLogs(acc);
    if (filterVal) {
      inp.focus();
      inp.setSelectionRange(filterVal.length, filterVal.length);
    }
  }
}

function renderPaperAll() {
  if (!ppData || !ppData.accounts) return;
  const accs = ppData.accounts;
  const acc = accs[ppActiveAcc] || accs.v47_ndx;

  // 更新账户切换按钮激活态
  document.querySelectorAll('[data-pp-acc]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.ppAcc === ppActiveAcc);
  });

  renderRegime(ppData.market_state);
  if (ppActiveAcc === 'compare') {
    renderCompareView(accs);
  } else {
    renderSingleKpi(acc);
  }
  renderPending(acc, accs);
  renderEquityChart(accs);
  renderHoldings(acc);
  renderCandidates(ppData.market_state);
  renderLogs(acc);
}

function bindPaperControls() {
  if (window._ppControlsBound) return;
  window._ppControlsBound = true;

  document.querySelectorAll('[data-pp-acc]').forEach(btn => {
    btn.onclick = () => {
      ppActiveAcc = btn.dataset.ppAcc;
      renderPaperAll();
    };
  });

  const syncBtn = document.getElementById('ppSyncBtn');
  if (syncBtn) {
    syncBtn.onclick = async () => {
      try {
        syncBtn.disabled = true;
        syncBtn.textContent = '启动同步…';
        const res = await fetch('/api/paper/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.error || '触发同步失败');
        handleSyncState(j.sync_state);
      } catch (e) {
        syncBtn.disabled = false;
        syncBtn.textContent = '同步最新行情';
        setStatusText('同步请求失败：' + e.message, 'err');
      }
    };
  }

  const resetToggle = document.getElementById('ppResetToggleBtn');
  const resetPanel = document.getElementById('ppResetPanel');
  const resetCancel = document.getElementById('ppResetCancelBtn');
  const resetSubmit = document.getElementById('ppResetSubmitBtn');
  const resetMsg = document.getElementById('ppResetMsg');

  if (resetToggle && resetPanel) {
    resetToggle.onclick = () => {
      resetPanel.classList.toggle('hidden');
      if (resetMsg) resetMsg.textContent = '';
    };
  }
  if (resetCancel && resetPanel) {
    resetCancel.onclick = () => resetPanel.classList.add('hidden');
  }

  // 快捷预设按钮
  document.querySelectorAll('[data-pp-cap]').forEach(b => {
    b.onclick = () => {
      const inp = document.getElementById('ppResetCap');
      if (inp) inp.value = b.dataset.ppCap;
    };
  });
  document.querySelectorAll('[data-pp-date]').forEach(b => {
    b.onclick = () => {
      const inp = document.getElementById('ppResetDate');
      if (inp) inp.value = b.dataset.ppDate;
    };
  });

  if (resetSubmit) {
    resetSubmit.onclick = async () => {
      const accSel = (document.getElementById('ppResetAcc') || {}).value || 'all';
      const capVal = Number((document.getElementById('ppResetCap') || {}).value || 1000000);
      const dateVal = ((document.getElementById('ppResetDate') || {}).value || 'latest').trim() || 'latest';
      if (!Number.isFinite(capVal) || capVal < 50000) {
        if (resetMsg) resetMsg.textContent = '初始资金至少 50,000 元';
        return;
      }
      const accLabel = accSel === 'all' ? '全部两个模拟账户' : accSel;
      if (!window.confirm(`确认重置「${accLabel}」？\n初始资金：¥${capVal.toLocaleString('zh-CN')}\n起始日期：${dateVal === 'latest' ? '最新交易日（全新起步）' : dateVal}\n（旧记录将自动备份在服务器 paper_data/backups/）`)) {
        return;
      }
      try {
        resetSubmit.disabled = true;
        resetSubmit.textContent = '正在重置并演算…';
        if (resetMsg) resetMsg.textContent = '正在计算指标并初始化账户（约 15 秒）…';
        const res = await fetch('/api/paper/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ account: accSel, initial_capital: capVal, start_date: dateVal }),
        });
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.error || '重置失败');
        ppData = j.data;
        renderPaperAll();
        handleSyncState(j.sync_state);
        if (resetPanel) resetPanel.classList.add('hidden');
        setStatusText(`模拟盘重置成功（初始资金 ${ppMoney(capVal)}，起始日 ${dateVal === 'latest' ? (ppData.data_dates || {}).common_max : dateVal}）`, 'ok');
      } catch (e) {
        if (resetMsg) resetMsg.textContent = '重置失败：' + e.message;
      } finally {
        resetSubmit.disabled = false;
        resetSubmit.textContent = '确认重置';
      }
    };
  }
}

async function renderPaper() {
  bindPaperControls();
  const kpiEl = document.getElementById('ppKpi');
  if (!ppData && kpiEl) {
    kpiEl.innerHTML = '<div class="card metric"><span>状态</span><b>正在加载模拟盘…</b></div>';
  }
  try {
    await fetchPaperStatus();
    renderPaperAll();
  } catch (e) {
    if (kpiEl) {
      kpiEl.innerHTML = `<div class="card metric"><span>模拟盘加载失败</span><b style="color:#ff7c82">${ppEsc(e.message)}</b></div>`;
    }
  }
}

window.renderPaper = renderPaper;
