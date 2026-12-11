/* HT Trading System - Modular Frontend Application */

const DB = window.HT_DB;
const $ = s => document.querySelector(s);

const fmt = v => (v == null || !Number.isFinite(Number(v)))
  ? '—'
  : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 });

const fmtVol = v => {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
  return Math.round(n).toLocaleString('zh-CN');
};

const signed = v => (v == null || !Number.isFinite(Number(v))) ? '—' : `${v > 0 ? '+' : ''}${v}`;
const cls = v => (v == null ? '' : (v >= 15 ? 'pos' : v <= -15 ? 'neg' : 'neu'));
const escHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PERIODS = ['一周', '一个月', '一季度', '半年'];
const WINDOWS = { '一周': 5, '一个月': 20, '一季度': 60, '半年': 120 };
const VIEW_DEFAULTS = { D: 120, W: 104, M: 84, M30: 96 };
const STOCK_DEFAULTS = { D: 140, W: 104, M: 72, M30: 96 };
const SEG_COLORS = ['#60a5fa', '#fbbf24', '#62d6a5', '#f472b6', '#a78bfa', '#fb923c', '#38bdf8', '#34d399'];

const valid = DB.items.filter(x => x.status === 'ok');
const latest = valid.map(x => x.end).sort().at(-1) || '—';

let category = '全部';
let directionFilter = '全部';
let query = '';
let scorePeriod = '一周';
let analysisPeriod = '一周';
let current = valid[0];
let chartMode = 'D';

let view = { D: { count: 120, start: null }, W: { count: 104, start: null }, M: { count: 84, start: null }, M30: { count: 96, start: null } };
let stockView = { D: { count: 140, start: null }, W: { count: 104, start: null }, M: { count: 72, start: null }, M30: { count: 96, start: null } };
let chartScrollLatest = true;
let stockScrollLatest = true;

let showMa60 = true;
let showMacd = true;
let showHistScore = true;
let showLevels = true;

let chartHistPeriod = '一周';
const histScoreCache = new Map();
const histScoreInflight = new Map();
let chartHistData = null;
let stockHistData = null;

let drag = null;
let drawingMode = false;
let draftLine = null;
let chartGeom = null;
let chartIndicators = null;
let drawings = {};

let stockSrc = 'sw'; // 'sw' | 'all' | 'custom'
let stockReturnTab = 'stockSheet';
let stockAllInd = null;
let stockCustomHistory = [];
let stockCurrent = null;
let stockMode = 'D';
let stockDrawing = false;
let stockDraft = null;
let stockGeom = null;
let stockIndicators = null;
let stockLines = {};
let stockDrag = null;

let macroPeriod = '一个月';
let macroLoaded = false;
let macroChartSeq = 0;
let macroCharts = {};

let stockLoaded = false;
let externalLoaded = false;
let allLoaded = false;
let fundLoaded = false;
let allInd = null;

let watchlist = [];
let wlFilter = 'all';

try { drawings = JSON.parse(localStorage.getItem('futuresDrawingsV1') || '{}') || {}; } catch (_) { drawings = {}; }
try { stockLines = JSON.parse(localStorage.getItem('futuresStockLinesV1') || '{}') || {}; } catch (_) { stockLines = {}; }
try { watchlist = JSON.parse(localStorage.getItem('htWatchlistV1') || '[]') || []; } catch (_) { watchlist = []; }

const drawingKey = () => current ? `${current.code}|${chartMode}` : '';
const saveDrawings = () => { try { localStorage.setItem('futuresDrawingsV1', JSON.stringify(drawings)); } catch (_) {} };
const saveStockLines = () => { try { localStorage.setItem('futuresStockLinesV1', JSON.stringify(stockLines)); } catch (_) {} };
const saveWatchlist = () => { try { localStorage.setItem('htWatchlistV1', JSON.stringify(watchlist)); } catch (_) {} };

// =========================================================================
// Shared Indicator & Wheel Helpers
// =========================================================================

function movingAverage(bars, n) {
  let sum = 0;
  return bars.map((b, i) => {
    sum += b[4];
    if (i >= n) sum -= bars[i - n][4];
    return i < n - 1 ? null : sum / n;
  });
}

function emaArray(vals, n) {
  if (!vals.length) return [];
  const k = 2 / (n + 1);
  const out = [vals[0]];
  for (let i = 1; i < vals.length; i++) {
    out.push(vals[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function calcMACD(bars) {
  if (!bars || !bars.length) return { dif: [], dea: [], hist: [] };
  const closes = bars.map(b => b[4]);
  const e12 = emaArray(closes, 12);
  const e26 = emaArray(closes, 26);
  const dif = e12.map((v, i) => v - e26[i]);
  const dea = emaArray(dif, 9);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
  return { dif, dea, hist };
}

function pathFor(values, start, bars, x, y) {
  let d = '';
  bars.forEach((_, i) => {
    const v = values[start + i];
    if (v != null && Number.isFinite(v)) d += `${d ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
  });
  return d;
}

function aggregate(bars, mode) {
  const groups = new Map();
  for (const r of bars) {
    const d = new Date(r[0] + 'T00:00:00');
    if (mode === 'W') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const key = mode === 'W' ? d.toISOString().slice(0, 10) : r[0].slice(0, 7);
    if (!groups.has(key)) {
      groups.set(key, [r[0], r[1], r[2], r[3], r[4], r[5] || 0]);
    } else {
      const x = groups.get(key);
      x[0] = r[0];
      x[2] = Math.max(x[2], r[2]);
      x[3] = Math.min(x[3], r[3]);
      x[4] = r[4];
      x[5] += (r[5] || 0);
    }
  }
  return [...groups.values()];
}

function consumeWheelSteps(e, state) {
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 24;
  else if (e.deltaMode === 2) dy *= 120;
  dy = Math.max(-120, Math.min(120, dy));
  const now = performance.now();
  if (now - (state.ts || 0) > 260 || (state.acc && Math.sign(dy) && Math.sign(dy) !== Math.sign(state.acc))) {
    state.acc = 0;
  }
  state.ts = now;
  state.acc = (state.acc || 0) + dy;
  const TH = 60;
  if (Math.abs(state.acc) < TH) return 0;
  const steps = Math.max(-2, Math.min(2, Math.trunc(state.acc / TH)));
  state.acc -= steps * TH;
  return steps;
}

function wheelAnchorRatio(e, el) {
  const svg = el.tagName === 'svg' ? el : el.querySelector('svg');
  const r = (svg || el).getBoundingClientRect();
  return r.width > 0 ? Math.max(0.05, Math.min(0.95, (e.clientX - r.left) / r.width)) : 0.5;
}

function scrollStageRight(el) {
  if (!el) return;
  requestAnimationFrame(() => { el.scrollLeft = el.scrollWidth; });
}

// =========================================================================
// Live OHLCV HUD & 60fps Crosshair Renderer
// =========================================================================

function updateKlineHud(hudEl, all, ind, absIdx) {
  if (!hudEl || !all || !all.length) return;
  const idx = Math.max(0, Math.min(all.length - 1, absIdx));
  const b = all[idx];
  const prevC = idx > 0 ? all[idx - 1][4] : b[1];
  const chg = prevC ? ((b[4] - prevC) / prevC * 100) : 0;
  const chgCls = b[4] >= b[1] ? 'neg' : 'pos'; // A股红涨绿跌 (注意CSS里 pos=green, neg=red)
  const chgColor = chg >= 0 ? '#ff7c82' : '#62d6a5';
  const m5 = ind.ma5[idx], m10 = ind.ma10[idx], m20 = ind.ma20[idx], m60 = ind.ma60[idx];
  const dif = ind.macd.dif[idx], dea = ind.macd.dea[idx], hist = ind.macd.hist[idx];

  const row1 = `<div class="kline-hud-row">
    <span class="k-date">${escHtml(b[0])}</span>
    <span><span class="k-lbl">开</span>${fmt(b[1])}</span>
    <span><span class="k-lbl">高</span>${fmt(b[2])}</span>
    <span><span class="k-lbl">低</span>${fmt(b[3])}</span>
    <span><span class="k-lbl">收</span><b style="color:${chgColor}">${fmt(b[4])}</b></span>
    <span style="color:${chgColor}">(${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%)</span>
    <span><span class="k-lbl">量</span>${fmtVol(b[5])}</span>
  </div>`;

  const maParts = [
    `<span class="k-ma5">MA5 ${fmt(m5)}</span>`,
    `<span class="k-ma10">MA10 ${fmt(m10)}</span>`,
    `<span class="k-ma20">MA20 ${fmt(m20)}</span>`,
  ];
  if (showMa60) maParts.push(`<span class="k-ma60">MA60 ${fmt(m60)}</span>`);
  let macdPart = '';
  if (showMacd && dif != null) {
    const hc = hist >= 0 ? '#ff7c82' : '#62d6a5';
    macdPart = `<span style="color:var(--line)">｜</span><span class="k-dif">DIF ${fmt(dif)}</span><span class="k-dea">DEA ${fmt(dea)}</span><span style="color:${hc}">MACD ${hist >= 0 ? '+' : ''}${fmt(hist)}</span>`;
  }
  let scorePart = '';
  const sp = ind.scoreTrack?.points?.[idx];
  if (sp && sp.val != null && Number.isFinite(Number(sp.val))) {
    const sv = Number(sp.val);
    const sCls = sv >= 15 ? 'k-score-pos' : sv <= -15 ? 'k-score-neg' : 'k-score-neu';
    if (sp.type === 'asset') {
      const subTxt = (sp.chan != null)
        ? ` <span style="color:var(--muted)">[缠${signed(sp.chan)} 蔡${signed(sp.tsai)} 道${signed(sp.dow)}]</span>`
        : '';
      scorePart = `<span style="color:var(--line)">｜</span><span><span class="k-lbl">历史分(${escHtml(sp.period)})</span><b class="${sCls}">${signed(sv)}</b>${subTxt}</span>`;
    } else {
      const stTag = sp.strict ? ' <span class="pos">严格</span>' : '';
      scorePart = `<span style="color:var(--line)">｜</span><span><span class="k-lbl">历史分</span><b class="${sCls}">${signed(sv)}</b> <span style="color:var(--muted)">[日${signed(sp.daily)} 周${signed(sp.weekly)}${stTag}]</span></span>`;
    }
  }
  hudEl.innerHTML = row1 + `<div class="kline-hud-row">${maParts.join('')}${macdPart}${scorePart}</div>`;
}

function updateCrosshair(stageEl, hudEl, geom, all, ind, e) {
  if (!stageEl || !geom || !all?.length || !ind) return;
  const svg = stageEl.querySelector('svg');
  const layer = svg?.querySelector('.crosshair-layer');
  if (!svg || !layer) return;
  const r = svg.getBoundingClientRect();
  if (!r.width || !r.height) return;

  const sx = (e.clientX - r.left) / r.width * geom.W;
  const sy = (e.clientY - r.top) / r.height * geom.H;
  const { p, W, H, priceBottom, lo, hi, step, start, visLen, plotBottom } = geom;

  if (sx < p.l || sx > W - p.r || sy < p.t || sy > plotBottom) {
    layer.innerHTML = '';
    updateKlineHud(hudEl, all, ind, start + visLen - 1);
    return;
  }

  const localIdx = Math.max(0, Math.min(visLen - 1, Math.floor((sx - p.l) / step)));
  const absIdx = Math.min(all.length - 1, start + localIdx);
  const cx = p.l + (localIdx + 0.5) * step;
  const b = all[absIdx];
  const closeY = p.t + (hi - b[4]) / (hi - lo || 1) * (priceBottom - p.t);

  let html = `<line class="cross-line" x1="${cx.toFixed(1)}" y1="${p.t}" x2="${cx.toFixed(1)}" y2="${plotBottom}"/>`;
  if (sy >= p.t && sy <= priceBottom) {
    const hoverPrice = hi - (sy - p.t) / (priceBottom - p.t) * (hi - lo);
    const pTxt = fmt(hoverPrice);
    html += `<line class="cross-line" x1="${p.l}" y1="${sy.toFixed(1)}" x2="${W - p.r}" y2="${sy.toFixed(1)}"/>`;
    html += `<rect class="cross-tag-bg" x="${W - p.r + 2}" y="${(sy - 10).toFixed(1)}" width="${p.r - 4}" height="20" rx="4"/>`;
    html += `<text class="cross-tag-txt" x="${W - p.r + 7}" y="${(sy + 4).toFixed(1)}">${escHtml(pTxt)}</text>`;
  } else if (geom.hasScorePanel && sy >= geom.scoreTop && sy <= geom.scoreBottom) {
    const hoverScore = Math.round(100 - (sy - geom.scoreTop) / (geom.scoreBottom - geom.scoreTop) * 200);
    html += `<line class="cross-line" x1="${p.l}" y1="${sy.toFixed(1)}" x2="${W - p.r}" y2="${sy.toFixed(1)}"/>`;
    html += `<rect class="cross-tag-bg" x="${W - p.r + 2}" y="${(sy - 10).toFixed(1)}" width="${p.r - 4}" height="20" rx="4"/>`;
    html += `<text class="cross-tag-txt" x="${W - p.r + 7}" y="${(sy + 4).toFixed(1)}">${signed(hoverScore)}</text>`;
  }
  html += `<circle cx="${cx.toFixed(1)}" cy="${closeY.toFixed(1)}" r="3.6" fill="#cbb27a" stroke="#080b11" stroke-width="1.4"/>`;
  if (geom.hasScorePanel && ind.scoreTrack?.points?.[absIdx]?.val != null) {
    const sv = Math.max(-100, Math.min(100, Number(ind.scoreTrack.points[absIdx].val)));
    const scoreY = geom.scoreTop + (100 - sv) / 200 * (geom.scoreBottom - geom.scoreTop);
    html += `<circle cx="${cx.toFixed(1)}" cy="${scoreY.toFixed(1)}" r="3.4" fill="#e7cf83" stroke="#080b11" stroke-width="1.3"/>`;
  }

  const dateLbl = b[0].length > 10 ? b[0].slice(5, 16) : b[0];
  const tagW = Math.max(76, dateLbl.length * 7.2 + 12);
  const tagX = Math.max(p.l, Math.min(W - p.r - tagW, cx - tagW / 2));
  html += `<rect class="cross-tag-bg" x="${tagX.toFixed(1)}" y="${H - 24}" width="${tagW.toFixed(1)}" height="20" rx="4"/>`;
  html += `<text class="cross-tag-txt" x="${(tagX + tagW / 2).toFixed(1)}" y="${H - 10}" text-anchor="middle">${escHtml(dateLbl)}</text>`;

  layer.innerHTML = html;
  updateKlineHud(hudEl, all, ind, absIdx);
}

function clearCrosshair(stageEl, hudEl, geom, all, ind) {
  const layer = stageEl?.querySelector('.crosshair-layer');
  if (layer) layer.innerHTML = '';
  if (geom && all?.length && ind) {
    updateKlineHud(hudEl, all, ind, Math.min(all.length - 1, geom.start + geom.visLen - 1));
  }
}

// =========================================================================
// Watchlist (Persistent localStorage)
// =========================================================================

function isStarred(type, code) {
  return watchlist.some(x => x.type === type && x.code === code);
}

function toggleStar(item) {
  const idx = watchlist.findIndex(x => x.type === item.type && x.code === item.code);
  if (idx >= 0) {
    watchlist.splice(idx, 1);
  } else {
    watchlist.unshift({
      type: item.type,
      code: item.code,
      name: item.name || item.code,
      category: item.category || '',
      industry: item.industry || '',
      addedAt: new Date().toISOString().slice(0, 10),
    });
  }
  saveWatchlist();
  syncWatchlistUI();
}

function syncWatchlistUI() {
  const tabBtn = $('#watchlistTabBtn');
  if (tabBtn) tabBtn.textContent = watchlist.length ? `★ 我的自选 (${watchlist.length})` : '★ 我的自选';

  const aBtn = $('#assetStarBtn');
  if (aBtn && current) {
    aBtn.classList.toggle('hidden', current.source === 'bt');
    const on = isStarred('asset', current.code);
    aBtn.classList.toggle('starred', on);
    aBtn.textContent = on ? '★ 已自选' : '☆ 自选';
  }

  const sBtn = $('#stockStarBtn');
  if (sBtn && stockCurrent) {
    const on = isStarred('stock', stockCurrent.code);
    sBtn.classList.toggle('starred', on);
    sBtn.textContent = on ? '★ 已自选' : '☆ 自选';
  }

  document.querySelectorAll('[data-star-type]').forEach(btn => {
    const on = isStarred(btn.dataset.starType, btn.dataset.starCode);
    btn.classList.toggle('starred', on);
    btn.textContent = on ? '★' : '☆';
    btn.title = on ? '移出我的自选' : '加入我的自选';
  });

  if (!$('#watchlistSheet').classList.contains('hidden')) {
    renderWatchlistPage();
  }
}

function renderWatchlistPage() {
  const assetCnt = watchlist.filter(x => x.type === 'asset').length;
  const stockCnt = watchlist.filter(x => x.type === 'stock').length;
  $('#watchlistSummary').innerHTML = `<b>★ 我的自选观察池</b>｜共收藏 ${watchlist.length} 个标的（期货/指数 ${assetCnt} 个，A股个股 ${stockCnt} 只）｜数据保存在当前浏览器本地，点击名称直达 K 线与分析。`;

  const items = watchlist.filter(x => wlFilter === 'all' || x.type === wlFilter);
  if (!items.length) {
    $('#watchlistTable').innerHTML = `<div class="wl-empty">当前${wlFilter === 'asset' ? '自选期货/指数' : wlFilter === 'stock' ? '自选 A 股' : '自选观察池'}为空。<br>可在「技术分析总表」、「K线与框架解释」、「全行业选股」或个股详情页点击 <b>☆</b> 收藏常用标的，也可在上方直接搜索任意 A 股。</div>`;
    return;
  }

  const allScreenMap = {};
  (window.HT_ALL_SCREEN?.industries || []).forEach(ind => {
    ind.items.forEach(it => { allScreenMap[it.code] = { ...it, industry: ind.name, indObj: ind }; });
  });
  const customMap = {};
  stockCustomHistory.forEach(s => { customMap[s.code] = s; });

  const rows = items.map(x => {
    if (x.type === 'asset') {
      const live = valid.find(a => a.code === x.code) || (window.HT_EXTERNAL_DATA?.items || []).find(a => a.code === x.code);
      const p = live?.periods?.[scorePeriod];
      const sc = p ? p.composite_score : (live?.score ?? null);
      const dir = p ? p.direction : (live?.direction || '—');
      return `<tr>
        <td class="left"><button class="asset-link" data-wl-open-asset="${escHtml(x.code)}">${escHtml(live?.name || x.name)}</button><small>${escHtml(x.code)}</small></td>
        <td><span class="fund-badge">期货/指数</span><small>${escHtml(live?.category || x.category || '外盘')}</small></td>
        <td class="nowrap"><b>${live ? fmt(live.close) : '—'}</b><small>${live?.end || ''}</small></td>
        <td>${sc != null ? `<span class="pill ${cls(sc)}">${escHtml(dir)} ${signed(sc)}</span>` : '—'}</td>
        <td class="summary">${escHtml(live?.note || '点击打开 K 线与周期分析')}</td>
        <td><button class="btn" data-wl-del-type="asset" data-wl-del-code="${escHtml(x.code)}">移除</button></td>
      </tr>`;
    } else {
      const live = customMap[x.code] || allScreenMap[x.code];
      return `<tr>
        <td class="left"><button class="asset-link" data-wl-open-stock="${escHtml(x.code)}" data-wl-open-name="${escHtml(x.name)}">${escHtml(live?.name || x.name)}</button><small>${escHtml(x.code)}</small></td>
        <td><span class="all-tag-live">A股个股</span><small>${escHtml(live?.industry || x.industry || '全市场')}</small></td>
        <td class="nowrap"><b>${live ? fmt(live.close) : '—'}</b><small>${live?.lastDate || ''}</small></td>
        <td>${live && live.rankScore != null ? `<span class="pill ${cls(live.rankScore)}">综合 ${signed(live.rankScore)}</span><small>日 ${signed(live.dailyScore)}｜周 ${signed(live.weeklyScore)}</small>` : '<span class="legend">点击实时分析</span>'}</td>
        <td class="summary">${escHtml(live?.reason || '点击实时拉取 K 线、技术评分与财务可视化')}</td>
        <td><button class="btn" data-wl-del-type="stock" data-wl-del-code="${escHtml(x.code)}">移除</button></td>
      </tr>`;
    }
  }).join('');

  $('#watchlistTable').innerHTML = `<table class="market-table">
    <thead><tr><th style="width:18%">名称 / 代码</th><th style="width:13%">类型 / 板块</th><th style="width:13%">最新收盘</th><th style="width:16%">评分 / 信号</th><th style="width:30%">状态 / 说明</th><th style="width:10%">操作</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

// =========================================================================
// Hero, Main Table & Tab Routing
// =========================================================================

$('#asOf').textContent = latest;
$('#generated').textContent = '生成 ' + DB.generatedAt;
$('#covered').textContent = `${valid.length} / ${DB.items.length}`;
$('#coverageText').textContent = `覆盖 ${new Set(valid.map(x => x.category)).size} 个板块`;

const pscore = x => x.status === 'ok' && x.periods[scorePeriod] ? x.periods[scorePeriod].composite_score : null;

function updateHero() {
  const longs = valid.filter(x => pscore(x) >= 15).sort((a, b) => pscore(b) - pscore(a));
  const shorts = valid.filter(x => pscore(x) <= -15).sort((a, b) => pscore(a) - pscore(b));
  const mixed = valid.filter(x => {
    const z = PERIODS.map(k => x.periods[k].composite_score);
    return Math.min(...z) < -14 && Math.max(...z) > 14;
  });
  $('#longCount').textContent = longs.length;
  $('#shortCount').textContent = shorts.length;
  $('#mixedCount').textContent = mixed.length;
  $('#strongest').textContent = longs[0] ? `${scorePeriod}最强 ${longs[0].name} ${signed(pscore(longs[0]))}` : '暂无';
  $('#weakest').textContent = shorts[0] ? `${scorePeriod}最弱 ${shorts[0].name} ${signed(pscore(shorts[0]))}` : '暂无';
}

const cats = ['全部', '黑色', '有色', '农产品', '能源化工', '非金属材料', '股指期货', '国债期货', '海外指数', 'A股行业指数'];
$('#filters').innerHTML =
  cats.map((x, i) => `<button class="btn ${i === 0 ? 'active' : ''}" data-cat="${x}">${x}</button>`).join('') +
  ['偏多', '偏空', '中性/分化'].map(x => `<button class="btn" data-dir="${x}">${x}</button>`).join('');

$('#scorePeriods').innerHTML = PERIODS.map((x, i) => `<button class="btn ${i === 0 ? 'active' : ''}" data-score-period="${x}">${x} · ${WINDOWS[x]}日</button>`).join('');
$('#analysisPeriods').innerHTML = PERIODS.map((x, i) => `<button class="btn ${i === 0 ? 'active' : ''}" data-analysis-period="${x}">${x}</button>`).join('');
$('#chartPeriods').innerHTML = [['D', '日K'], ['W', '周K'], ['M', '月K'], ['M30', '30分']].map((x, i) => `<button class="btn ${i === 0 ? 'active' : ''}" data-chart-mode="${x[0]}">${x[1]}</button>`).join('');

function periodCells(p) {
  if (!p) return '<td colspan="4" class="missing">数据不足</td>';
  const stop = p.mode === '等' ? '观察支撑/压力' : `防守 ${fmt(p.defense)}<br><small>结构 ${fmt(p.structure)}</small>`;
  return `<td class="score method ${cls(p.chan_score)}" title="${escHtml(p.chan_text)}">${signed(p.chan_score)}</td>
    <td class="score ${cls(p.tsai_score)}" title="${escHtml(p.tsai_text)}">${signed(p.tsai_score)}</td>
    <td class="score ${cls(p.dow_score)}" title="${escHtml(p.dow_text)}">${signed(p.dow_score)}</td>
    <td><span class="pill ${cls(p.composite_score)}">${p.direction} ${signed(p.composite_score)}</span><br><small>${stop}</small></td>`;
}

function filtered() {
  return DB.items.filter(x =>
    (category === '全部' || x.category === category) &&
    (!query || x.name.includes(query) || x.code.toLowerCase().includes(query.toLowerCase())) &&
    (directionFilter === '全部' ||
      (directionFilter === '偏多' && pscore(x) >= 15) ||
      (directionFilter === '偏空' && pscore(x) <= -15) ||
      (directionFilter === '中性/分化' && x.status === 'ok' && pscore(x) > -15 && pscore(x) < 15))
  ).sort((a, b) => (pscore(b) ?? -999) - (pscore(a) ?? -999));
}

function renderTable() {
  const rows = filtered().map((x, i) => {
    const starred = isStarred('asset', x.code);
    const starBtn = `<button class="star-inline ${starred ? 'starred' : ''}" data-star-type="asset" data-star-code="${escHtml(x.code)}" data-star-name="${escHtml(x.name)}" data-star-cat="${escHtml(x.category)}" title="${starred ? '移出我的自选' : '加入我的自选'}">${starred ? '★' : '☆'}</button>`;
    if (x.status !== 'ok') {
      return `<tr><td class="left"><div class="asset">${starBtn}<span class="asset-index">${String(i + 1).padStart(2, '0')}</span><span><button class="asset-link" data-open-chart="${x.code}" title="打开${x.name}K线">${x.name}</button><small>${x.code}</small></span></div></td><td class="category">${x.category}</td><td colspan="6" class="summary missing">${x.error || '无有效日K'}</td></tr>`;
    }
    return `<tr><td class="left"><div class="asset">${starBtn}<span class="asset-index">${String(i + 1).padStart(2, '0')}</span><span><button class="asset-link" data-open-chart="${x.code}" title="打开${x.name}K线">${x.name}</button><small>${x.code}</small></span></div></td><td class="category">${x.category}</td><td class="nowrap"><b>${fmt(x.close)}</b><br><small>${x.end}</small></td>${periodCells(x.periods[scorePeriod])}<td class="summary">${x.periods[scorePeriod].direction}｜${x.note}<br><small>${x.rowCount}条｜${x.start} 至 ${x.end}</small></td></tr>`;
  }).join('');

  $('#table').innerHTML = `<table class="market-table">
    <thead><tr><th>品种</th><th>板块</th><th>最新收盘</th><th>${scorePeriod}缠论</th><th>${scorePeriod}蔡森</th><th>${scorePeriod}道氏</th><th>综合信号/止损</th><th>周期研判与数据覆盖</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8">没有匹配品种</td></tr>'}</tbody>
  </table>`;
}

function setActiveTab(tabSheetId) {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x.dataset.sheet === tabSheetId));
}

function showSheet(sheetId, highlightTabId) {
  setActiveTab(highlightTabId || sheetId);
  document.querySelectorAll('.sheet').forEach(x => x.classList.add('hidden'));
  $('#' + sheetId).classList.remove('hidden');
}

async function openSheet(sheetId) {
  if (sheetId === 'stockSheet' && window.__allJump) {
    showSheet('stockSheet', stockReturnTab || 'allStockSheet');
  } else {
    showSheet(sheetId, sheetId);
  }

  if (sheetId === 'chartSheet') {
    if (view[chartMode].start == null) chartScrollLatest = true;
    $('#chartStage').textContent = '正在读取 ' + current.name + ' K线…';
    try {
      await ensureBars(current);
      renderChart(true);
    } catch (e) {
      $('#chartStage').textContent = '数据读取失败：' + e.message;
    }
  } else if (sheetId === 'externalSheet') {
    try {
      await ensureExternal();
      renderExternalPage();
    } catch (e) {
      $('#externalLoading').textContent = '外盘数据读取失败：' + e.message;
    }
  } else if (sheetId === 'macroSheet') {
    try {
      await ensureMacro();
      renderMacroPage();
    } catch (e) {
      $('#macroLoading').textContent = '宏观数据读取失败：' + e.message;
    }
  } else if (sheetId === 'stockSheet') {
    try {
      if (!window.__allJump) {
        const switched = stockSrc !== 'sw';
        stockSrc = 'sw';
        stockReturnTab = 'stockSheet';
        await ensureStockScreen();
        if (switched && window.HT_SW_SCREEN?.items?.length) {
          stockCurrent = window.HT_SW_SCREEN.items[0];
          resetStockView();
        } else if (stockView[stockMode]?.start == null) {
          stockScrollLatest = true;
        }
      }
      window.__allJump = false;
      renderStockPage();
    } catch (e) {
      $('#stockLoading').textContent = '选股数据读取失败：' + e.message;
    }
  } else if (sheetId === 'allStockSheet') {
    try {
      await ensureAllScreen();
      renderAllStockPage();
    } catch (e) {
      $('#allLoading').textContent = '全行业选股读取失败：' + e.message;
    }
  } else if (sheetId === 'btSheet') {
    renderBacktest();
  } else if (sheetId === 'paperSheet') {
    if (typeof window.renderPaper === 'function') window.renderPaper();
  } else if (sheetId === 'watchlistSheet') {
    renderWatchlistPage();
  }
}

document.querySelectorAll('.tab').forEach(b => {
  b.onclick = () => openSheet(b.dataset.sheet);
});

$('#table').onclick = e => {
  const star = e.target.closest('[data-star-type]');
  if (star) {
    e.stopPropagation();
    toggleStar({ type: star.dataset.starType, code: star.dataset.starCode, name: star.dataset.starName, category: star.dataset.starCat });
    return;
  }
  const b = e.target.closest('[data-open-chart]');
  if (!b) return;
  const chosen = valid.find(x => x.code === b.dataset.openChart);
  if (!chosen) return;
  window.btMarks = null;
  current = chosen;
  resetView();
  openSheet('chartSheet');
};

$('#filters').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.cat) {
    category = b.dataset.cat;
    document.querySelectorAll('[data-cat]').forEach(x => x.classList.toggle('active', x === b));
  } else {
    directionFilter = directionFilter === b.dataset.dir ? '全部' : b.dataset.dir;
    document.querySelectorAll('[data-dir]').forEach(x => x.classList.toggle('active', x.dataset.dir === directionFilter));
  }
  renderTable();
};

$('#scorePeriods').onclick = e => {
  const b = e.target.closest('[data-score-period]');
  if (!b) return;
  scorePeriod = b.dataset.scorePeriod;
  document.querySelectorAll('[data-score-period]').forEach(x => x.classList.toggle('active', x === b));
  updateHero();
  renderTable();
  renderAssetList();
};

$('#search').oninput = e => { query = e.target.value.trim(); renderTable(); };

// =========================================================================
// External Metals Page
// =========================================================================

function ensureExternal() {
  if (externalLoaded && window.HT_EXTERNAL_DATA) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/external.js?v=' + Date.now();
    s.onload = () => { externalLoaded = true; resolve(true); };
    s.onerror = () => reject(new Error('无法读取外盘数据分片'));
    document.head.appendChild(s);
  });
}

function renderExternalPage() {
  const d = window.HT_EXTERNAL_DATA;
  $('#externalLoading').classList.add('hidden');
  $('#externalPage').innerHTML = `<div class="card stock-summary"><b>外盘有色金属与黄金</b>｜${d.items.length}个品种｜数据源：${d.source}｜生成 ${d.generatedAt}<br>价格单位按品种分别标注；底稿没有成交量字段。点击品种名称进入可缩放、可画线的日K/周K/月K图。</div>
    <div class="card table-wrap"><table class="market-table">
      <thead><tr><th>品种</th><th>最新收盘</th><th>一周</th><th>一个月</th><th>一季度</th><th>半年</th><th>总分</th><th>技术分析</th></tr></thead>
      <tbody>${d.items.map(x => `<tr>
        <td><button class="asset-link" data-external-code="${x.code}">${x.name}</button><small>${x.code}</small></td>
        <td><b>${fmt(x.close)}</b><small>${x.end} · ${x.unit}</small></td>
        ${PERIODS.map(p => `<td class="${cls(x.periods[p].composite_score)}">${signed(x.periods[p].composite_score)}<small>缠${signed(x.periods[p].chan_score)}｜蔡${signed(x.periods[p].weinstein_score)}｜道${signed(x.periods[p].dow_score)}</small></td>`).join('')}
        <td class="${cls(x.score)}">${signed(x.score)}</td>
        <td>${x.direction}<small>${x.note}</small></td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  document.querySelectorAll('[data-external-code]').forEach(b => {
    b.onclick = () => {
      window.btMarks = null;
      current = d.items.find(x => x.code === b.dataset.externalCode);
      chartMode = 'D';
      resetView();
      openSheet('chartSheet');
    };
  });
}

// =========================================================================
// Strategy Backtest Page (btSheet)
// =========================================================================

let btCache = null;
let btNamesLoaded = false;
let btDateList = [];
let btDateIdx = 0;
let btTipEl = null;
window.stockNames = window.stockNames || {};

function ensureBtStockNames() {
  if (btNamesLoaded && Object.keys(window.stockNames).length) return Promise.resolve(window.stockNames);
  return fetch('backtest_data/stock_names.json?v=2')
    .then(r => (r.ok ? r.json() : {}))
    .then(m => { window.stockNames = m || {}; btNamesLoaded = true; return window.stockNames; })
    .catch(() => window.stockNames);
}

function loadBacktest() {
  if (btCache) return Promise.resolve(btCache);
  return fetch('backtest_data/backtest_result.json?v=' + Date.now())
    .then(r => {
      if (!r.ok) throw new Error('尚未生成回测结果（服务器还没跑完）');
      return r.json();
    })
    .then(d => { btCache = d; window.btCache = d; return d; });
}

function btTip() {
  if (!btTipEl) {
    btTipEl = document.createElement('div');
    btTipEl.id = 'btTip';
    btTipEl.style.cssText = 'position:fixed;pointer-events:none;background:rgba(16,21,30,.97);border:1px solid #263244;border-radius:8px;padding:8px 11px;font-size:12px;color:#edf1f7;z-index:99999;display:none;white-space:nowrap;line-height:1.6;box-shadow:0 6px 20px rgba(0,0,0,.5)';
    document.body.appendChild(btTipEl);
  }
  return btTipEl;
}

function btAttachHover(svg, W, H, pl, pr, n, dates, series, valFmt) {
  if (!svg || !n) return;
  let cross = svg.querySelector('.bt-cross');
  if (!cross) {
    cross = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    cross.setAttribute('class', 'bt-cross');
    cross.setAttribute('y1', 8);
    cross.setAttribute('y2', H - 8);
    cross.setAttribute('stroke', '#cbb27a');
    cross.setAttribute('stroke-dasharray', '3 3');
    cross.setAttribute('stroke-width', '1');
    cross.style.display = 'none';
    svg.appendChild(cross);
  }
  const tip = btTip();
  svg.addEventListener('mousemove', e => {
    const r = svg.getBoundingClientRect();
    const sx = (e.clientX - r.left) / r.width * W;
    const step = (W - pl - pr) / n;
    let i = Math.round((sx - pl) / step - 0.5);
    i = Math.max(0, Math.min(n - 1, i));
    const xp = pl + (i + 0.5) * step;
    cross.setAttribute('x1', xp);
    cross.setAttribute('x2', xp);
    cross.style.display = '';
    let html = `<b style="color:#cbb27a">${escHtml(dates[i])}</b>`;
    series.forEach(sv => {
      const v = sv.arr[i];
      if (v === undefined || v === null) return;
      html += `<br><span style="color:${sv.color}">●</span> ${escHtml(sv.name)}: <b>${valFmt(v)}</b>`;
    });
    tip.innerHTML = html;
    tip.style.display = 'block';
    const tw = tip.offsetWidth || 120;
    tip.style.left = Math.min(e.clientX + 14, window.innerWidth - tw - 12) + 'px';
    tip.style.top = (e.clientY + 16) + 'px';
  });
  svg.addEventListener('mouseleave', () => {
    tip.style.display = 'none';
    cross.style.display = 'none';
  });
}

function renderBacktest() {
  const el = $('#btStats');
  if (!el) return;
  el.innerHTML = '<div class="card metric"><span>状态</span><b>加载中…</b></div>';
  Promise.all([ensureBtStockNames(), loadBacktest()]).then(([, d]) => {
    const s = d.summary || {};
    const descEl = $('#btHeadDesc');
    if (descEl && s.start && s.end) {
      descEl.textContent = `全A股（申万31行业）＋ 核心ETF｜${s.start} 至 ${s.end}｜周度选股、每日管仓、T+1开盘成交｜单股上限15%、初始5%、最多30只`;
    }
    const P = v => (Number(v) * 100).toFixed(1) + '%';
    const C = v => Number(v) >= 0 ? '#ff7c82' : '#62d6a5';
    el.innerHTML = '<div class="bt-kpi">' + [
      ['总收益', P(s.total_return), C(s.total_return)],
      ['年化收益', P(s.annual), C(s.annual)],
      ['最大回撤', P(s.mdd), '#62d6a5'],
      ['夏普比率', s.sharpe, 'var(--text)'],
      ['期末净值', s.final_nav, 'var(--gold)'],
      ['年化波动', P(s.vol), 'var(--muted)'],
      ['日胜率', P(s.win_days), 'var(--text)'],
      ['交易次数', s.trades, 'var(--text)'],
    ].map(x => `<div class="cell"><span>${x[0]}</span><b style="color:${x[2]}">${x[1]}</b></div>`).join('') + '</div>';
    drawBtChart(d.nav || [], d.bench || [], d.bench_multi || [], d.nav_variants || []);
    drawBtEtfPos(d.nav || []);
    renderBtTrades(d.trades || []);
    initBtCalendar(d);
  }).catch(e => {
    el.innerHTML = `<div class="card metric"><span>状态</span><b style="color:#62d6a5">${escHtml(e.message)}</b></div>`;
  });
}

function drawBtChart(nav, bench, benchMulti, navVariants) {
  const box = $('#btChart');
  if (!box) return;
  if (!nav || nav.length < 2) { box.textContent = '暂无回测数据'; return; }
  const W = 1200, H = 380, p = { l: 62, r: 22, t: 18, b: 34 }, n = nav.length;
  const BC = { '沪深300': '#5a6b80', '创业板指': '#c77dff' };
  const BORDER = ['沪深300', '创业板指'];
  const multi = (benchMulti && benchMulti.length) ? benchMulti : (bench && bench.length ? [{ name: '沪深300', rows: bench }] : []);
  const VC = { '策略(无纳指)': '#ff9f43', '全仓纳指': '#4a9eff' };
  const vars = (navVariants || []).filter(v => v.name !== '策略(含纳指)');
  const allv = nav.map(x => x.nav);
  multi.forEach(bm => (bm.rows || []).forEach(r => allv.push(r.nav)));
  vars.forEach(v => (v.rows || []).forEach(r => allv.push(r.nav)));
  const mn = Math.min(...allv), mx = Math.max(...allv);
  const lo = mn - (mx - mn) * 0.06, hi = mx + (mx - mn) * 0.06;
  const X = i => p.l + (i / (n - 1)) * (W - p.l - p.r);
  const Y = v => p.t + (1 - (v - lo) / (hi - lo || 1)) * (H - p.t - p.b);
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = lo + (hi - lo) * k / 4, yy = Y(v);
    g += `<line x1="${p.l}" y1="${yy.toFixed(1)}" x2="${W - p.r}" y2="${yy.toFixed(1)}" stroke="#1e2836"/><text x="${p.l - 8}" y="${(yy + 4).toFixed(1)}" fill="#8f9bad" font-size="11" text-anchor="end">${v.toFixed(2)}</text>`;
  }
  [0, Math.floor(n / 3), Math.floor(n * 2 / 3), n - 1].forEach(i => {
    const anc = i === 0 ? 'start' : (i === n - 1 ? 'end' : 'middle');
    if (nav[i]) g += `<text x="${X(i).toFixed(1)}" y="${H - 9}" fill="#8f9bad" font-size="11" text-anchor="${anc}">${escHtml(nav[i].date)}</text>`;
  });
  const dmap = {};
  nav.forEach((x, i) => { dmap[x.date] = i; });
  multi.forEach(bm => {
    const color = BC[bm.name] || '#7a8a9a';
    const pts = [];
    (bm.rows || []).forEach(r => { const i = dmap[r.date]; if (i != null) pts.push([i, r.nav]); });
    if (pts.length < 2) return;
    const path = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
    g += `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.3" stroke-dasharray="5 3" opacity="0.85"/>`;
  });
  vars.forEach(v => {
    const color = VC[v.name] || '#8b95a5';
    const pts = [];
    (v.rows || []).forEach(r => { const i = dmap[r.date]; if (i != null) pts.push([i, r.nav]); });
    if (pts.length < 2) return;
    const path = pts.map(([i, vv], k) => `${k ? 'L' : 'M'}${X(i).toFixed(1)},${Y(vv).toFixed(1)}`).join('');
    g += `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.7"/>`;
  });
  const dline = nav.map((x, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(x.nav).toFixed(1)}`).join('');
  g += `<path d="${dline}L${X(n - 1).toFixed(1)},${H - p.b}L${p.l},${H - p.b}Z" fill="rgba(203,178,122,.075)"/><path d="${dline}" fill="none" stroke="#cbb27a" stroke-width="2.2"/>`;
  const names = BORDER.filter(nm => multi.some(b => b.name === nm));
  const legend = ['<span><i style="background:#cbb27a"></i>策略(含纳指)</span>']
    .concat(vars.map(v => `<span><i style="background:${VC[v.name] || '#8b95a5'}"></i>${v.name}</span>`))
    .concat(names.map(nm => `<span><i style="background:${BC[nm]}"></i>${nm}</span>`)).join('');
  box.innerHTML = `<div class="bt-legend">${legend}</div><svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto">${g}</svg>`;
  try {
    const series = [{ name: '策略(含纳指)', color: '#cbb27a', arr: nav.map(x => x.nav) }];
    vars.forEach(v => {
      const m = {}; (v.rows || []).forEach(r => { m[r.date] = r.nav; });
      series.push({ name: v.name, color: VC[v.name] || '#8b95a5', arr: nav.map(x => m[x.date]) });
    });
    names.forEach(nm => {
      const b = multi.find(x => x.name === nm); const m = {};
      (b.rows || []).forEach(r => { m[r.date] = r.nav; });
      series.push({ name: nm, color: BC[nm], arr: nav.map(x => m[x.date]) });
    });
    btAttachHover(box.querySelector('svg'), W, H, p.l, p.r, n, nav.map(x => x.date), series, v => Number(v).toFixed(3));
  } catch (_) {}
}

function btPosChart(boxId, nav, series, fixedMax, isExp) {
  const box = $('#' + boxId);
  if (!box || !nav.length) return;
  const W = 1200, H = 230, p = { l: 52, r: 16, t: 12, b: 24 }, n = nav.length;
  const val = (x, s) => (isExp ? (x.exp || 0) : ((x.w || {})[s.k] || 0));
  let hi = fixedMax || 0.02;
  if (!fixedMax) {
    series.forEach(s => nav.forEach(x => { const v = val(x, s); if (v > hi) hi = v; }));
    hi = Math.min(1, Math.ceil(hi * 20) / 20);
  }
  const X = i => p.l + i * ((W - p.l - p.r) / n);
  const Y = v => p.t + (1 - v / hi) * (H - p.t - p.b);
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = hi * k / 4, yy = Y(v);
    g += `<line x1="${p.l}" y1="${yy.toFixed(1)}" x2="${W - p.r}" y2="${yy.toFixed(1)}" stroke="#1e2836"/><text x="${p.l - 6}" y="${(yy + 4).toFixed(1)}" fill="#8f9bad" font-size="11" text-anchor="end">${(v * 100).toFixed(0)}%</text>`;
  }
  [0, Math.floor(n / 3), Math.floor(2 * n / 3), n - 1].forEach(i => {
    const anc = i === 0 ? 'start' : (i === n - 1 ? 'end' : 'middle');
    if (nav[i]) g += `<text x="${X(i).toFixed(1)}" y="${H - 7}" fill="#8f9bad" font-size="11" text-anchor="${anc}">${escHtml(nav[i].date)}</text>`;
  });
  series.forEach(s => {
    const pts = nav.map((x, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(val(x, s)).toFixed(1)}`).join('');
    g += `<path d="${pts}L${X(n - 1).toFixed(1)},${H - p.b}L${p.l},${H - p.b}Z" fill="${s.c}" fill-opacity="0.10"/>`;
    g += `<path d="${pts}" fill="none" stroke="${s.c}" stroke-width="1.5"/>`;
  });
  const stat = series.map(s => {
    const vs = nav.map(x => val(x, s));
    const mx = Math.max(...vs), av = vs.reduce((a, b) => a + b, 0) / n, hd = vs.filter(v => v > 0.001).length;
    return `${s.n} 最大${(mx * 100).toFixed(0)}% 平均${(av * 100).toFixed(1)}% 持仓${hd}天`;
  }).join(' · ');
  box.innerHTML = `<div class="bt-legend">${series.map(s => `<span><i style="background:${s.c}"></i>${escHtml(s.n)}</span>`).join('')}</div><div style="font-size:11.5px;color:var(--muted);margin-bottom:5px">${escHtml(stat)}</div><svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto">${g}</svg>`;
  btAttachHover(
    box.querySelector('svg'), W, H, p.l, p.r, n,
    nav.map(x => x.date),
    series.map(s => ({ name: s.n, color: s.c, arr: nav.map(x => val(x, s)) })),
    isExp ? (v => (v * 100).toFixed(1) + '%') : (v => (v * 100).toFixed(2) + '%'),
  );
}

function drawBtEtfPos(nav) {
  btPosChart('btPos1', nav, [{ k: '518880', n: '黄金ETF', c: '#cbb27a' }, { k: '513100', n: '纳指ETF', c: '#5a9fd4' }], 0.5, false);
  btPosChart('btPos2', nav, [
    { k: '510880', n: '红利ETF', c: '#62d6a5' },
    { k: '510300', n: '沪深300ETF', c: '#7a8fa8' },
    { k: '513500', n: '标普500ETF', c: '#e08a5a' },
    { k: '513030', n: '德国30ETF', c: '#9b7fd4' },
    { k: '159920', n: '恒生ETF', c: '#d47a9b' },
  ], 0.2, false);
  btPosChart('btPos3', nav, [{ k: '_exp', n: '总权益仓位', c: '#cbb27a' }], 1.0, true);
}

function btActLabel(act) {
  if (act === 'BUY') return '买入';
  if (act === 'ADD') return '加仓';
  if (act === 'REDUCE') return '减仓';
  return '卖出';
}

function initBtCalendar(d) {
  btDateList = (d.nav || []).map(x => x.date);
  window.btHoldByDate = {};
  (d.daily_hold || []).forEach((h, i) => {
    const dt = (d.nav[i] || {}).date;
    if (dt) window.btHoldByDate[dt] = h;
  });
  window.btTradeByDate = {};
  (d.trades || []).forEach(t => {
    (window.btTradeByDate[t.date] = window.btTradeByDate[t.date] || []).push(t);
  });
  const ys = $('#btYearSel'), ms = $('#btMonthSel');
  if (ys && !ys.options.length) {
    const years = [...new Set(btDateList.map(x => x.slice(0, 4)))].sort();
    ys.innerHTML = years.map(y => `<option value="${y}">${y}年</option>`).join('');
    ms.innerHTML = Array.from({ length: 12 }, (_, i) => `<option value="${String(i + 1).padStart(2, '0')}">${i + 1}月</option>`).join('');
  }
  const pv = $('#btPrevDay'), nx = $('#btNextDay'), lt = $('#btLastTradeDay');
  if (pv) pv.onclick = () => { if (btDateIdx > 0) showBtDay(btDateList[btDateIdx - 1]); };
  if (nx) nx.onclick = () => { if (btDateIdx < btDateList.length - 1) showBtDay(btDateList[btDateIdx + 1]); };
  if (lt) lt.onclick = () => { const t = (d.trades || []).slice(-1)[0]; if (t) showBtDay(t.date); };
  const jump = () => {
    const y = $('#btYearSel').value, m = $('#btMonthSel').value;
    const target = y + '-' + m;
    const cand = btDateList.filter(x => x.slice(0, 7) === target);
    if (cand.length) showBtDay(cand[cand.length - 1]);
    else alert(target + ' 无交易日');
  };
  if (ys) ys.onchange = jump;
  if (ms) ms.onchange = jump;
  const last = (d.trades || []).slice(-1)[0];
  showBtDay(last ? last.date : (btDateList[btDateList.length - 1] || ''));
}

function showBtDay(date) {
  if (!date || !btDateList.length) return;
  btDateIdx = btDateList.indexOf(date);
  if (btDateIdx < 0) {
    const near = btDateList.filter(x => x <= date).pop();
    btDateIdx = near ? btDateList.indexOf(near) : 0;
    date = btDateList[btDateIdx];
  }
  $('#btDayLabel').textContent = `${date} · 第${btDateIdx + 1}/${btDateList.length}个交易日`;
  const ys = $('#btYearSel'), ms = $('#btMonthSel');
  if (ys) ys.value = date.slice(0, 4);
  if (ms) ms.value = date.slice(5, 7);
  const hold = (window.btHoldByDate || {})[date] || [];
  const trs = (window.btTradeByDate || {})[date] || [];
  const gross = hold.reduce((a, x) => a + x[2], 0);
  const nm = c => (window.stockNames && window.stockNames[c]) || '';
  let h = '<div class="bt-day-grid">';
  h += `<div><div style="font-size:13px;color:var(--muted);margin-bottom:6px">当日持仓 ${hold.length} 只 · 总仓位 ${(gross * 100).toFixed(1)}%</div><div class="table-wrap" style="max-height:260px"><table class="bt-table"><thead><tr><th>代码</th><th>名称</th><th class="num">仓位</th></tr></thead><tbody>`;
  h += hold.slice().sort((a, b) => b[2] - a[2]).map(x => `<tr data-bt-code="${escHtml(x[0])}" style="cursor:pointer"><td style="color:var(--gold);font-weight:600">${escHtml(x[0])}</td><td>${escHtml(nm(x[0]))}</td><td class="num">${(x[2] * 100).toFixed(2)}%</td></tr>`).join('') || '<tr><td colspan="3" style="color:var(--muted)">空仓</td></tr>';
  h += '</tbody></table></div></div>';
  h += `<div><div style="font-size:13px;color:var(--muted);margin-bottom:6px">当日交易 ${trs.length} 笔</div><div class="table-wrap" style="max-height:260px"><table class="bt-table"><thead><tr><th>代码 / 名称</th><th>动作</th><th>原因</th><th class="num">价格</th><th class="num">仓位</th></tr></thead><tbody>`;
  h += trs.map(t => `<tr data-bt-code="${escHtml(t.code)}" style="cursor:pointer"><td style="color:var(--gold);font-weight:600">${escHtml(t.code)} <span style="color:var(--muted);font-size:11px;font-weight:400">${escHtml(nm(t.code))}</span></td><td style="color:${t.act === 'BUY' || t.act === 'ADD' ? '#ff7c82' : '#62d6a5'}">${btActLabel(t.act)}</td><td class="why">${escHtml(t.why || '')}</td><td class="num">${Number(t.px).toFixed(2)}</td><td class="num">${(t.w * 100).toFixed(0)}%</td></tr>`).join('') || '<tr><td colspan="5" style="color:var(--muted)">无交易</td></tr>';
  h += '</tbody></table></div></div></div>';
  $('#btDayBody').innerHTML = h;
}

function renderBtTrades(tr) {
  const box = $('#btTradesWrap');
  if (!box) return;
  if (!tr.length) { box.innerHTML = ''; return; }
  const stocks = (window.btCache && btCache.traded_codes) || [];
  const nm = c => (window.stockNames && window.stockNames[c]) || '';
  box.innerHTML = `<h3 style="margin:0 0 10px;font-size:14px">交易记录（共 ${tr.length} 笔 / ${stocks.length} 只标的）<span style="color:var(--muted);font-size:12px;font-weight:400"> · 点任意行看 K 线买卖点与仓位变化</span></h3>
    <div style="margin-bottom:10px"><input id="btSearch" class="search" placeholder="输入股票代码或名称筛选，如 600519 / 黄金" style="min-width:260px"></div>
    <div class="table-wrap" style="max-height:460px"><table class="bt-table"><thead><tr><th>日期</th><th>代码 / 名称</th><th>动作</th><th>原因</th><th class="num">价格</th><th class="num">仓位</th></tr></thead><tbody id="btTbody"></tbody></table></div>`;
  const draw = f => {
    const q = f.toLowerCase();
    const list = tr.filter(t => !q || String(t.code).toLowerCase().includes(q) || nm(t.code).toLowerCase().includes(q)).slice(-150).reverse();
    $('#btTbody').innerHTML = list.map(t => `<tr data-bt-code="${escHtml(t.code)}" style="cursor:pointer"><td>${escHtml(t.date)}</td><td style="color:var(--gold);font-weight:600">${escHtml(t.code)} <span style="color:var(--muted);font-size:11.5px;font-weight:400">${escHtml(nm(t.code))}</span></td><td style="color:${t.act === 'BUY' || t.act === 'ADD' ? '#ff7c82' : '#62d6a5'}">${btActLabel(t.act)}</td><td class="why">${escHtml(t.why || '')}</td><td class="num">${Number(t.px).toFixed(2)}</td><td class="num">${(t.w * 100).toFixed(0)}%</td></tr>`).join('')
      || '<tr><td colspan="6" style="color:var(--muted)">无匹配记录</td></tr>';
  };
  draw('');
  const inp = $('#btSearch');
  if (inp) inp.oninput = () => draw(inp.value.trim());
  const btSheetEl = $('#btSheet');
  if (btSheetEl && !btSheetEl.dataset.btClickBound) {
    btSheetEl.dataset.btClickBound = '1';
    btSheetEl.addEventListener('click', e => {
      const row = e.target.closest?.('tr[data-bt-code]');
      if (row) showBtStock(row.getAttribute('data-bt-code'));
    });
  }
}

async function showBtStock(code) {
  window.currentBtCode = code;
  try {
    const raw = await fetch(`backtest_data/bt_stock_bars/${encodeURIComponent(code)}.json?v=` + Date.now()).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
    if (!raw || !raw.length) { alert(code + ' 无K线数据'); return; }
    const bars = raw.map(r => [r[0], r[1], r[2], r[3], r[4], r[5] || 0]);
    window.btMarks = ((window.btCache && window.btCache.by_stock) || {})[code] || [];
    const nm = (window.stockNames && window.stockNames[code]) || code;
    current = { code, name: nm, category: '回测个股', bars, source: 'bt' };
    chartMode = 'D';
    document.querySelectorAll('[data-chart-mode]').forEach(x => x.classList.toggle('active', x.dataset.chartMode === 'D'));
    resetView();
    showSheet('chartSheet', 'btSheet');
    renderChart(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) {
    alert(code + ' K线加载失败：' + e.message);
  }
}

function drawBtPosCurve(bars, v) {
  const box = $('#btPosCurveBox');
  if (!box) return;
  if (!current || current.source !== 'bt' || !window.btMarks?.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  const byDate = {};
  window.btMarks.forEach(t => { (byDate[t.date] = byDate[t.date] || []).push(t); });
  let pz = 0;
  const ps = [];
  const all = allBars();
  for (let i = 0; i < all.length; i++) {
    (byDate[all[i][0]] || []).forEach(t => {
      if (t.act === 'BUY') pz = t.w;
      else if (t.act === 'ADD') pz += t.w;
      else if (t.act === 'REDUCE') pz *= (1 - t.w);
      else pz = 0;
    });
    ps.push(pz);
  }
  const vb = ps.slice(v.start, v.start + bars.length);
  if (!vb.length) { box.innerHTML = ''; return; }
  const W = 1200, H = 120, p2 = { l: 55, r: 86, t: 16, b: 20 }, n2 = bars.length;
  let maxP = 0.05;
  vb.forEach(x => { if (x > maxP) maxP = x; });
  maxP = Math.min(0.6, Math.ceil(maxP * 20) / 20);
  const step2 = (W - p2.l - p2.r) / Math.max(1, n2);
  const X = i => p2.l + (i + 0.5) * step2;
  const Y = n => p2.t + (1 - n / maxP) * (H - p2.t - p2.b);
  let g = `<rect x="${p2.l}" y="${p2.t}" width="${W - p2.l - p2.r}" height="${H - p2.t - p2.b}" fill="rgba(255,255,255,0.02)"/>`;
  let path = '';
  vb.forEach((v2, i) => { path += (i ? 'L' : 'M') + X(i).toFixed(1) + ',' + Y(v2).toFixed(1); });
  g += `<path d="${path}L${X(n2 - 1).toFixed(1)},${H - p2.b}L${X(0).toFixed(1)},${H - p2.b}Z" fill="#cbb27a" fill-opacity="0.16"/>`;
  g += `<path d="${path}" fill="none" stroke="#cbb27a" stroke-width="1.8"/>`;
  g += `<text x="${p2.l - 6}" y="${p2.t + 10}" fill="#8f9bad" font-size="10" text-anchor="end">持仓</text>`;
  g += `<text x="${W - p2.r + 7}" y="${(Y(maxP) + 4).toFixed(1)}" fill="#cbb27a" font-size="11">${(maxP * 100).toFixed(0)}%</text>`;
  g += `<text x="${W - p2.r + 7}" y="${H - p2.b}" fill="#8f9bad" font-size="11">0%</text>`;
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="display:block;width:100%;height:auto">${g}</svg>`;
}

// =========================================================================
// Macro Page
// =========================================================================

function ensureMacro() {
  if (macroLoaded && window.MACRO_DATA) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/macro.js?v=' + Date.now();
    s.onload = () => { macroLoaded = true; resolve(true); };
    s.onerror = () => reject(new Error('无法读取宏观数据分片'));
    document.head.appendChild(s);
  });
}

function macroScoreClass(v) { return v >= 15 ? 'pos' : v <= -15 ? 'neg' : 'neu'; }

function macroSvgContent(id) {
  const z = macroCharts[id];
  const data = z.rows.slice(z.start, z.start + z.count);
  const W = 760, H = 330, p = { l: 64, r: z.secondKey ? 70 : 24, t: 22, b: 48 };
  const vals = data.map(x => Number(x[z.key]) * (z.ratio ? 100 : 1));
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo || 1) * 0.08, min = lo - pad, max = hi + pad, rg = max - min;
  const x = i => p.l + i * (W - p.l - p.r) / Math.max(1, data.length - 1);
  const y = v => p.t + (max - v) / rg * (H - p.t - p.b);
  const path = data.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(vals[i]).toFixed(1)}`).join(' ');
  let grid = '';
  for (let i = 0; i < 6; i++) {
    const yy = p.t + i * (H - p.t - p.b) / 5, v = max - i * rg / 5;
    grid += `<line class="gridline" x1="${p.l}" y1="${yy}" x2="${W - p.r}" y2="${yy}"/><text class="axis" x="${p.l - 8}" y="${yy + 4}" text-anchor="end">${fmt(v)}${z.ratio ? '%' : ''}</text>`;
  }
  for (let i = 0; i < 6; i++) {
    const q = Math.round(i * (data.length - 1) / 5), xx = x(q);
    grid += `<line class="gridline" x1="${xx}" y1="${p.t}" x2="${xx}" y2="${H - p.b}"/><text class="axis" x="${xx}" y="${H - 17}" text-anchor="middle">${data[q].date.slice(0, 7)}</text>`;
  }
  let second = '', secondVals = [];
  if (z.secondKey) {
    secondVals = data.map(r => Number(r[z.secondKey]));
    const lo2 = Math.min(...secondVals), hi2 = Math.max(...secondVals), pad2 = (hi2 - lo2 || 1) * 0.08;
    const min2 = lo2 - pad2, max2 = hi2 + pad2, rg2 = max2 - min2;
    const y2 = v => p.t + (max2 - v) / rg2 * (H - p.t - p.b);
    const path2 = data.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y2(secondVals[i]).toFixed(1)}`).join(' ');
    for (let i = 0; i < 6; i++) {
      const yy = p.t + i * (H - p.t - p.b) / 5;
      grid += `<text class="axis" x="${W - p.r + 8}" y="${yy + 4}">${fmt(max2 - i * rg2 / 5)}</text>`;
    }
    second = `<path d="${path2}" fill="none" stroke="#63a9e8" stroke-width="2.1"/>`;
  }
  const points = data.map((r, i) => `<circle class="macro-hover-point" cx="${x(i)}" cy="${y(vals[i])}" r="6"><title>${r.date}｜有色 ${fmt(vals[i])}${z.secondKey ? `｜全部商品 ${fmt(secondVals[i])}` : ''}</title></circle>`).join('');
  return `${grid}<path d="${path}" fill="none" stroke="#cbb27a" stroke-width="2.2"/>${second}${points}`;
}

function macroLine(history, key = 'value', ratio = false) {
  const rows = (history || []).filter(x => Number.isFinite(Number(x[key])));
  if (!rows.length) return '<div class="macro-note">暂无历史数据</div>';
  const id = 'macroChart' + (++macroChartSeq), count = Math.min(260, rows.length);
  macroCharts[id] = { rows, key, ratio, count, start: Math.max(0, rows.length - count) };
  return `<svg class="macro-svg" data-macro-chart="${id}" viewBox="0 0 760 330" role="img">${macroSvgContent(id)}</svg>`;
}

function macroDualLine(history, key, secondKey) {
  const rows = (history || []).filter(x => Number.isFinite(Number(x[key])) && Number.isFinite(Number(x[secondKey])));
  if (!rows.length) return '<div class="macro-note">暂无历史数据</div>';
  const id = 'macroChart' + (++macroChartSeq), count = Math.min(260, rows.length);
  macroCharts[id] = { rows, key, secondKey, ratio: false, count, start: Math.max(0, rows.length - count) };
  return `<svg class="macro-svg" data-macro-chart="${id}" viewBox="0 0 760 330" role="img">${macroSvgContent(id)}</svg>`;
}

function bindMacroCharts() {
  document.querySelectorAll('[data-macro-chart]:not([data-bound])').forEach(svg => {
    svg.dataset.bound = '1';
    let dragState = null;
    const wState = { acc: 0, ts: 0 };
    const redraw = () => { svg.innerHTML = macroSvgContent(svg.dataset.macroChart); };
    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const steps = consumeWheelSteps(e, wState);
      if (!steps) return;
      const z = macroCharts[svg.dataset.macroChart], old = z.count;
      const delta = Math.max(2, Math.round(old * 0.06)) * steps;
      const next = Math.max(12, Math.min(z.rows.length, old + delta));
      const ratio = wheelAnchorRatio(e, svg);
      z.count = next;
      z.start = Math.max(0, Math.min(Math.round(z.start + (old - next) * ratio), z.rows.length - next));
      redraw();
    }, { passive: false });
    svg.addEventListener('pointerdown', e => {
      const z = macroCharts[svg.dataset.macroChart];
      dragState = { x: e.clientX, start: z.start };
      svg.setPointerCapture(e.pointerId);
      svg.style.cursor = 'grabbing';
    });
    svg.addEventListener('pointermove', e => {
      if (!dragState) return;
      const z = macroCharts[svg.dataset.macroChart];
      const delta = Math.round((dragState.x - e.clientX) / Math.max(1, svg.clientWidth) * z.count);
      z.start = Math.max(0, Math.min(dragState.start + delta, z.rows.length - z.count));
      redraw();
    });
    svg.addEventListener('pointerup', () => { dragState = null; svg.style.cursor = 'grab'; });
  });
}

function enrichMacroScores() {
  const hist = window.MACRO_DATA?.scoreHistory?.[macroPeriod] || [];
  const keys = ['overall', 'market', 'realUS', 'realChina', 'realOther', 'position'];
  document.querySelectorAll('.macro-score-card').forEach((card, i) => {
    if (!card.querySelector('svg') && hist.length) card.insertAdjacentHTML('beforeend', macroLine(hist, keys[i], false));
  });
}

function simplifyMacroLayout() {
  const page = $('#macroPage');
  if (!page || $('#macroMethodNote')) return;
  const toolbar = page.querySelector('.macro-toolbar');
  if (toolbar) toolbar.innerHTML = `<span>固定口径时间序列 · 不再按短期周期切换</span><span>数据源：${window.MACRO_DATA?.source || '宏观数据.xlsx'}</span>`;
  page.querySelector('.macro-data-grid')?.remove();
  const grid = page.querySelector('.macro-score-grid');
  if (grid) {
    const note = document.createElement('div');
    note.id = 'macroMethodNote';
    note.className = 'card foot';
    note.innerHTML = '<b>六项评分计算方法：</b>金融条件＝美元指数25%＋美国10年名义利率20%＋美国2年名义利率10%＋美国10年实际利率15%＋美国10年通胀预期15%＋美国5年通胀预期15%，全部反向计分。美国实体经济使用服务业/制造业PMI与失业率；中国实体经济使用克强指数、工业增加值及制造业/服务业PMI；其他实体经济使用日本和欧元区失业率、工业生产同比，失业率反向计分。持仓情绪＝有色持仓绝对量动量45%＋持仓占比动量55%。整体宏观情绪仍按金融条件45%＋原中美实体经济40%＋持仓情绪15%计算；地区拆分图用于展示内部结构。卡片数值与曲线最后一个点使用同一结果。';
    grid.insertAdjacentElement('afterend', note);
  }
}

function reorganizeMacroGroups() {
  if ($('#macroCoreGroups')) return;
  const title = [...document.querySelectorAll('#macroPage .macro-section-title')].find(x => x.textContent === '指标趋势');
  const grid = title?.nextElementSibling, d = window.MACRO_DATA;
  if (!title || !grid || !d) return;
  const card = x => {
    const p = x.periods?.[macroPeriod] || {};
    return `<article class="card macro-mini-card"><h3>${x.name}</h3><span>${x.latestDate || '—'} · 最新 ${fmt(x.latest)}</span>${macroLine(x.history, 'value', false)}<p class="${macroScoreClass(p.impactScore ?? p.score ?? 0)}">当前影响 ${signed(p.impactScore ?? p.score)}</p></article>`;
  };
  const groups = [
    ['中国实体经济', (d.realIndicators || []).filter(x => x.country === '中国')],
    ['美国实体经济', (d.realIndicators || []).filter(x => x.country === '美国')],
    ['美国货币与金融条件', d.indicators || []],
  ];
  const wrap = document.createElement('div');
  wrap.id = 'macroCoreGroups';
  wrap.innerHTML = groups.map(g => `<h2 class="macro-section-title">${g[0]}</h2><div class="macro-mini-grid">${g[1].map(card).join('')}</div>`).join('');
  title.replaceWith(wrap);
  grid.remove();
}

new MutationObserver(() => {
  enrichMacroScores();
  simplifyMacroLayout();
  reorganizeMacroGroups();
  bindMacroCharts();
}).observe($('#macroPage'), { childList: true });

function macroIndicatorTable(list) {
  return `<table class="macro-table"><thead><tr><th>指标</th><th>最新值</th><th>日期</th><th>${macroPeriod}影响</th></tr></thead><tbody>${(list || []).map(x => {
    const p = x.periods?.[macroPeriod] || {};
    return `<tr><td>${x.name}${x.country ? ` · ${x.country}` : ''}</td><td>${fmt(x.latest)}</td><td>${x.latestDate || '—'}</td><td class="${macroScoreClass(p.impactScore ?? p.score ?? 0)}">${signed(p.impactScore ?? p.score)}</td></tr>`;
  }).join('')}</tbody></table>`;
}

function macroExtras() {
  const groups = window.MACRO_EXTRA_DATA?.groups || [];
  return groups.map(g => `<h2 class="macro-section-title">${g.title}</h2><div class="macro-mini-grid">${g.series.map(s => `<article class="card macro-chart-card"><h3>${s.name}</h3><p class="macro-note">单位：${s.unit || '—'}｜最新日期 ${s.latestDate || '—'}</p>${macroLine(s.history, 'value', false)}</article>`).join('')}</div>`).join('');
}

function renderMacroPage() {
  const d = window.MACRO_DATA;
  if (!d) return;
  $('#macroLoading').style.display = 'none';
  const s = d.summary?.[macroPeriod] || {}, pos = d.position || {}, pp = pos.periods?.[macroPeriod] || {};
  const cards = [
    ['整体宏观情绪', s.score, s.direction],
    ['金融条件', s.marketScore, '市场与风险偏好'],
    ['美国实体经济', s.usRealScore, '美国增长动能'],
    ['中国实体经济', s.chinaRealScore, '中国增长动能'],
    ['其他实体经济', s.otherRealScore, '日本与欧元区增长动能'],
    ['持仓情绪', s.positionScore, pp.direction || '有色参与度'],
  ];
  $('#macroPage').innerHTML = `<div class="card macro-toolbar"><span>宏观周期</span><div class="period-picker">${['一周', '一个月', '一季度'].map(x => `<button class="btn ${x === macroPeriod ? 'active' : ''}" data-macro-period="${x}">${x}</button>`).join('')}</div><span>数据源：${d.source || '原宏观数据文件'}</span></div>
    <div class="macro-score-grid">${cards.map(x => `<article class="card macro-score-card"><span>${x[0]}</span><b class="${macroScoreClass(x[1] || 0)}">${signed(x[1])}</b><p>${x[2] || '—'}</p></article>`).join('')}</div>
    <div class="macro-chart-grid">
      <article class="card macro-chart-card"><h3>有色与全部商品总持仓</h3>${macroDualLine(pos.history, 'absolute', 'total')}<p class="macro-note"><span style="color:#cbb27a">有色持仓 ${fmt(pos.absolute)}</span>｜<span style="color:#63a9e8">全部商品 ${fmt(pos.total)}</span>｜左轴有色、右轴全部商品｜${pos.latestDate || '—'}</p></article>
      <article class="card macro-chart-card"><h3>有色持仓 / 全部品种持仓</h3>${macroLine(pos.history, 'ratio', true)}<p class="macro-note">最新 ${fmt((pos.ratio || 0) * 100)}%｜历史分位 ${fmt(pos.ratioPercentile)}%｜${pos.latestDate || '—'}</p></article>
    </div>
    <div class="macro-data-grid"><article class="card macro-data-card"><h3>中美实体经济</h3>${macroIndicatorTable(d.realIndicators)}</article><article class="card macro-data-card"><h3>金融条件与风险偏好</h3>${macroIndicatorTable(d.indicators)}</article></div>
    <h2 class="macro-section-title">指标趋势</h2>
    <div class="macro-mini-grid">${[...(d.realIndicators || []), ...(d.indicators || [])].map(x => {
      const p = x.periods?.[macroPeriod] || {};
      return `<article class="card macro-mini-card"><h3>${x.name}</h3><span>${x.latestDate || '—'} · 最新 ${fmt(x.latest)}</span>${macroLine(x.history, 'value', false)}<p class="${macroScoreClass(p.impactScore ?? p.score ?? 0)}">${macroPeriod}影响 ${signed(p.impactScore ?? p.score)}</p></article>`;
    }).join('')}</div>${macroExtras()}`;
  document.querySelectorAll('[data-macro-period]').forEach(b => { b.onclick = () => { macroPeriod = b.dataset.macroPeriod; renderMacroPage(); }; });
}

// =========================================================================
// All-Industry Screening & Full-Market Stock Search (Reusable Widget)
// =========================================================================

function ensureAllScreen() {
  if (allLoaded && window.HT_ALL_SCREEN) return Promise.resolve(true);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/all_screen.js?v=' + Date.now();
    s.onload = () => { allLoaded = true; res(true); };
    s.onerror = () => rej(new Error('无法读取全行业选股数据'));
    document.head.appendChild(s);
  });
}

function ensureAllBars(ind) {
  window.HT_ALL_BARS = window.HT_ALL_BARS || {};
  if (window.HT_ALL_BARS[ind.code]) return Promise.resolve(true);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = ind.barsFile + '?v=' + Date.now();
    s.onload = () => res(true);
    s.onerror = () => rej(new Error('K线读取失败'));
    document.head.appendChild(s);
  });
}

function ensureAllBars30(ind) {
  window.HT_ALL_BARS_30M = window.HT_ALL_BARS_30M || {};
  if (window.HT_ALL_BARS_30M[ind.code]) return Promise.resolve(true);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = ind.barsFile.replace(/\.js$/, '_30m.js') + '?v=' + Date.now();
    s.onload = () => res(true);
    s.onerror = () => rej(new Error('30分钟数据读取失败'));
    document.head.appendChild(s);
  });
}

let allSearchBusy = false;

async function analyzeCustomStock(codeOrQuery, hintName = '', refresh = false, opts = {}) {
  const q = String(codeOrQuery || '').trim();
  if (!q || allSearchBusy) return;
  allSearchBusy = true;
  const stEl = opts.statusEl || $('#allSearchStatus');
  const btn = opts.btnEl || $('#allStockAnalyzeBtn');
  if (opts.suggestEl) opts.suggestEl.classList.add('hidden');
  if (btn) { btn.disabled = true; btn.textContent = '分析中…'; }
  if (stEl) {
    stEl.classList.remove('err');
    stEl.textContent = `正在实时拉取 ${hintName ? hintName + '(' + q + ')' : q} K线并计算评分与基本面…`;
  }
  try {
    const url = '/api/stock/analyze?code=' + encodeURIComponent(q)
      + (hintName ? '&name=' + encodeURIComponent(hintName) : '')
      + (refresh ? '&refresh=1' : '');
    const resp = await fetch(url);
    const data = await resp.json().catch(() => ({ ok: false, error: '后端返回格式异常' }));
    if (!resp.ok || !data.ok) throw new Error(data.error || ('请求失败 HTTP ' + resp.status));

    const st = data.stock;
    st._elapsedMs = data.elapsedMs;
    st._cached = !!data.cached;
    st._generatedAt = data.generatedAt || '';
    if (data.fundamentals && st.code) {
      window.HT_FUND_ITEMS = window.HT_FUND_ITEMS || {};
      window.HT_FUND_ITEMS[st.code] = data.fundamentals;
    }
    stockCustomHistory = [st, ...stockCustomHistory.filter(x => x.code !== st.code)].slice(0, 20);
    stockSrc = 'custom';
    stockReturnTab = opts.returnTab || (stockReturnTab === 'watchlistSheet' ? 'watchlistSheet' : 'allStockSheet');
    stockCurrent = st;
    stockMode = 'D';
    resetStockView();
    if (stEl) stEl.textContent = '';
    window.__allJump = true;
    openSheet('stockSheet');
  } catch (err) {
    if (stEl) { stEl.classList.add('err'); stEl.textContent = '分析失败：' + (err.message || err); }
    else alert('分析失败：' + (err.message || err));
  } finally {
    allSearchBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = '实时分析'; }
  }
}

function attachStockSearch(inputSel, btnSel, suggestSel, statusSel, returnTab) {
  const inp = $(inputSel), btn = $(btnSel), sug = $(suggestSel), stEl = $(statusSel);
  if (!inp || inp.dataset.bound) return;
  inp.dataset.bound = '1';
  let timer = null, items = [], idx = -1;

  const hide = () => { if (sug) sug.classList.add('hidden'); idx = -1; };
  const trigger = (code, name) => {
    if (code && name) inp.value = `${code} ${name}`;
    hide();
    analyzeCustomStock(code, name, false, { statusEl: stEl, btnEl: btn, suggestEl: sug, returnTab });
  };
  const renderSug = () => {
    if (!sug) return;
    if (!items.length) {
      sug.innerHTML = '<div style="padding:10px;color:var(--muted);font-size:12.5px">未找到匹配的 A 股，可尝试输入6位代码或简称</div>';
      sug.classList.remove('hidden');
      return;
    }
    sug.innerHTML = items.map((it, i) => `<button type="button" class="all-suggest-item ${i === idx ? 'hl' : ''}" data-sug-i="${i}">
      <span class="all-suggest-main"><span class="all-suggest-code">${escHtml(it.code)}</span><span class="all-suggest-name">${escHtml(it.name)}</span><span class="all-suggest-mkt">${escHtml(it.market)}</span></span>
      ${it.inTop20 ? `<span class="fund-badge">${escHtml(it.industry)} #${it.rank}</span>` : '<span class="all-tag-live">实时分析</span>'}
    </button>`).join('');
    sug.classList.remove('hidden');
    sug.querySelectorAll('[data-sug-i]').forEach(b => {
      b.onmousedown = e => {
        e.preventDefault();
        const it = items[Number(b.dataset.sugI)];
        if (it) trigger(it.code, it.name);
      };
    });
  };
  const doSearch = async q => {
    try {
      const r = await fetch('/api/stock/search?q=' + encodeURIComponent(q) + '&limit=10');
      const d = await r.json();
      if (inp.value.trim() !== q) return;
      items = d.ok ? (d.items || []) : [];
      idx = items.length ? 0 : -1;
      renderSug();
    } catch (_) {}
  };

  inp.addEventListener('input', () => {
    const q = inp.value.trim();
    clearTimeout(timer);
    if (stEl && stEl.classList.contains('err')) stEl.textContent = '';
    if (!q) { items = []; hide(); return; }
    timer = setTimeout(() => doSearch(q), 180);
  });
  inp.addEventListener('focus', () => { if (items.length && inp.value.trim()) renderSug(); });
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); idx = (idx + 1) % items.length; renderSug(); return; }
    if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); idx = (idx - 1 + items.length) % items.length; renderSug(); return; }
    if (e.key === 'Escape') { hide(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (idx >= 0 && items[idx]) trigger(items[idx].code, items[idx].name);
      else { const raw = inp.value.trim().split(/\s+/)[0]; if (raw) trigger(raw, ''); }
    }
  });
  document.addEventListener('click', e => { if (!inp.closest('.all-search-box')?.contains(e.target)) hide(); });
  if (btn) {
    btn.onclick = () => {
      if (idx >= 0 && items[idx]) trigger(items[idx].code, items[idx].name);
      else { const raw = inp.value.trim().split(/\s+/)[0]; if (raw) trigger(raw, ''); else inp.focus(); }
    };
  }
}

function renderAllStockPage() {
  const d = window.HT_ALL_SCREEN;
  $('#allLoading').classList.add('hidden');
  $('#allPage').classList.remove('hidden');
  $('#allSummary').innerHTML = `<b>全行业选股 · 申万31个一级行业各前20</b>｜覆盖 ${d.industries.length} 个行业｜生成 ${d.generatedAt}<br>规则与申万有色一致：日线收于20/60日均线上方、20日线向上；周线近5周站上10周线或周动能转正优先；按 日线×0.48＋周线×0.52 排名，不足20只按"日线为正→其余"补位。支持在下方搜索<b>全市场任意A股</b>实时生成同口径技术分析与财务可视化。`;

  attachStockSearch('#allStockSearchInput', '#allStockAnalyzeBtn', '#allStockSuggest', '#allSearchStatus', 'allStockSheet');

  const sel = $('#allIndustrySel');
  if (!sel.options.length) {
    sel.innerHTML = d.industries.map(x => `<option value="${x.code}">${x.name}（严格${x.strict}/共${x.items.length}）</option>`).join('');
    sel.onchange = () => { allInd = d.industries.find(i => i.code === sel.value); renderAllTable(); };
  }
  if (!allInd) { allInd = d.industries[0]; sel.value = allInd.code; }

  if (!$('#allTable').dataset.bound) {
    $('#allTable').dataset.bound = '1';
    $('#allTable').onclick = async e => {
      const star = e.target.closest('[data-star-type]');
      if (star) {
        e.stopPropagation();
        toggleStar({ type: 'stock', code: star.dataset.starCode, name: star.dataset.starName, industry: star.dataset.starInd });
        return;
      }
      const b = e.target.closest('[data-all-code]');
      if (!b) return;
      const it = allInd.items.find(x => x.code === b.dataset.allCode);
      if (!it) return;
      $('#allTable').querySelectorAll('tr').forEach(t => t.classList.remove('sel'));
      b.closest('tr')?.classList.add('sel');
      stockSrc = 'all';
      stockReturnTab = 'allStockSheet';
      stockAllInd = allInd;
      stockCurrent = it;
      stockMode = 'D';
      resetStockView();
      try { await ensureStockBars(it); } catch (err) { alert('K线读取失败：' + err.message); return; }
      window.__allJump = true;
      openSheet('stockSheet');
    };
  }
  renderAllTable();
}

function renderAllTable() {
  if (!allInd) return;
  $('#allTable').innerHTML = `<table class="market-table all-table">
    <thead><tr><th>排名</th><th>名称</th><th>代码</th><th>收盘</th><th>日线分</th><th>周线分</th><th>排名分</th><th>标记</th><th>启动原因</th></tr></thead>
    <tbody>${allInd.items.map(x => {
      const starred = isStarred('stock', x.code);
      return `<tr>
        <td>${x.rank}</td>
        <td class="left"><div class="asset"><button class="star-inline ${starred ? 'starred' : ''}" data-star-type="stock" data-star-code="${escHtml(x.code)}" data-star-name="${escHtml(x.name)}" data-star-ind="${escHtml(allInd.name)}" title="${starred ? '移出我的自选' : '加入我的自选'}">${starred ? '★' : '☆'}</button><button class="asset-link" data-all-code="${x.code}">${escHtml(x.name)}</button></div></td>
        <td><small>${x.code}</small></td>
        <td>${fmt(x.close)}</td>
        <td class="${cls(x.dailyScore)}">${signed(x.dailyScore)}</td>
        <td class="${cls(x.weeklyScore)}">${signed(x.weeklyScore)}</td>
        <td class="${cls(x.rankScore)}">${signed(x.rankScore)}</td>
        <td>${x.strictMatch ? '<b class="pos">严格</b>' : (x.substitute ? '<small class="neu">补位</small>' : '')}</td>
        <td><small>${escHtml(x.reason)}</small></td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
}

// =========================================================================
// Fundamentals Visualization (Line Charts + Annual Report Intro + Segments)
// =========================================================================

function ensureFundamentals() {
  if (fundLoaded && window.HT_FUNDAMENTALS) return Promise.resolve(true);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/fundamentals.js?v=' + Date.now();
    s.onload = () => { fundLoaded = true; res(true); };
    s.onerror = () => rej(new Error('基本面数据读取失败'));
    document.head.appendChild(s);
  });
}

function ensureStockFund(code) {
  window.HT_FUND_ITEMS = window.HT_FUND_ITEMS || {};
  if (window.HT_FUND_ITEMS[code]) return Promise.resolve(window.HT_FUND_ITEMS[code]);
  if (window.HT_FUNDAMENTALS?.data?.[code]) return Promise.resolve({ meta: window.HT_FUNDAMENTALS, item: window.HT_FUNDAMENTALS.data[code] });
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/fundamentals/' + code + '.js?v=' + Date.now();
    s.onload = () => {
      if (window.HT_FUND_ITEMS[code]) res(window.HT_FUND_ITEMS[code]);
      else ensureFundamentals().then(() => res({ meta: window.HT_FUNDAMENTALS || {}, item: (window.HT_FUNDAMENTALS?.data || {})[code] || null })).catch(rej);
    };
    s.onerror = () => ensureFundamentals().then(() => res({ meta: window.HT_FUNDAMENTALS || {}, item: (window.HT_FUNDAMENTALS?.data || {})[code] || null })).catch(rej);
    document.head.appendChild(s);
  });
}

function fmtYi(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v), a = Math.abs(n);
  if (a === 0) return '0';
  if (a >= 100) return n.toFixed(1) + '亿';
  if (a >= 1) return n.toFixed(2) + '亿';
  return (n * 10000).toFixed(0) + '万';
}

function fmtDivAmt(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (n === 0) return '0元';
  if (n >= 100) return n.toFixed(1) + '亿';
  if (n >= 1) return n.toFixed(2) + '亿';
  const wan = n * 10000;
  if (wan >= 100) return Math.round(wan).toLocaleString('zh-CN') + '万';
  if (wan >= 1) return wan.toFixed(1) + '万';
  return Math.round(n * 1e8).toLocaleString('zh-CN') + '元';
}

function fmtPct(v, signedFlag = false) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return (signedFlag && n > 0 ? '+' : '') + n.toFixed(1) + '%';
}

function normalizeFund(f, payload) {
  if (!f) return null;
  const isYi = payload && payload.unit === 'yi';
  const scale = v => v == null ? null : (isYi ? Number(v) : Number(v) / 1e8);
  const years = (f.years || []).map(r => ({
    y: String(r.y),
    rev: scale(r.rev),
    np: scale(r.np),
    gm: r.gm == null ? null : Number(r.gm),
    roe: r.roe == null ? null : Number(r.roe),
    div: r.div == null ? null : Number(r.div),
    divPlan: r.divPlan || '',
  }));
  return { ...f, latestRevYi: scale(f.latestRev), latestNpYi: scale(f.latestNp), years };
}

function buildLineChartSvg({ labels, series, unit = '', zeroLine = false, areaFill = false, valFmt, tipFmt, height = 195 }) {
  const W = 460, H = height, pl = 48, pr = 18, pt = 24, pb = 28, padX = 18, w = W - pl - pr, h = H - pt - pb;
  const allVals = [];
  series.forEach(s => s.values.forEach(v => { if (v != null && Number.isFinite(v)) allVals.push(v); }));
  if (!allVals.length) return '<div class="fund-main" style="margin:20px 0;text-align:center">暂无有效数据</div>';
  let mn = Math.min(...allVals), mx = Math.max(...allVals);
  if (zeroLine) { mn = Math.min(0, mn); mx = Math.max(0, mx); }
  if (mn === mx) { const pad = Math.abs(mn) * 0.15 || 1; mn -= pad; mx += pad; }
  else { const pad = (mx - mn) * 0.16; mx += pad; mn = (mn >= 0 && !zeroLine) ? Math.max(0, mn - pad * 0.5) : mn - pad; }
  const rg = (mx - mn) || 1, n = labels.length;
  const xs = i => n <= 1 ? pl + w / 2 : pl + padX + i * (w - 2 * padX) / (n - 1);
  const ys = v => pt + h - ((v - mn) / rg) * h;
  const gid = 'fg' + Math.random().toString(36).slice(2, 8);
  let defs = '';
  if (areaFill && series.length === 1) {
    const c = series[0].color;
    defs = `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${c}" stop-opacity="0.28"/><stop offset="100%" stop-color="${c}" stop-opacity="0.01"/></linearGradient></defs>`;
  }
  let svg = `<svg class="fund-svg" viewBox="0 0 ${W} ${H}" role="img">${defs}`;
  for (let g = 0; g <= 3; g++) {
    const yy = pt + h - (h * g / 3), val = mn + rg * g / 3;
    const tickTxt = valFmt ? valFmt(val, true) : (Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(1));
    svg += `<line x1="${pl}" y1="${yy.toFixed(1)}" x2="${W - pr}" y2="${yy.toFixed(1)}" stroke="#1e2938" stroke-width="1"/>`;
    svg += `<text x="${pl - 6}" y="${(yy + 4).toFixed(1)}" fill="#8fa0b5" font-size="11.5" text-anchor="end">${escHtml(tickTxt)}</text>`;
  }
  if (zeroLine && mn < 0 && mx > 0) {
    const zy = ys(0);
    svg += `<line x1="${pl}" y1="${zy.toFixed(1)}" x2="${W - pr}" y2="${zy.toFixed(1)}" stroke="#4c5d73" stroke-width="1.2" stroke-dasharray="4 3"/>`;
  }
  const labelStep = n > 8 ? 2 : 1;
  labels.forEach((lb, i) => {
    if ((i % labelStep === 0) || (i === n - 1)) {
      svg += `<text x="${xs(i).toFixed(1)}" y="${H - 7}" fill="#8fa0b5" font-size="11.5" text-anchor="middle">${escHtml(lb.length === 4 ? lb.slice(2) + '年' : lb)}</text>`;
    }
  });
  const showValLabels = series.length === 1 && n <= 12;
  const valLabelStep = n > 7 ? 2 : 1;
  series.forEach(s => {
    let d = '', area = '', segPts = [];
    const flush = () => {
      if (!segPts.length) return;
      d += segPts.map((p, idx) => (idx ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
      if (areaFill && series.length === 1 && segPts.length >= 2) {
        const baseY = zeroLine && mn < 0 && mx > 0 ? ys(0) : pt + h;
        area += `M${segPts[0][0].toFixed(1)} ${baseY.toFixed(1)} ` + segPts.map(p => `L${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ') + ` L${segPts.at(-1)[0].toFixed(1)} ${baseY.toFixed(1)} Z `;
      }
      segPts = [];
    };
    s.values.forEach((v, i) => { if (v != null && Number.isFinite(v)) segPts.push([xs(i), ys(v)]); else flush(); });
    flush();
    if (area) svg += `<path d="${area}" fill="url(#${gid})"/>`;
    if (d) svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`;
    s.values.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) return;
      const cx = xs(i), cy = ys(v);
      const dotColor = s.signColor ? (v >= 0 ? '#ff7c82' : '#62d6a5') : s.color;
      const tip = tipFmt ? tipFmt(s, i, v) : `${labels[i]} ${s.name}：${valFmt ? valFmt(v, false) : v.toFixed(2) + unit}`;
      svg += `<circle class="fund-pt" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.8" fill="${dotColor}" stroke="#0b1017" stroke-width="1.4"><title>${escHtml(tip)}</title></circle>`;
      if (showValLabels && (i % valLabelStep === 0 || i === n - 1)) {
        const txt = valFmt ? valFmt(v, false) : (v.toFixed(1) + unit);
        const ly = cy < pt + 16 ? cy + 16 : cy - 9;
        const anc = i === 0 ? 'start' : (i === n - 1 ? 'end' : 'middle');
        const lx = i === 0 ? Math.max(pl + 2, cx - 6) : (i === n - 1 ? Math.min(W - pr, cx + 6) : cx);
        svg += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" fill="#dce4ef" font-size="11" text-anchor="${anc}">${escHtml(txt)}</text>`;
      }
    });
  });
  return svg + '</svg>';
}

function fundCharts(f) {
  const ys = (f.years || []).slice(-12);
  if (ys.length < 2) return '';
  const labels = ys.map(r => r.y);
  const yoy = (arr, i) => {
    if (i <= 0 || arr[i] == null || arr[i - 1] == null || Math.abs(arr[i - 1]) < 1e-6) return '';
    const g = (arr[i] - arr[i - 1]) / Math.abs(arr[i - 1]) * 100;
    return `（同比 ${g > 0 ? '+' : ''}${g.toFixed(1)}%）`;
  };
  const revArr = ys.map(r => r.rev), npArr = ys.map(r => r.np), gmArr = ys.map(r => r.gm), roeArr = ys.map(r => r.roe), divArr = ys.map(r => r.div);
  const latY = ys.at(-1);

  const revSvg = buildLineChartSvg({
    labels, areaFill: true,
    series: [{ name: '营业总收入', color: '#60a5fa', values: revArr }],
    valFmt: (v, isAxis) => isAxis ? (Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1)) : (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)),
    tipFmt: (s, i, v) => `${labels[i]}年 营业总收入：${fmtYi(v)}${yoy(revArr, i)}`,
  });
  const npSvg = buildLineChartSvg({
    labels, zeroLine: true, areaFill: true,
    series: [{ name: '归母净利润', color: '#ff7c82', signColor: true, values: npArr }],
    valFmt: (v, isAxis) => isAxis ? (Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1)) : (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)),
    tipFmt: (s, i, v) => `${labels[i]}年 归母净利润：${fmtYi(v)}${yoy(npArr, i)}`,
  });
  const profSeries = [];
  if (gmArr.some(v => v != null)) profSeries.push({ name: '毛利率', color: '#a78bfa', values: gmArr });
  if (roeArr.some(v => v != null)) profSeries.push({ name: 'ROE', color: '#fbbf24', values: roeArr });
  const profSvg = buildLineChartSvg({
    labels, zeroLine: true, unit: '%', series: profSeries,
    valFmt: (v, isAxis) => isAxis ? v.toFixed(0) + '%' : v.toFixed(1) + '%',
    tipFmt: (s, i, v) => `${labels[i]}年 ${s.name}：${v.toFixed(2)}%`,
  });
  const maxDiv = Math.max(...divArr.map(v => v || 0), 0);
  const useWan = maxDiv > 0 && maxDiv < 1;
  const divVals = divArr.map(v => v == null ? null : (useWan ? v * 10000 : v));
  const divUnit = useWan ? '万元' : '亿元';
  const divSvg = buildLineChartSvg({
    labels, areaFill: true,
    series: [{ name: '现金分红金额', color: '#62d6a5', values: divVals }],
    valFmt: (v, isAxis) => {
      if (useWan) return isAxis ? Math.round(v).toString() : (v === 0 ? '0' : Math.round(v) + '万');
      return isAxis ? (v >= 10 ? v.toFixed(0) : v.toFixed(1)) : (v === 0 ? '0' : (v >= 100 ? v.toFixed(0) : v.toFixed(2)));
    },
    tipFmt: (s, i) => {
      const raw = divArr[i] || 0, pl = ys[i].divPlan;
      return `${labels[i]}年度 现金分红总额：${fmtDivAmt(raw)}${pl ? '｜方案：' + pl : ''}`;
    },
  });
  const revSub = latY?.rev != null ? `最新(${latY.y}) ${fmtYi(latY.rev)}` : '';
  const npSub = latY?.np != null ? `最新(${latY.y}) ${fmtYi(latY.np)}` : '';
  const profLeg = profSeries.map(s => {
    const lv = [...s.values].reverse().find(v => v != null);
    return `<span class="fund-legend-item"><i class="fund-dot" style="background:${s.color}"></i>${s.name}${lv != null ? ' ' + lv.toFixed(1) + '%' : ''}</span>`;
  }).join('');
  const sumDiv = divArr.reduce((a, b) => a + (b || 0), 0);
  const divSub = sumDiv > 0 ? `近${ys.length}年累计分红 ${fmtDivAmt(sumDiv)}` : '近年度暂无现金分红';

  return `<div class="fund-sec">
    <div class="fund-sec-hd"><h4>核心财务与现金分红趋势（年报折线图）</h4><span class="fund-chart-sub">悬停圆点查看精确数值与同比</span></div>
    <div class="fund-chart-grid">
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">营业总收入（亿元）</span><span class="fund-chart-sub">${revSub}</span></div>${revSvg}</div>
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">归母净利润（亿元）</span><span class="fund-chart-sub">${npSub}</span></div>${npSvg}</div>
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">毛利率 / ROE（%）</span><div class="fund-chart-legend">${profLeg}</div></div>${profSvg}</div>
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">年度现金分红金额（${divUnit}）</span><span class="fund-chart-sub">${divSub}</span></div>${divSvg}</div>
    </div>
  </div>`;
}

function renderSegmentsHtml(f, dim, periodIdx) {
  const segs = f.segments || {};
  const dimMeta = [['byProduct', '按产品'], ['byIndustry', '按行业'], ['byRegion', '按地区']].filter(([k]) => segs[k]?.items?.length);
  if (!dimMeta.length) return '';
  const activeDim = (dim && segs[dim]?.items?.length) ? dim : dimMeta[0][0];
  const seg = segs[activeDim];
  const periods = seg.periods || [];
  const annIndices = [];
  periods.forEach((p, idx) => { if (!p.endsWith('H1')) annIndices.push(idx); });
  const trendIdx = annIndices.length >= 2 ? annIndices : periods.map((_, i) => i);
  const trendLabels = trendIdx.map(i => periods[i]);
  const topItems = seg.items.slice(0, 5);

  const revSeries = topItems.map((it, k) => ({ name: it.name, color: SEG_COLORS[k % SEG_COLORS.length], values: trendIdx.map(i => it.rev[i]) }));
  const gmSeries = topItems.map((it, k) => ({ name: it.name, color: SEG_COLORS[k % SEG_COLORS.length], values: trendIdx.map(i => it.gm[i]) })).filter(s => s.values.some(v => v != null));

  const segRevSvg = trendLabels.length >= 2 ? buildLineChartSvg({
    labels: trendLabels, series: revSeries,
    valFmt: (v, isAxis) => isAxis ? (v >= 10 ? v.toFixed(0) : v.toFixed(1)) : v.toFixed(2) + '亿',
    tipFmt: (s, i, v) => {
      const pIdx = trendIdx[i], it = topItems.find(x => x.name === s.name), rt = it?.ratio?.[pIdx];
      return `${trendLabels[i]}年 ${s.name}：营收 ${fmtYi(v)}${rt != null ? '（占比 ' + rt.toFixed(1) + '%）' : ''}`;
    },
  }) : '';

  const segGmSvg = (trendLabels.length >= 2 && gmSeries.length) ? buildLineChartSvg({
    labels: trendLabels, zeroLine: true, unit: '%', series: gmSeries,
    valFmt: (v, isAxis) => isAxis ? v.toFixed(0) + '%' : v.toFixed(1) + '%',
    tipFmt: (s, i, v) => `${trendLabels[i]}年 ${s.name} 毛利率：${v.toFixed(1)}%`,
  }) : '';

  const legendHtml = topItems.map((it, k) => `<span class="fund-legend-item"><i class="fund-dot" style="background:${SEG_COLORS[k % SEG_COLORS.length]}"></i>${escHtml(it.name)}</span>`).join('');
  const defPIdx = annIndices.length ? annIndices.at(-1) : (periods.length - 1);
  const pIdx = (periodIdx != null && periodIdx >= 0 && periodIdx < periods.length) ? periodIdx : defPIdx;
  const pName = periods[pIdx];
  const prevAnnIdx = (!pName.endsWith('H1') && annIndices.indexOf(pIdx) > 0) ? annIndices[annIndices.indexOf(pIdx) - 1] : -1;
  const pLabel = p => p.endsWith('H1') ? p.slice(0, 4) + '中报' : p + '年报';

  const rows = seg.items.map((it, k) => {
    const rv = it.rev[pIdx];
    if (rv == null) return '';
    const ct = it.cost?.[pIdx], rt = it.ratio?.[pIdx], gm = it.gm?.[pIdx];
    const pRv = prevAnnIdx >= 0 ? it.rev[prevAnnIdx] : null, pGm = prevAnnIdx >= 0 ? it.gm?.[prevAnnIdx] : null;
    const revYoy = (pRv != null && pRv > 0) ? ((rv - pRv) / pRv * 100) : null;
    const gmDiff = (gm != null && pGm != null) ? (gm - pGm) : null;
    const col = SEG_COLORS[k % SEG_COLORS.length];
    const barW = rt != null ? Math.max(0, Math.min(100, rt)) : 0;
    return `<tr>
      <td><span class="fund-dot" style="background:${col};margin-right:6px"></span>${escHtml(it.name)}</td>
      <td>${fmtYi(rv)}</td>
      <td class="col-ratio">${rt != null ? `<span class="fund-ratio-cell"><span>${rt.toFixed(1)}%</span><span class="fund-seg-bar"><i style="width:${barW}%;background:${col}"></i></span></span>` : '—'}</td>
      <td>${ct != null ? fmtYi(ct) : '—'}</td>
      <td>${gm != null ? gm.toFixed(1) + '%' : '—'}</td>
      <td class="${revYoy == null ? '' : (revYoy >= 0 ? 'pos' : 'neg')}">${revYoy != null ? fmtPct(revYoy, true) : '—'}</td>
      <td class="${gmDiff == null ? '' : (gmDiff >= 0 ? 'pos' : 'neg')}">${gmDiff != null ? ((gmDiff > 0 ? '+' : '') + gmDiff.toFixed(1) + 'pct') : '—'}</td>
    </tr>`;
  }).filter(Boolean).join('');

  return `<div class="fund-sec" id="fundSegBox">
    <div class="fund-sec-hd">
      <h4>历史营业收入构成与毛利率拆分</h4>
      <div class="fund-tabs">${dimMeta.map(([k, lb]) => `<button class="btn ${k === activeDim ? 'active' : ''}" data-seg-dim="${k}">${lb}</button>`).join('')}</div>
    </div>
    ${segRevSvg ? `<div class="fund-chart-legend" style="margin-bottom:8px">${legendHtml}</div>
    <div class="fund-chart-grid">
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">主营业务历史营收趋势（亿元）</span><span class="fund-chart-sub">历年年报 Top${topItems.length}</span></div>${segRevSvg}</div>
      <div class="fund-chart-box"><div class="fund-chart-top"><span class="fund-chart-title">主营业务历史毛利率趋势（%）</span><span class="fund-chart-sub">历年年报 Top${topItems.length}</span></div>${segGmSvg || '<div class="fund-main" style="margin:24px 0;text-align:center">该维度未披露分项毛利率</div>'}</div>
    </div>` : ''}
    <div class="fund-seg-table-wrap">
      <div class="fund-chart-top" style="margin-bottom:8px">
        <span class="fund-chart-title">${pLabel(pName)} · 营业收入与毛利率明细</span>
        <div class="fund-tabs">${periods.slice().reverse().map(p => { const idx = periods.indexOf(p); return `<button class="btn ${idx === pIdx ? 'active' : ''}" data-seg-p="${idx}">${pLabel(p)}</button>`; }).join('')}</div>
      </div>
      <table class="fund-table">
        <thead><tr><th>业务 / 产品</th><th>营业收入</th><th class="col-ratio">营收占比</th><th>营业成本</th><th>毛利率</th><th>营收同比</th><th>毛利率变动</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7" style="text-align:center;color:var(--muted)">该报告期暂无分项数据</td></tr>'}</tbody>
      </table>
    </div>
  </div>`;
}

function renderStockFund(code) {
  const el = $('#stockFund');
  if (!el) return;
  el.innerHTML = '<div class="fund-main">正在读取基本面…</div>';
  ensureStockFund(code).then(res => {
    if (stockCurrent && stockCurrent.code !== code) return;
    const payload = res?.meta || window.HT_FUNDAMENTALS || {};
    const raw = res?.item || (window.HT_FUNDAMENTALS?.data || {})[code];
    if (!raw) {
      el.innerHTML = '<div class="fund-main">暂未收录该股基本面（覆盖范围为各行业前20名）</div>';
      return;
    }
    const f = normalizeFund(raw, payload);
    let h = `<div class="fund-head"><h3>基本面与财务可视化${f.industry ? `<span class="fund-badge">${escHtml(f.industry)}</span>` : ''}</h3><span class="fund-chart-sub">数据来源：${escHtml(payload.source || '东财F10 / 定期报告')}｜更新 ${escHtml(payload.generatedAt || '—')}</span></div>`;

    const kv = [];
    if (f.pe != null) kv.push(`<div class="fund-kv-item"><span>PE (TTM)</span><b>${Number(f.pe).toFixed(1)}</b>${f.mcap != null ? `<small>总市值 ${fmtYi(f.mcap)}</small>` : ''}</div>`);
    else if (f.mcap != null) kv.push(`<div class="fund-kv-item"><span>总市值</span><b>${fmtYi(f.mcap)}</b></div>`);
    if (f.latestRevYi != null) kv.push(`<div class="fund-kv-item"><span>最新营收</span><b>${fmtYi(f.latestRevYi)}</b><small>${escHtml(f.latestPeriod || '最新报告期')}</small></div>`);
    if (f.latestNpYi != null) kv.push(`<div class="fund-kv-item"><span>最新归母净利</span><b class="${f.latestNpYi >= 0 ? 'pos' : 'neg'}">${fmtYi(f.latestNpYi)}</b><small>${escHtml(f.latestPeriod || '最新报告期')}</small></div>`);
    if (f.divLatest && f.divLatest.amt > 0) {
      kv.push(`<div class="fund-kv-item"><span>最近年度分红金额</span><b class="pos">${fmtDivAmt(f.divLatest.amt)}</b><small>${escHtml(f.divLatest.y)}年${f.divLatest.plan ? ' · ' + escHtml(f.divLatest.plan) : ''}</small></div>`);
    } else if (f.years.length) {
      kv.push('<div class="fund-kv-item"><span>最近年度分红金额</span><b>0元</b><small>近年度无现金分红</small></div>');
    }
    if (kv.length) h += `<div class="fund-kv">${kv.join('')}</div>`;

    if (f.main || f.review) {
      const revFull = f.review || '', revLong = revFull.length > 260, revShort = revLong ? revFull.slice(0, 260) + '…' : revFull;
      h += `<div class="fund-intro">
        <div class="fund-intro-hd"><b>主营产品与年报经营介绍</b>${f.reviewDate ? `<span class="fund-badge">定期报告 · ${escHtml(f.reviewDate)}</span>` : ''}</div>
        ${f.main ? `<div class="fund-intro-txt"><b style="color:var(--text)">公司概况：</b>${escHtml(f.main)}</div>` : ''}
        ${revFull ? `<div class="fund-intro-txt ${f.main ? 'fund-intro-sub' : ''}"><b style="color:var(--text)">定期报告主营产品介绍：</b><span id="fundRevTxt">${escHtml(revShort)}</span>${revLong ? '<button class="fund-toggle" id="fundRevToggle">展开全文 ▾</button>' : ''}</div>` : ''}
      </div>`;
    }

    if (f.years.length) h += fundCharts(f);

    const dvs = (f.dividends || []).filter(x => x.amt > 0 || x.plan);
    if (dvs.length) {
      h += `<details class="fund-details"><summary>查看历次现金分红金额与方案明细（共 ${dvs.length} 笔）</summary><div style="overflow:auto;margin-top:8px"><table class="fund-table"><thead><tr><th>报告期</th><th>分红方案</th><th>现金分红总额</th><th>进度</th></tr></thead><tbody>${dvs.slice().reverse().map(x => `<tr><td>${escHtml(x.report || '—')}</td><td style="text-align:left">${escHtml(x.plan || '—')}</td><td class="pos">${x.amt != null ? fmtDivAmt(x.amt) : '—'}</td><td>${escHtml(x.prog || '—')}</td></tr>`).join('')}</tbody></table></div></details>`;
    }

    h += `<div id="fundSegWrap">${renderSegmentsHtml(f, null, null)}</div>`;
    el.innerHTML = h;

    const tgl = $('#fundRevToggle');
    if (tgl && f.review) {
      let exp = false;
      tgl.onclick = () => {
        exp = !exp;
        $('#fundRevTxt').textContent = exp ? f.review : (f.review.slice(0, 260) + '…');
        tgl.textContent = exp ? '收起 ▴' : '展开全文 ▾';
      };
    }

    let curDim = null, curPIdx = null;
    const bindSeg = () => {
      const wrap = $('#fundSegWrap');
      if (!wrap) return;
      wrap.querySelectorAll('[data-seg-dim]').forEach(b => {
        b.onclick = () => { curDim = b.dataset.segDim; curPIdx = null; wrap.innerHTML = renderSegmentsHtml(f, curDim, curPIdx); bindSeg(); };
      });
      wrap.querySelectorAll('[data-seg-p]').forEach(b => {
        b.onclick = () => { curPIdx = Number(b.dataset.segP); wrap.innerHTML = renderSegmentsHtml(f, curDim, curPIdx); bindSeg(); };
      });
    };
    bindSeg();
  }).catch(e => { el.innerHTML = '<div class="fund-main">基本面读取失败：' + escHtml(e.message) + '</div>'; });
}

// =========================================================================
// Historical Score Replay & Evaluation Card (Futures/Indices & A-Shares)
// =========================================================================

function ensureScoreHistory(type, code) {
  const key = `${type}|${code}`;
  if (histScoreCache.has(key)) {
    const entry = histScoreCache.get(key);
    return entry.ok ? Promise.resolve(entry.data) : Promise.reject(new Error(entry.error));
  }
  if (histScoreInflight.has(key)) return histScoreInflight.get(key);

  const p = fetch(`/api/history/score?type=${encodeURIComponent(type)}&code=${encodeURIComponent(code)}&days=500`)
    .then(r => r.json().catch(() => ({ ok: false, error: '历史评分响应格式异常' })).then(d => {
      if (!r.ok || !d.ok) throw new Error(d.error || `HTTP ${r.status}`);
      histScoreCache.set(key, { ok: true, data: d });
      return d;
    }))
    .catch(err => {
      const msg = err?.message || String(err);
      histScoreCache.set(key, { ok: false, error: msg });
      throw new Error(msg);
    })
    .finally(() => {
      histScoreInflight.delete(key);
    });
  histScoreInflight.set(key, p);
  return p;
}

function alignScoreSeries(all, histData, mode, periodKey) {
  if (!histData?.ok || !all?.length || mode === 'M30') return null;
  const dates = histData.series?.dates || [];
  if (!dates.length) return null;
  const dMap = new Map();
  dates.forEach((d, i) => dMap.set(d, i));

  const findIdx = dStr => {
    if (dMap.has(dStr)) return dMap.get(dStr);
    if (mode === 'W' || mode === 'M') {
      if (dStr < dates[0]) return -1;
      let lo = 0, hi = dates.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (dates[mid] <= dStr) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return ans;
    }
    return -1;
  };

  const isAsset = histData.type === 'asset';
  const scoresArr = isAsset ? (histData.series.scores?.[periodKey] || []) : (histData.series.rank || []);
  const subObj = isAsset ? histData.series.sub?.[periodKey] : null;
  const points = all.map(b => {
    const hi = findIdx(String(b[0]).slice(0, 10));
    if (hi < 0 || scoresArr[hi] == null) return null;
    if (isAsset) {
      return {
        type: 'asset',
        period: periodKey,
        val: Number(scoresArr[hi]),
        chan: subObj?.chan?.[hi],
        tsai: subObj?.tsai?.[hi],
        dow: subObj?.dow?.[hi],
      };
    }
    return {
      type: 'stock',
      val: Number(scoresArr[hi]),
      daily: histData.series.daily?.[hi],
      weekly: histData.series.weekly?.[hi],
      strict: !!histData.series.strict?.[hi],
    };
  });

  if (!points.some(x => x != null)) return null;
  return {
    type: histData.type,
    label: isAsset
      ? `历史评分轨迹（${periodKey} · -100~+100）`
      : '历史综合评分（-100~+100｜绿点=严格符合）',
    points,
    range: histData.range || [dates[0], dates.at(-1)],
  };
}

function bucketOfScore(v) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  if (n < -50) return '[-100,-50)';
  if (n < -15) return '[-50,-15)';
  if (n <= 15) return '[-15,+15]';
  if (n <= 50) return '(+15,+50]';
  return '(+50,+100]';
}

function fmtRet(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function fmtWin(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return `${Number(v).toFixed(1)}%`;
}

function retTone(v) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  return Number(v) > 0 ? 'pos' : Number(v) < 0 ? 'neg' : 'neu';
}

function flipTone(v) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  return n >= 15 ? 'neg' : n >= 5 ? 'neu' : 'pos';
}

function renderBucketsTable(buckets, curBucket) {
  return `<div class="hist-table-wrap">
    <div class="hist-sec-title"><span>历史评分区间 vs 后续真实收益（零未来函数）</span><span class="hist-sub">按当日收盘评分分组，检验高分是否显著优于低分</span></div>
    <table class="hist-table">
      <thead><tr><th>评分区间</th><th>样本天数</th><th>5日均收益</th><th>5日胜率</th><th>20日均收益</th><th>20日胜率</th><th>20日盈亏比</th><th>20日中位MAE</th></tr></thead>
      <tbody>${(buckets || []).map(b => {
        const isCur = b.bucket === curBucket;
        const d5 = b.d5 || {}, d20 = b.d20 || {};
        const nTxt = d20.n || d5.n || 0;
        return `<tr class="${isCur ? 'hist-cur-row' : ''}">
          <td><b>${escHtml(b.bucket)}</b>${isCur ? '<span class="hist-tag hist-tag-cur">当前</span>' : ''}</td>
          <td>${nTxt}</td>
          <td class="${retTone(d5.mean)}">${fmtRet(d5.mean)}</td>
          <td>${fmtWin(d5.win)}</td>
          <td class="${retTone(d20.mean)}"><b>${fmtRet(d20.mean)}</b></td>
          <td>${fmtWin(d20.win)}</td>
          <td>${d20.plr != null ? Number(d20.plr).toFixed(2) : '—'}</td>
          <td class="${d20.mae != null && d20.mae <= -5 ? 'neg' : ''}">${fmtRet(d20.mae)}</td>
        </tr>`;
      }).join('')}</tbody>
    </table>
  </div>`;
}

function renderAssetHistoryCard() {
  const el = $('#chartHistScore');
  if (!el || !current) return;
  const d = chartHistData;
  if (!d || d.code !== current.code) return;
  const periods = ['总分', '一周', '一个月', '一季度', '半年'];
  if (!d.stats?.[chartHistPeriod]) chartHistPeriod = '一周';
  const st = d.stats[chartHistPeriod];
  if (!st) { el.innerHTML = '<div class="hist-sub">暂无历史评分统计</div>'; return; }

  const curScore = chartHistPeriod === '总分'
    ? current.score
    : current.periods?.[chartHistPeriod]?.composite_score;
  const curBk = bucketOfScore(curScore);
  const kpi5 = chartHistPeriod === '总分'
    ? `<div class="hist-kv-item"><span>高分(≥50) 20日盈亏比</span><b>${st.high20d?.plr != null ? Number(st.high20d.plr).toFixed(2) : '—'}</b><small>20日中位最大先亏 ${fmtRet(st.high20d?.mae)}</small></div>`
    : `<div class="hist-kv-item"><span>多头防守位20日触发率</span><b class="${st.defHit20Pct != null && st.defHit20Pct >= 65 ? 'neg' : 'neu'}">${fmtWin(st.defHit20Pct)}</b><small>偏多信号后20日内触及防守位比例</small></div>`;

  const evs = st.recentEvents || [];
  const evRows = evs.map(ev => {
    const flipped = ev.nextScore != null && ev.nextScore < 0;
    const dropped = !flipped && ev.nextScore != null && ev.nextScore < 15;
    const tag = flipped
      ? '<span class="hist-tag hist-tag-flip">次日翻负</span>'
      : dropped ? '<span class="hist-tag hist-tag-drop">掉出偏多</span>' : '';
    return `<tr>
      <td>${escHtml(ev.date)}</td>
      <td>${fmt(ev.close)}</td>
      <td class="${cls(ev.score)}"><b>${signed(ev.score)}</b></td>
      <td class="${ev.nextScore != null ? cls(ev.nextScore) : ''}">${ev.nextScore != null ? signed(ev.nextScore) : '—'}${tag}</td>
      <td>${ev.streak} 天</td>
      <td class="${retTone(ev.ret5)}">${fmtRet(ev.ret5)}</td>
      <td class="${retTone(ev.ret20)}"><b>${fmtRet(ev.ret20)}</b></td>
      <td class="${ev.mae20 != null && ev.mae20 <= -5 ? 'neg' : ''}">${fmtRet(ev.mae20)}</td>
    </tr>`;
  }).join('');

  el.innerHTML = `<div class="hist-head">
      <h3>历史评分检验 · ${escHtml(current.name)} <span class="fund-badge">零未来函数逐日回放</span></h3>
      <div class="hist-head-right">
        <div class="fund-tabs">${periods.map(p => `<button class="btn ${p === chartHistPeriod ? 'active' : ''}" data-asset-hist-p="${p}">${p}</button>`).join('')}</div>
        <span class="hist-sub">${escHtml(d.range?.[0] || '')} 至 ${escHtml(d.range?.[1] || '')} · ${d.obs}日</span>
      </div>
    </div>
    <div class="hist-kv">
      <div class="hist-kv-item"><span>单日评分跳变（稳定性）</span><b>均值 ${st.meanJump} 分</b><small>90%分位跳变 ${st.p90Jump} 分（越小越稳定）</small></div>
      <div class="hist-kv-item"><span>高分(≥50)次日翻脸率</span><b class="${flipTone(st.ge50NextNegPct)}">${fmtWin(st.ge50NextNegPct)}</b><small>次日变负｜掉出偏多 ${fmtWin(st.ge50NextDropPct)}（样本 ${st.ge50Count} 天）</small></div>
      <div class="hist-kv-item"><span>偏多信号平均持续</span><b>${st.avgBullStreak != null ? st.avgBullStreak + ' 天' : '—'}</b><small>单次维持 ≥+15 分的平均连续天数</small></div>
      <div class="hist-kv-item"><span>高分(≥50) 5日 / 20日收益</span><b class="${retTone(st.high20d?.mean)}">${fmtRet(st.high5d?.mean)} / ${fmtRet(st.high20d?.mean)}</b><small>胜率 ${fmtWin(st.high5d?.win)} / ${fmtWin(st.high20d?.win)}｜样本 ${st.high20d?.n || 0} 天</small></div>
      ${kpi5}
    </div>
    ${renderBucketsTable(st.buckets, curBk)}
    <details class="fund-details">
      <summary>查看最近 ${evs.length} 次高分（≥50）新触发实绩与次日变化</summary>
      <div style="overflow:auto;margin-top:8px"><table class="hist-table">
        <thead><tr><th>触发日期</th><th>触发收盘</th><th>触发分</th><th>次日分</th><th>偏多持续</th><th>5日收益</th><th>20日收益</th><th>20日最大先亏</th></tr></thead>
        <tbody>${evRows || '<tr><td colspan="8" style="text-align:center;color:var(--muted)">近 500 个交易日内未出现 ≥50 分的新触发信号</td></tr>'}</tbody>
      </table></div>
    </details>
    <div class="hist-note">说明：每个历史日期仅使用当日及之前 K 线严格重算评分（零未来函数）；最大先亏（MAE）＝信号触发后 20 个交易日内最低价相对触发收盘价的最大回撤中位数。</div>`;

  el.querySelectorAll('[data-asset-hist-p]').forEach(b => {
    b.onclick = () => {
      chartHistPeriod = b.dataset.assetHistP;
      if (PERIODS.includes(chartHistPeriod)) {
        analysisPeriod = chartHistPeriod;
        document.querySelectorAll('[data-analysis-period]').forEach(x => x.classList.toggle('active', x.dataset.analysisPeriod === analysisPeriod));
        renderAnalysis();
      }
      renderAssetHistoryCard();
      drawChart();
    };
  });
}

function loadAndRenderAssetHistory(item) {
  const el = $('#chartHistScore');
  if (!el || !item) return;
  if (item.source === 'bt') {
    chartHistData = null;
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  const key = `asset|${item.code}`;
  const cached = histScoreCache.get(key);
  if (cached?.ok) {
    chartHistData = cached.data;
    renderAssetHistoryCard();
    return;
  }
  chartHistData = null;
  el.innerHTML = `<div class="hist-head"><h3>历史评分检验 · ${escHtml(item.name)} <span class="fund-badge">计算中</span></h3><span class="hist-sub">正在逐日无未来函数回放近 500 个交易日历史评分…</span></div>`;
  ensureScoreHistory('asset', item.code).then(data => {
    if (!current || current.code !== item.code) return;
    chartHistData = data;
    renderAssetHistoryCard();
    drawChart();
  }).catch(err => {
    if (!current || current.code !== item.code) return;
    el.innerHTML = `<div class="hist-head"><h3>历史评分检验 · ${escHtml(item.name)}</h3><span class="hist-sub">暂不可用：${escHtml(err.message)}</span></div>`;
  });
}

function renderStockHistoryCard() {
  const el = $('#stockHistScore');
  if (!el || !stockCurrent) return;
  const d = stockHistData;
  if (!d || d.code !== stockCurrent.code) return;
  const st = d.stats;
  if (!st) { el.innerHTML = '<div class="hist-sub">暂无历史评分统计</div>'; return; }

  const curBk = bucketOfScore(stockCurrent.rankScore);
  const evs = st.recentEvents || [];
  const evRows = evs.map(ev => {
    const flipped = (ev.nextScore != null && ev.nextScore < 0) || (ev.nextDaily != null && ev.nextDaily < 0);
    const dropped = !flipped && ev.nextScore != null && ev.nextScore < 15;
    const tag = flipped
      ? '<span class="hist-tag hist-tag-flip">次日翻负</span>'
      : dropped ? '<span class="hist-tag hist-tag-drop">次日回落</span>' : '';
    const typeTag = ev.strict
      ? '<span class="hist-tag hist-tag-strict">严格符合</span>'
      : '<span class="hist-tag hist-tag-hi">高分≥50</span>';
    return `<tr>
      <td>${escHtml(ev.date)}</td>
      <td>${typeTag}</td>
      <td>${fmt(ev.close)}</td>
      <td class="${cls(ev.score)}"><b>${signed(ev.score)}</b> <small style="color:var(--muted)">(${signed(ev.daily)}/${signed(ev.weekly)})</small></td>
      <td class="${ev.nextScore != null ? cls(ev.nextScore) : ''}">${ev.nextScore != null ? signed(ev.nextScore) : '—'}${ev.nextDaily != null ? ` <small style="color:var(--muted)">(日${signed(ev.nextDaily)})</small>` : ''}${tag}</td>
      <td>${ev.streak} 天</td>
      <td class="${retTone(ev.ret5)}">${fmtRet(ev.ret5)}</td>
      <td class="${retTone(ev.ret20)}"><b>${fmtRet(ev.ret20)}</b></td>
      <td class="${ev.mae20 != null && ev.mae20 <= -5 ? 'neg' : ''}">${fmtRet(ev.mae20)}</td>
    </tr>`;
  }).join('');

  el.innerHTML = `<div class="hist-head">
      <h3>历史评分检验 · ${escHtml(stockCurrent.name)}（${escHtml(stockCurrent.code)}） <span class="fund-badge">零未来函数逐日回放</span></h3>
      <span class="hist-sub">${escHtml(d.range?.[0] || '')} 至 ${escHtml(d.range?.[1] || '')} · 共 ${d.obs} 个交易日</span>
    </div>
    <div class="hist-kv">
      <div class="hist-kv-item"><span>综合 / 日线单日跳变</span><b>${st.meanJump} / ${st.dailyMeanJump} 分</b><small>P90 跳变 ${st.p90Jump} / ${st.dailyP90Jump} 分</small></div>
      <div class="hist-kv-item"><span>严格符合次日掉出率</span><b class="${flipTone(st.strictDropNextPct)}">${fmtWin(st.strictDropNextPct)}</b><small>次日日线翻负 ${fmtWin(st.strictNextDNegPct)}｜平均持续 ${st.avgStrictStreak != null ? st.avgStrictStreak + '天' : '—'}</small></div>
      <div class="hist-kv-item"><span>严格符合 5日 / 20日收益</span><b class="${retTone(st.strict20d?.mean)}">${fmtRet(st.strict5d?.mean)} / ${fmtRet(st.strict20d?.mean)}</b><small>胜率 ${fmtWin(st.strict5d?.win)} / ${fmtWin(st.strict20d?.win)}｜样本 ${st.strictCount} 天</small></div>
      <div class="hist-kv-item"><span>高分(≥50) 20日收益 / 胜率</span><b class="${retTone(st.high20d?.mean)}">${fmtRet(st.high20d?.mean)}</b><small>胜率 ${fmtWin(st.high20d?.win)}｜盈亏比 ${st.high20d?.plr != null ? Number(st.high20d.plr).toFixed(2) : '—'}｜样本 ${st.high20d?.n || 0} 天</small></div>
      <div class="hist-kv-item"><span>高分(≥50) 20日中位MAE</span><b class="${st.high20d?.mae != null && st.high20d.mae <= -5 ? 'neg' : ''}">${fmtRet(st.high20d?.mae)}</b><small>高分次日翻负 ${fmtWin(st.hiNextNegPct)}（掉出偏多 ${fmtWin(st.hiNextDropPct)}）</small></div>
    </div>
    ${renderBucketsTable(st.buckets, curBk)}
    <details class="fund-details">
      <summary>查看最近 ${evs.length} 次启动信号触发实绩与次日变化</summary>
      <div style="overflow:auto;margin-top:8px"><table class="hist-table">
        <thead><tr><th>触发日期</th><th>信号类型</th><th>触发收盘</th><th>触发分(日/周)</th><th>次日分(日)</th><th>持续天数</th><th>5日收益</th><th>20日收益</th><th>20日最大先亏</th></tr></thead>
        <tbody>${evRows || '<tr><td colspan="9" style="text-align:center;color:var(--muted)">近 500 个交易日内未出现严格符合或 ≥50 分的高分触发信号</td></tr>'}</tbody>
      </table></div>
    </details>
    <div class="hist-note">说明：每个历史日期严格截断当日及之前前复权日K，按相同 stock_algo 规则重算综合分/日线分/周线分/严格符合标记（零未来函数）；K线下方副图绿点即历史严格符合触发日。</div>`;
}

function loadAndRenderStockHistory(item) {
  const el = $('#stockHistScore');
  if (!el || !item) return;
  const key = `stock|${item.code}`;
  const cached = histScoreCache.get(key);
  if (cached?.ok) {
    stockHistData = cached.data;
    renderStockHistoryCard();
    return;
  }
  stockHistData = null;
  el.innerHTML = `<div class="hist-head"><h3>历史评分检验 · ${escHtml(item.name)} <span class="fund-badge">计算中</span></h3><span class="hist-sub">正在逐日无未来函数回放近 500 个交易日历史评分…</span></div>`;
  ensureScoreHistory('stock', item.code).then(data => {
    if (!stockCurrent || stockCurrent.code !== item.code) return;
    stockHistData = data;
    renderStockHistoryCard();
    if (stockCurrent?.bars?.length) drawStockChart();
  }).catch(err => {
    if (!stockCurrent || stockCurrent.code !== item.code) return;
    el.innerHTML = `<div class="hist-head"><h3>历史评分检验 · ${escHtml(item.name)}</h3><span class="hist-sub">暂不可用：${escHtml(err.message)}</span></div>`;
  });
}

// =========================================================================
// Shared K-line SVG Builder (Price + MA5/10/20/60 + Levels + VOL + MACD + Score)
// =========================================================================

function buildKlineSvg({ label, all, bars, start, ind, lines, levels = [], clipId, scoreTrack = null, btMarks = null }) {
  const W = 1200;
  const hasScorePanel = !!(showHistScore && scoreTrack && scoreTrack.points?.some(x => x != null));
  const p = { l: 55, r: 86, t: 22 };
  const priceBottom = (showMacd && hasScorePanel) ? 348 : ((showMacd || hasScorePanel) ? 368 : 390);
  const volTop = priceBottom + 28;
  const volBottom = volTop + ((showMacd || hasScorePanel) ? 84 : 102);
  let cursor = volBottom;
  let macdTop = 0, macdBottom = 0;
  if (showMacd) {
    macdTop = cursor + 30;
    macdBottom = macdTop + 102;
    cursor = macdBottom;
  }
  let scoreTop = 0, scoreBottom = 0;
  if (hasScorePanel) {
    scoreTop = cursor + 30;
    scoreBottom = scoreTop + 104;
    cursor = scoreBottom;
  }
  const plotBottom = cursor;
  const H = plotBottom + 36;

  const support = Math.min(...bars.map(x => x[3]));
  const resistance = Math.max(...bars.map(x => x[2]));
  const vals = bars.flatMap(x => [x[2], x[3]]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const baseSpan = hi - lo || 1;
  // 若策略防守位/结构位在当前可视区附近（±22%内），微调量程保证线落在可视区
  levels.forEach(lv => {
    if (lv.val != null && lv.val >= lo - baseSpan * 0.22 && lv.val <= hi + baseSpan * 0.22) {
      lo = Math.min(lo, lv.val);
      hi = Math.max(hi, lv.val);
    }
  });
  const pad = (hi - lo || 1) * 0.03;
  lo -= pad; hi += pad;
  const rg = hi - lo || 1;

  const y = n => p.t + (hi - n) / rg * (priceBottom - p.t);
  const step = (W - p.l - p.r) / Math.max(1, bars.length);
  const x = i => p.l + (i + 0.5) * step;
  const cw = Math.max(1.5, step * 0.56);
  const maxVol = Math.max(...bars.map(x => x[5] || 0), 1);
  const volY = n => volBottom - (n || 0) / maxVol * (volBottom - volTop);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escHtml(label)}"><defs><clipPath id="${clipId}"><rect x="${p.l}" y="${p.t}" width="${W - p.l - p.r}" height="${priceBottom - p.t}"/></clipPath></defs>`;

  // Price Grid
  for (let i = 0; i < 6; i++) {
    const yy = p.t + i * (priceBottom - p.t) / 5;
    const n = hi - i * rg / 5;
    svg += `<line class="gridline" x1="${p.l}" y1="${yy.toFixed(1)}" x2="${W - p.r}" y2="${yy.toFixed(1)}"/><text class="axis" x="${W - p.r + 7}" y="${(yy + 4).toFixed(1)}">${fmt(n)}</text>`;
  }

  // Candles + Volume
  const dateTickStep = Math.max(1, Math.floor(bars.length / 7));
  bars.forEach((b, i) => {
    const xx = x(i);
    const up = b[4] >= b[1];
    const co = up ? '#ff7c82' : '#62d6a5';
    const top = y(Math.max(b[1], b[4]));
    const bot = y(Math.min(b[1], b[4]));
    const vy = volY(b[5]);
    svg += `<line x1="${xx.toFixed(1)}" y1="${y(b[2]).toFixed(1)}" x2="${xx.toFixed(1)}" y2="${y(b[3]).toFixed(1)}" stroke="${co}"/>`;
    svg += `<rect x="${(xx - cw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${cw.toFixed(1)}" height="${Math.max(1, bot - top).toFixed(1)}" fill="${up ? co : 'transparent'}" stroke="${co}"/>`;
    svg += `<rect class="volume" x="${(xx - cw / 2).toFixed(1)}" y="${vy.toFixed(1)}" width="${cw.toFixed(1)}" height="${Math.max(1, volBottom - vy).toFixed(1)}" fill="${co}"/>`;
    if (i % dateTickStep === 0) {
      const dl = b[0].length > 10 ? b[0].slice(5, 16) : b[0].slice(2, 10);
      svg += `<text class="axis" x="${xx.toFixed(1)}" y="${H - 9}" text-anchor="middle">${escHtml(dl)}</text>`;
    }
  });

  // Moving Averages
  const maList = [[ind.ma5, 'ma5'], [ind.ma10, 'ma10'], [ind.ma20, 'ma20']];
  if (showMa60) maList.push([ind.ma60, 'ma60']);
  svg += `<g clip-path="url(#${clipId})">`;
  for (const [arr, c] of maList) {
    const d = pathFor(arr, start, bars, x, y);
    if (d) svg += `<path class="${c}" d="${d}"/>`;
  }
  svg += '</g>';

  // Visible Support / Resistance
  for (const [n, c, l] of [[support, 'support', '可视支撑'], [resistance, 'resist', '可视压力']]) {
    const yy = y(n);
    svg += `<line class="${c}" x1="${p.l}" y1="${yy.toFixed(1)}" x2="${W - p.r}" y2="${yy.toFixed(1)}"/><text x="${p.l + 6}" y="${(yy - 6).toFixed(1)}" fill="${c === 'support' ? '#62d6a5' : '#ff7c82'}" font-size="12.5">${l} ${fmt(n)}</text>`;
  }

  // Strategy Defense / Structure Levels (Futures) with anti-overlap pill labels
  const usedLabelYs = [];
  levels.forEach((lv, idx) => {
    if (lv.val == null) return;
    const clampedY = Math.max(p.t + 10, Math.min(priceBottom - 10, y(lv.val)));
    const inRange = lv.val >= lo && lv.val <= hi;
    const tagTxt = `${lv.label} ${fmt(lv.val)}${inRange ? '' : (lv.val > hi ? ' ↑' : ' ↓')}`;
    if (inRange) {
      svg += `<line class="${lv.cls}" x1="${p.l}" y1="${clampedY.toFixed(1)}" x2="${W - p.r}" y2="${clampedY.toFixed(1)}"/>`;
    }
    let ty = inRange ? (clampedY - 6) : (lv.val > hi ? p.t + 16 + idx * 18 : priceBottom - 8 - idx * 18);
    for (const py of usedLabelYs) {
      if (Math.abs(ty - py) < 18) ty = (ty >= py) ? py + 18 : py - 18;
    }
    ty = Math.max(p.t + 14, Math.min(priceBottom - 4, ty));
    usedLabelYs.push(ty);
    const pillW = tagTxt.length * 8.4 + 14;
    const tx = W - p.r - 8;
    svg += `<rect x="${(tx - pillW + 4).toFixed(1)}" y="${(ty - 13).toFixed(1)}" width="${pillW.toFixed(1)}" height="17" rx="4" fill="rgba(10,15,22,0.85)" stroke="${lv.color}" stroke-opacity="0.45" stroke-width="0.8"/>`;
    svg += `<text x="${tx}" y="${ty.toFixed(1)}" fill="${lv.color}" font-size="12" text-anchor="end">${escHtml(tagTxt)}</text>`;
  });

  // Volume Axis
  svg += `<line class="volume-separator" x1="${p.l}" y1="${volTop - 8}" x2="${W - p.r}" y2="${volTop - 8}"/>`;
  svg += `<text class="axis" x="${p.l}" y="${volTop - 13}">成交量 VOL</text>`;
  svg += `<text class="axis" x="${W - p.r + 7}" y="${volTop + 5}">${fmtVol(maxVol)}</text>`;
  svg += `<text class="axis" x="${W - p.r + 7}" y="${volBottom}">0</text>`;

  // MACD(12,26,9) Subpanel
  if (showMacd) {
    const difSlice = ind.macd.dif.slice(start, start + bars.length);
    const deaSlice = ind.macd.dea.slice(start, start + bars.length);
    const histSlice = ind.macd.hist.slice(start, start + bars.length);
    const mVals = [...difSlice, ...deaSlice, ...histSlice].filter(v => v != null && Number.isFinite(v));
    const mMax = Math.max(...mVals.map(v => Math.abs(v)), 0.0001);
    const mZero = (macdTop + macdBottom) / 2;
    const mHalf = (macdBottom - macdTop) / 2 - 4;
    const mY = v => mZero - (v / mMax) * mHalf;

    svg += `<line class="volume-separator" x1="${p.l}" y1="${macdTop - 10}" x2="${W - p.r}" y2="${macdTop - 10}"/>`;
    svg += `<text class="axis" x="${p.l}" y="${macdTop - 15}">MACD (12, 26, 9)</text>`;
    svg += `<line class="gridline" x1="${p.l}" y1="${mZero.toFixed(1)}" x2="${W - p.r}" y2="${mZero.toFixed(1)}" stroke-dasharray="3 3"/>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${macdTop + 6}">${fmt(mMax)}</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${(mZero + 4).toFixed(1)}">0</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${macdBottom}">${fmt(-mMax)}</text>`;

    histSlice.forEach((hv, i) => {
      if (hv == null || !Number.isFinite(hv)) return;
      const xx = x(i);
      const yy = mY(hv);
      const top = Math.min(yy, mZero);
      const bh = Math.max(1, Math.abs(yy - mZero));
      svg += `<rect x="${(xx - cw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${cw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${hv >= 0 ? '#ff7c82' : '#62d6a5'}" opacity="0.72"/>`;
    });
    const dDif = pathFor(ind.macd.dif, start, bars, x, mY);
    const dDea = pathFor(ind.macd.dea, start, bars, x, mY);
    if (dDif) svg += `<path class="macd-dif" d="${dDif}"/>`;
    if (dDea) svg += `<path class="macd-dea" d="${dDea}"/>`;
  }

  // Historical Score Subpanel (-100 ~ +100)
  if (hasScorePanel) {
    const sY = v => {
      const clamped = Math.max(-100, Math.min(100, Number(v)));
      return scoreTop + (100 - clamped) / 200 * (scoreBottom - scoreTop);
    };
    const sZero = sY(0);
    const sPos15 = sY(15);
    const sNeg15 = sY(-15);
    const sPos50 = sY(50);
    const sNeg50 = sY(-50);

    svg += `<line class="volume-separator" x1="${p.l}" y1="${scoreTop - 10}" x2="${W - p.r}" y2="${scoreTop - 10}"/>`;
    svg += `<text class="axis" x="${p.l}" y="${scoreTop - 15}">${escHtml(scoreTrack.label || '历史评分')}</text>`;
    svg += `<line class="gridline" x1="${p.l}" y1="${scoreTop}" x2="${W - p.r}" y2="${scoreTop}"/>`;
    svg += `<line class="gridline" x1="${p.l}" y1="${sPos50.toFixed(1)}" x2="${W - p.r}" y2="${sPos50.toFixed(1)}" opacity="0.55"/>`;
    svg += `<line class="score-zero" x1="${p.l}" y1="${sZero.toFixed(1)}" x2="${W - p.r}" y2="${sZero.toFixed(1)}"/>`;
    svg += `<line class="gridline" x1="${p.l}" y1="${sNeg50.toFixed(1)}" x2="${W - p.r}" y2="${sNeg50.toFixed(1)}" opacity="0.55"/>`;
    svg += `<line class="gridline" x1="${p.l}" y1="${scoreBottom}" x2="${W - p.r}" y2="${scoreBottom}"/>`;
    svg += `<line class="score-th-bull" x1="${p.l}" y1="${sPos15.toFixed(1)}" x2="${W - p.r}" y2="${sPos15.toFixed(1)}"/>`;
    svg += `<line class="score-th-bear" x1="${p.l}" y1="${sNeg15.toFixed(1)}" x2="${W - p.r}" y2="${sNeg15.toFixed(1)}"/>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${scoreTop + 5}">+100</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${(sPos50 + 4).toFixed(1)}">+50</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${(sZero + 4).toFixed(1)}">0</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${(sNeg50 + 4).toFixed(1)}">-50</text>`;
    svg += `<text class="axis" x="${W - p.r + 7}" y="${scoreBottom + 3}">-100</text>`;

    let scorePath = '';
    let visScoreCnt = 0;
    let strictDots = '';
    const barW = Math.max(1.2, cw * 0.72);
    bars.forEach((_, i) => {
      const pt = scoreTrack.points[start + i];
      if (!pt || pt.val == null || !Number.isFinite(Number(pt.val))) return;
      visScoreCnt += 1;
      const sv = Number(pt.val);
      const xx = x(i);
      const yy = sY(sv);
      const bTop = Math.min(yy, sZero);
      const bH = Math.max(1, Math.abs(yy - sZero));
      const col = sv >= 15 ? '#62d6a5' : sv <= -15 ? '#ff7c82' : '#d2bd87';
      svg += `<rect x="${(xx - barW / 2).toFixed(1)}" y="${bTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${bH.toFixed(1)}" fill="${col}" opacity="0.24"/>`;
      scorePath += `${scorePath ? 'L' : 'M'}${xx.toFixed(1)} ${yy.toFixed(1)}`;
      if (pt.strict) {
        strictDots += `<circle class="score-strict-dot" cx="${xx.toFixed(1)}" cy="${yy.toFixed(1)}" r="2.7"/>`;
      }
    });
    if (scorePath) svg += `<path class="score-line" d="${scorePath}"/>`;
    if (strictDots) svg += strictDots;
    if (!visScoreCnt && scoreTrack.range) {
      svg += `<text class="axis" x="${((p.l + W - p.r) / 2).toFixed(1)}" y="${(sZero + 4).toFixed(1)}" text-anchor="middle">历史评分回放覆盖 ${escHtml(scoreTrack.range[0])} 至 ${escHtml(scoreTrack.range[1])}（向右拖动查看）</text>`;
    }
  }

  // Drawn Trendlines & Backtest Buy/Sell Markers
  svg += `<g clip-path="url(#${clipId})">`;
  for (const l of lines) {
    const x1 = p.l + (l.i1 - start + 0.5) * step;
    const x2 = p.l + (l.i2 - start + 0.5) * step;
    svg += `<line class="drawn-line" x1="${x1.toFixed(1)}" y1="${y(l.v1).toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y(l.v2).toFixed(1)}"/><circle class="drawn-handle" cx="${x1.toFixed(1)}" cy="${y(l.v1).toFixed(1)}" r="4"/><circle class="drawn-handle" cx="${x2.toFixed(1)}" cy="${y(l.v2).toFixed(1)}" r="4"/>`;
  }
  if (btMarks && btMarks.length) {
    const dm = {};
    bars.forEach((bb, ii) => { dm[bb[0]] = ii; });
    for (const t of btMarks) {
      let bi = dm[t.date];
      if (bi == null) {
        // 周K/月K：柱子日期是周末/月末，交易发生在周中 → 映射到其后第一根柱子
        for (let k = 0; k < bars.length; k++) { if (bars[k][0] >= t.date) { bi = k; break; } }
      }
      if (bi == null) continue;
      const xx = x(bi);
      const tip = `${t.date} ${btActLabel(t.act)} @${Number(t.px).toFixed(2)} (${(t.w * 100).toFixed(0)}%) ${t.why || ''}`;
      if (t.act === 'BUY' || t.act === 'ADD') {
        const yy = Math.min(priceBottom - 36, y(bars[bi][3]));
        svg += `<g><title>${escHtml(tip)}</title><polygon points="${(xx - 7).toFixed(1)},${(yy + 24).toFixed(1)} ${(xx + 7).toFixed(1)},${(yy + 24).toFixed(1)} ${xx.toFixed(1)},${(yy + 10).toFixed(1)}" fill="#ff3b46" stroke="#fff" stroke-width="1"/><text x="${xx.toFixed(1)}" y="${(yy + 36).toFixed(1)}" fill="#ff3b46" font-size="10" font-weight="700" text-anchor="middle">B</text></g>`;
      } else {
        const yy = Math.max(p.t + 38, y(bars[bi][2]));
        svg += `<g><title>${escHtml(tip)}</title><polygon points="${(xx - 7).toFixed(1)},${(yy - 24).toFixed(1)} ${(xx + 7).toFixed(1)},${(yy - 24).toFixed(1)} ${xx.toFixed(1)},${(yy - 10).toFixed(1)}" fill="#00c87a" stroke="#fff" stroke-width="1"/><text x="${xx.toFixed(1)}" y="${(yy - 28).toFixed(1)}" fill="#00c87a" font-size="10" font-weight="700" text-anchor="middle">S</text></g>`;
      }
    }
  }
  svg += '</g><g class="crosshair-layer" pointer-events="none"></g></svg>';

  return {
    svg,
    support,
    resistance,
    geom: {
      W, H, p, priceBottom, pb: priceBottom, plotBottom,
      hasScorePanel, scoreTop, scoreBottom,
      lo, hi, step, start, visLen: bars.length, allLength: all.length,
    },
  };
}

// =========================================================================
// Stock Sheet (SW Nonferrous + All-Industry + On-Demand Custom Search)
// =========================================================================

function ensureStockScreen() {
  if (stockLoaded && window.HT_SW_SCREEN) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'HT_Trading_System_data/sw_nonferrous/screen.js?v=' + Date.now();
    s.onload = () => { stockLoaded = true; stockCurrent = window.HT_SW_SCREEN.items[0]; resetStockView(); resolve(true); };
    s.onerror = () => reject(new Error('无法读取选股结果'));
    document.head.appendChild(s);
  });
}

function ensureStockBars(item) {
  if (item.bars?.length) return Promise.resolve();
  if (stockSrc === 'all' && stockAllInd) {
    return ensureAllBars(stockAllInd).then(() => {
      const mp = (window.HT_ALL_BARS || {})[stockAllInd.code] || {};
      item.bars = mp[item.code] || [];
      if (!item.bars.length) throw new Error('该股票K线为空');
      return true;
    });
  }
  return new Promise((resolve, reject) => {
    window.HT_STOCK_BARS = window.HT_STOCK_BARS || {};
    const s = document.createElement('script');
    s.src = item.dataFile + '?v=' + Date.now();
    s.onload = () => { item.bars = window.HT_STOCK_BARS[item.code] || []; item.bars.length ? resolve() : reject(new Error('股票K线为空')); };
    s.onerror = () => reject(new Error('无法读取 ' + item.code));
    document.head.appendChild(s);
  });
}

function resetStockView() {
  stockView = {
    D: { count: STOCK_DEFAULTS.D, start: null },
    W: { count: STOCK_DEFAULTS.W, start: null },
    M: { count: STOCK_DEFAULTS.M, start: null },
    M30: { count: STOCK_DEFAULTS.M30, start: null },
  };
  stockScrollLatest = true;
}

function renderStockPage() {
  const isCustom = stockSrc === 'custom' && stockCurrent;
  const isAll = !isCustom && stockSrc === 'all' && stockAllInd;
  const d = isCustom
    ? { items: stockCustomHistory.length ? stockCustomHistory : [stockCurrent] }
    : (isAll
      ? { constituents: stockAllInd.total, analyzed: stockAllInd.analyzed, strictMatches: stockAllInd.strict, generatedAt: (window.HT_ALL_SCREEN || {}).generatedAt || '', items: stockAllInd.items }
      : window.HT_SW_SCREEN);

  $('#stockLoading').classList.add('hidden');
  $('#stockPage').classList.remove('hidden');

  attachStockSearch('#stockQuickSearchInput', '#stockQuickAnalyzeBtn', '#stockQuickSuggest', '#stockQuickStatus', stockReturnTab);

  if (isCustom) {
    const sc = stockCurrent;
    const tag = sc.strictMatch
      ? '<b class="pos">严格符合启动条件</b>'
      : (sc.dailyScore != null ? '<span class="neu">未满足全部严格启动条件</span>' : '<span class="neu">上市交易日不足完整评分周期</span>');
    const speed = sc._cached ? '缓存秒开' : (sc._elapsedMs ? `实时计算 ${(sc._elapsedMs / 1000).toFixed(2)}s` : '实时生成');
    $('#stockSummary').innerHTML = `<b>全市场个股实时分析 · ${escHtml(sc.name)}（${escHtml(sc.code)}）</b>${sc.industry ? '｜' + escHtml(sc.industry) : ''}｜${tag}｜${speed}${sc._generatedAt ? '｜' + escHtml(sc._generatedAt) : ''}<span class="stock-summary-actions"><button class="btn" id="customRefreshBtn" type="button">重新实时刷新</button><button class="btn active" id="customBackAllBtn" type="button">返回全行业选股</button></span><br>口径与全行业选股完全一致（日线×0.48＋周线×0.52）；左侧列表保留本次已搜索个股，上方搜索框可直接切换任意 A 股。`;
    const rbtn = $('#customRefreshBtn');
    if (rbtn) rbtn.onclick = () => { rbtn.disabled = true; rbtn.textContent = '刷新中…'; analyzeCustomStock(sc.code, sc.name, true, { statusEl: $('#stockQuickStatus'), returnTab: stockReturnTab }); };
    const bbtn = $('#customBackAllBtn');
    if (bbtn) bbtn.onclick = () => openSheet('allStockSheet');
  } else {
    $('#stockSummary').innerHTML = `<b>${isAll ? stockAllInd.name : '申万有色金属'} · 前20名</b>｜成分股 ${d.constituents} 只，成功分析 ${d.analyzed} 只，严格符合 ${d.strictMatches} 只｜生成 ${d.generatedAt}${isAll ? `<span class="stock-summary-actions"><button class="btn active" id="backAllFromIndBtn" type="button">返回全行业列表</button></span>` : ''}<br>规则：日线收于20/60日均线上方、20日线向上且动量为正；周线近5周站上10周线或周动能转正，并优先选择距启动位较近者。`;
    const backBtn = $('#backAllFromIndBtn');
    if (backBtn) backBtn.onclick = () => openSheet('allStockSheet');
  }

  $('#stockModes').innerHTML = [['D', '日K'], ['W', '周K'], ['M', '月K'], ['M30', '30分']]
    .map(x => `<button class="btn ${stockMode === x[0] ? 'active' : ''}" data-stock-mode="${x[0]}">${x[1]}</button>`).join('');

  $('#stockList').innerHTML = d.items.map(x => `<button class="asset-btn ${stockCurrent?.code === x.code ? 'active' : ''}" data-stock-code="${x.code}"><strong>${x.rank != null ? String(x.rank).padStart(2, '0') + ' · ' : ''}${escHtml(x.name)}</strong><small>${x.rankScore != null ? signed(x.rankScore) : escHtml(x.code)}</small><em>${x.dailyScore != null ? `日 ${signed(x.dailyScore)}｜周 ${signed(x.weeklyScore)}` : escHtml(x.code)}</em></button>`).join('');

  $('#stockList').querySelectorAll('[data-stock-code]').forEach(b => {
    b.onclick = async () => {
      stockCurrent = d.items.find(x => x.code === b.dataset.stockCode);
      resetStockView();
      $('#stockChart').textContent = '正在读取 ' + stockCurrent.name + '…';
      await ensureStockBars(stockCurrent);
      renderStockPage();
    };
  });

  $('#stockModes').querySelectorAll('[data-stock-mode]').forEach(b => {
    b.onclick = () => {
      stockMode = b.dataset.stockMode;
      stockView[stockMode] = { count: STOCK_DEFAULTS[stockMode] || 96, start: null };
      stockScrollLatest = true;
      renderStockPage();
    };
  });

  syncIndicatorButtons();
  syncWatchlistUI();
  loadAndRenderStockHistory(stockCurrent);
  ensureStockBars(stockCurrent).then(drawStockChart).catch(e => { $('#stockChart').textContent = e.message; });
  renderStockFund(stockCurrent.code);
}

function stockBars() {
  if (stockMode === 'M30') return stockCurrent.bars30 || [];
  return stockMode === 'D' ? stockCurrent.bars : aggregate(stockCurrent.bars, stockMode);
}

function visibleStockBars() {
  const all = stockBars();
  if (!all.length) return [];
  if (!stockView[stockMode]) stockView[stockMode] = { count: STOCK_DEFAULTS[stockMode] || 96, start: null };
  const v = stockView[stockMode];
  const want = Math.max(20, v.count || STOCK_DEFAULTS[stockMode] || 96);
  v.count = Math.min(want, all.length);
  if (v.start == null) v.start = Math.max(0, all.length - v.count);
  v.start = Math.max(0, Math.min(v.start, all.length - v.count));
  return all.slice(v.start, v.start + v.count);
}

function drawStockChart() {
  if (!stockCurrent) return;
  if (!stockView[stockMode]) stockView[stockMode] = { count: STOCK_DEFAULTS[stockMode] || 96, start: null };
  if (stockMode === 'M30' && (!stockCurrent.bars30 || !stockCurrent.bars30.length)) {
    $('#stockChart').textContent = '正在读取30分钟K线…';
    ensureBars30(stockCurrent).then(() => {
      stockView.M30 = { count: STOCK_DEFAULTS.M30, start: null };
      stockScrollLatest = true;
      drawStockChart();
    }).catch(() => {
      $('#stockChart').textContent = '该股票暂无30分钟数据';
      stockMode = 'D';
      setTimeout(() => drawStockChart(), 900);
    });
    return;
  }

  const all = stockBars(), bars = visibleStockBars();
  if (!bars.length) { $('#stockChart').textContent = '暂无K线数据'; return; }
  const sv = stockView[stockMode];

  const sScoreTrack = (stockHistData && stockHistData.code === stockCurrent.code)
    ? alignScoreSeries(all, stockHistData, stockMode, null)
    : null;

  stockIndicators = {
    ma5: movingAverage(all, 5),
    ma10: movingAverage(all, 10),
    ma20: movingAverage(all, 20),
    ma60: movingAverage(all, 60),
    macd: calcMACD(all),
    scoreTrack: sScoreTrack,
  };

  const lines = [...(stockLines[stockCurrent.code + '|' + stockMode] || []), ...(stockDraft ? [stockDraft] : [])];
  const modeLab = stockMode === 'D' ? '日K' : stockMode === 'W' ? '周K' : stockMode === 'M30' ? '30分K' : '月K';
  const built = buildKlineSvg({
    label: `${stockCurrent.name}${modeLab}`,
    all, bars, start: sv.start, ind: stockIndicators, lines, levels: [], clipId: 'stockClip', scoreTrack: sScoreTrack,
  });
  stockGeom = built.geom;
  $('#stockChart').innerHTML = built.svg;
  updateKlineHud($('#stockHud'), all, stockIndicators, sv.start + bars.length - 1);

  if (stockScrollLatest) {
    scrollStageRight($('#stockChart'));
    stockScrollLatest = false;
  }

  const sTitlePrefix = stockCurrent.rank != null ? `${stockCurrent.rank}. ` : '';
  $('#stockHead').innerHTML = `<div class="chart-title"><h2>${sTitlePrefix}${escHtml(stockCurrent.name)} · ${modeLab}</h2><p>${escHtml(stockCurrent.code)}｜${bars[0][0]} 至 ${bars.at(-1)[0]}｜显示 ${bars.length}/${all.length} 根｜${escHtml(stockCurrent.reason || '')}</p></div>
    <div class="level-box"><span>最新收盘</span><b>${fmt(stockCurrent.close)}</b></div>
    <div class="level-box"><span>日线评分</span><b class="${stockCurrent.dailyScore != null ? cls(stockCurrent.dailyScore) : ''}">${signed(stockCurrent.dailyScore)}</b></div>
    <div class="level-box"><span>周线评分</span><b class="${stockCurrent.weeklyScore != null ? cls(stockCurrent.weeklyScore) : ''}">${signed(stockCurrent.weeklyScore)}</b></div>`;

  const sSlider = $('#stockRangeSlider');
  if (sSlider) { sSlider.max = Math.max(0, all.length - sv.count); sSlider.value = sv.start; sSlider.disabled = all.length <= sv.count; }
  const sLbl = $('#stockRangeLabel');
  if (sLbl) sLbl.textContent = `${bars[0][0]} — ${bars.at(-1)[0]}`;

  const verdict = stockCurrent.dailyScore == null
    ? (stockCurrent.reason || '交易日不足，暂无法完成完整评分')
    : (stockCurrent.strictMatch
      ? `严格符合选股条件（日线维持看多结构，周线处于启动阶段）。${stockCurrent.reason}。`
      : (stockCurrent.dailyScore >= 15
        ? `日线偏多，但周线尚未完全满足严格启动条件。${stockCurrent.reason}。`
        : (stockCurrent.dailyScore <= -15
          ? `日线处于偏空/弱势结构，暂不符合多头启动条件。${stockCurrent.reason}。`
          : `日线处于中性震荡区间，尚未形成明确多头启动信号。${stockCurrent.reason}。`)));

  $('#stockAnalysis').innerHTML = `<article class="card"><h4>筛选结论</h4><p>${escHtml(verdict)}</p></article>
    <article class="card"><h4>排名得分</h4><p>综合 ${signed(stockCurrent.rankScore)}｜日线 ${signed(stockCurrent.dailyScore)}｜周线 ${signed(stockCurrent.weeklyScore)}${stockCurrent.strictMatch ? '｜<b class="pos">严格符合</b>' : ''}</p></article>
    <article class="card"><h4>操作方式</h4><p>鼠标悬停查看十字光标与 OHLCV/MA60/MACD 实时数值；按住左右拖动看历史，滚轮缩放，点“回到最新”复位。</p></article>`;
}

function stockPoint(e) {
  const svg = $('#stockChart svg'), r = svg?.getBoundingClientRect();
  if (!r || !stockGeom) return null;
  const g = stockGeom;
  const x = (e.clientX - r.left) / r.width * g.W;
  const y = (e.clientY - r.top) / r.height * g.H;
  if (x < g.p.l || x > g.W - g.p.r || y < g.p.t || y > g.pb) return null;
  const i = Math.round((x - g.p.l) / g.step - 0.5) + g.start;
  const v = g.hi - (y - g.p.t) / (g.pb - g.p.t) * (g.hi - g.lo);
  return { i, v };
}

// =========================================================================
// Main Futures / Index / External Chart Sheet
// =========================================================================

function allBars() {
  if (chartMode === 'M30') return current.bars30 || [];
  return chartMode === 'D' ? current.bars : aggregate(current.bars, chartMode);
}

function resetView() {
  view = {
    D: { count: VIEW_DEFAULTS.D, start: null },
    W: { count: VIEW_DEFAULTS.W, start: null },
    M: { count: VIEW_DEFAULTS.M, start: null },
    M30: { count: VIEW_DEFAULTS.M30, start: null },
  };
  chartScrollLatest = true;
}

function visibleBars() {
  const all = allBars();
  if (!all.length) return [];
  const v = view[chartMode];
  const want = Math.max(20, v.count || VIEW_DEFAULTS[chartMode] || 120);
  v.count = Math.min(want, all.length);
  if (v.start == null) v.start = Math.max(0, all.length - v.count);
  v.start = Math.max(0, Math.min(v.start, all.length - v.count));
  return all.slice(v.start, v.start + v.count);
}

function ensureBars30(item) {
  if (item.bars30 && item.bars30.length) return Promise.resolve(true);
  if (item.onDemand || stockSrc === 'custom') {
    return fetch('/api/stock/bars30?code=' + encodeURIComponent(item.code))
      .then(r => r.json())
      .then(d => {
        if (!d.ok || !d.bars30?.length) throw new Error(d.error || '该股票暂无30分钟数据');
        item.bars30 = d.bars30;
        return true;
      });
  }
  if (stockSrc === 'all' && stockAllInd) {
    return ensureAllBars30(stockAllInd).then(() => {
      const mp = (window.HT_ALL_BARS_30M || {})[stockAllInd.code] || {};
      item.bars30 = mp[item.code] || [];
      if (!item.bars30.length) throw new Error('该股票无30分钟数据');
      return true;
    });
  }
  const f = (item.dataFile || '').replace(/\.js$/, '_30m.js');
  return new Promise((res, rej) => {
    window.HT_BARS_30M = window.HT_BARS_30M || {};
    if (window.HT_BARS_30M[item.code]) { item.bars30 = window.HT_BARS_30M[item.code]; res(true); return; }
    const s = document.createElement('script');
    s.src = f + '?v=' + Date.now();
    s.onload = () => { item.bars30 = (window.HT_BARS_30M || {})[item.code] || []; item.bars30.length ? res(true) : rej(new Error('无30分钟数据')); };
    s.onerror = () => {
      if (/^\d{6}$/.test(String(item.code || ''))) {
        fetch('/api/stock/bars30?code=' + encodeURIComponent(item.code))
          .then(r => r.json())
          .then(d => {
            if (d.ok && d.bars30?.length) { item.bars30 = d.bars30; res(true); }
            else rej(new Error('无30分钟数据'));
          }).catch(() => rej(new Error('无30分钟数据')));
      } else {
        rej(new Error('无30分钟数据'));
      }
    };
    document.head.appendChild(s);
  });
}

function ensureBars(item) {
  if (item?.bars?.length) return Promise.resolve(true);
  if (!item?.dataFile) return Promise.reject(new Error('缺少K线数据文件'));
  return new Promise((resolve, reject) => {
    window.HT_BARS = window.HT_BARS || {};
    if (window.HT_BARS[item.code]) { item.bars = window.HT_BARS[item.code]; resolve(true); return; }
    const script = document.createElement('script');
    script.src = item.dataFile + '?v=' + Date.now();
    script.onload = () => { item.bars = window.HT_BARS[item.code] || []; item.bars.length ? resolve(true) : reject(new Error('K线分片为空')); };
    script.onerror = () => reject(new Error(`无法读取 ${item.dataFile}`));
    document.head.appendChild(script);
  });
}

function renderAssetList() {
  const ordered = [...valid].sort((a, b) => a.category.localeCompare(b.category, 'zh-CN') || pscore(b) - pscore(a));
  $('#assetList').innerHTML = ordered.map(x => `<button class="asset-btn ${current && x.code === current.code ? 'active' : ''}" data-code="${x.code}">${x.name}<small>${signed(pscore(x))}</small></button>`).join('');
  $('#assetList').querySelectorAll('.asset-btn').forEach(b => {
    b.onclick = async () => {
      window.btMarks = null;
      current = valid.find(x => x.code === b.dataset.code);
      resetView();
      $('#chartStage').textContent = '正在读取 ' + current.name + ' K线…';
      try { await ensureBars(current); renderChart(true); } catch (e) { $('#chartStage').textContent = '数据读取失败：' + e.message; }
    };
  });
}

function renderAnalysis() {
  const wrap = $('#analysisPeriodWrap');
  if (wrap) wrap.classList.toggle('hidden', current?.source === 'bt');
  const p = current?.periods?.[analysisPeriod];
  if (!p) { $('#analysis').innerHTML = ''; return; }
  $('#analysis').innerHTML = `<article class="card"><h4>缠论结构 · ${analysisPeriod}</h4><p>${signed(p.chan_score)}｜${escHtml(p.chan_text)}<br>综合信号：${p.direction} ${signed(p.composite_score)}</p></article>
    <article class="card"><h4>蔡森体系 · ${analysisPeriod}</h4><p>${signed(p.tsai_score ?? p.weinstein_score)}｜${escHtml(p.tsai_text || p.weinstein_text || '')}<br>${p.mode === '等' ? '等待趋势确认' : `防守位 ${fmt(p.defense)}`}</p></article>
    <article class="card"><h4>道氏理论 · ${analysisPeriod}</h4><p>${signed(p.dow_score)}｜${escHtml(p.dow_text)}<br>${p.mode === '等' ? '观察关键支撑与压力' : `结构位 ${fmt(p.structure)}`}</p></article>`;
}

function syncM30Btn() {
  const b = document.querySelector('[data-chart-mode="M30"]');
  if (!b || !current) return;
  const ok = (current.category === '海外指数' || current.source === 'bt') ? false : (!current.category ? false : (current.category === 'A股行业指数' ? current.source === 'promax:sw_daily' : true));
  b.disabled = !ok;
  b.classList.toggle('disabled', !ok);
  b.title = !ok ? '该品种无30分钟数据源' : '';
}

function syncIndicatorButtons() {
  ['#toggleMa60Btn', '#stockMa60Btn'].forEach(s => $(s)?.classList.toggle('active', showMa60));
  ['#toggleMacdBtn', '#stockMacdBtn'].forEach(s => $(s)?.classList.toggle('active', showMacd));
  ['#toggleHistBtn', '#stockHistBtn'].forEach(s => $(s)?.classList.toggle('active', showHistScore));
  $('#toggleLevelsBtn')?.classList.toggle('active', showLevels);
}

function drawChart() {
  if (!current) return;
  syncM30Btn();
  syncIndicatorButtons();
  syncWatchlistUI();
  if (!current.category || current.source === 'bt' || (current.category === 'A股行业指数' && current.source !== 'promax:sw_daily') || current.category === '海外指数') {
    if (chartMode === 'M30') chartMode = 'D';
  }
  if (chartMode === 'M30' && (!current.bars30 || !current.bars30.length)) {
    ensureBars30(current).then(() => drawChart()).catch(() => {
      chartMode = 'D';
      document.querySelectorAll('[data-chart-mode]').forEach(x => x.classList.toggle('active', x.dataset.chartMode === 'D'));
      drawChart();
    });
    return;
  }

  const all = allBars(), bars = visibleBars();
  if (!bars.length) { $('#chartStage').textContent = '暂无K线数据'; return; }
  const v = view[chartMode];

  const aScoreTrack = (chartHistData && chartHistData.code === current.code)
    ? alignScoreSeries(all, chartHistData, chartMode, chartHistPeriod)
    : null;

  chartIndicators = {
    ma5: movingAverage(all, 5),
    ma10: movingAverage(all, 10),
    ma20: movingAverage(all, 20),
    ma60: movingAverage(all, 60),
    macd: calcMACD(all),
    scoreTrack: aScoreTrack,
  };

  const levels = [];
  if (showLevels) {
    const ap = current.periods?.[analysisPeriod];
    if (ap && ap.mode !== '等') {
      if (ap.defense != null) levels.push({ label: `${analysisPeriod}防守位`, val: Number(ap.defense), cls: 'defense-line', color: '#fbbf24' });
      if (ap.structure != null) levels.push({ label: `${analysisPeriod}结构位`, val: Number(ap.structure), cls: 'struct-line', color: '#38bdf8' });
    }
  }

  const lines = [...(drawings[drawingKey()] || []), ...(draftLine ? [draftLine] : [])];
  const label = chartMode === 'D' ? '日K' : chartMode === 'W' ? '周K' : chartMode === 'M30' ? '30分钟K' : '月K';
  const btMarks = (current.source === 'bt' && window.btMarks?.length) ? window.btMarks : null;
  const built = buildKlineSvg({
    label: `${current.name}${label}`,
    all, bars, start: v.start, ind: chartIndicators, lines, levels, clipId: 'priceClip', scoreTrack: aScoreTrack, btMarks,
  });
  chartGeom = built.geom;
  $('#chartStage').innerHTML = built.svg;
  updateKlineHud($('#chartHud'), all, chartIndicators, v.start + bars.length - 1);
  try { drawBtPosCurve(bars, v); } catch (_) {}

  if (chartScrollLatest) {
    scrollStageRight($('#chartStage'));
    chartScrollLatest = false;
  }

  let btTipBanner = '';
  if (current.source === 'bt' && window.btMarks) {
    const buys = window.btMarks.filter(t => t.act === 'BUY' || t.act === 'ADD').length;
    const sells = window.btMarks.length - buys;
    btTipBanner = `<div class="bt-mark-tip" id="btMarkTip"><span>回测买卖点：<b style="color:#ff3b46">B 买入/加仓 ${buys}</b> · <b style="color:#00c87a">S 卖出/减仓 ${sells}</b>｜下方为单标的持仓比例曲线｜支持十字光标、MA60、MACD、滚轮缩放与画线</span><button class="btn active" id="btBackBtn" type="button">返回策略回测</button></div>`;
  }

  $('#chartHead').innerHTML = `<div class="chart-title"><h2>${escHtml(current.name)} · ${label}</h2><p>${escHtml(current.code)}｜当前显示 ${bars.length} 根｜${bars[0][0]} 至 ${bars.at(-1)[0]}｜全量 ${all[0][0]} 至 ${all.at(-1)[0]}｜${current.source === 'bt' ? '策略回测标的' : (current.volumeCoverage >= 90 ? '成交量完整' : current.volumeCoverage > 0 ? `成交量覆盖 ${current.volumeCoverage}%` : '数据源未提供成交量')}</p></div>
    <div class="level-box"><span>窗口末收盘</span><b>${fmt(bars.at(-1)[4])}</b></div>
    <div class="level-box"><span>可视支撑</span><b class="pos">${fmt(built.support)}</b></div>
    <div class="level-box"><span>可视压力</span><b class="neg">${fmt(built.resistance)}</b></div>${btTipBanner}`;
  const btBack = $('#btBackBtn');
  if (btBack) btBack.onclick = () => openSheet('btSheet');

  const slider = $('#rangeSlider');
  slider.max = Math.max(0, all.length - v.count);
  slider.value = v.start;
  slider.disabled = all.length <= v.count;
  $('#rangeLabel').textContent = `${bars[0][0]} — ${bars.at(-1)[0]}`;
}

function renderChart(withList = false) {
  if (!current) return;
  if (withList) renderAssetList();
  loadAndRenderAssetHistory(current);
  drawChart();
  renderAnalysis();
}

function pointerData(e) {
  const svg = $('#chartStage svg');
  if (!svg || !chartGeom) return null;
  const r = svg.getBoundingClientRect(), g = chartGeom;
  const sx = (e.clientX - r.left) / r.width * g.W;
  const sy = (e.clientY - r.top) / r.height * g.H;
  if (sy < g.p.t || sy > g.priceBottom || sx < g.p.l || sx > g.W - g.p.r) return null;
  const i = Math.max(0, Math.min(g.allLength - 1, Math.round((sx - g.p.l) / g.step - 0.5) + g.start));
  const v = g.hi - (sy - g.p.t) / (g.priceBottom - g.p.t) * (g.hi - g.lo);
  return { i, v };
}

// =========================================================================
// Event Bindings (Indicators, Zoom, Pan, Draw, Crosshair, Watchlist)
// =========================================================================

$('#toggleMa60Btn').onclick = () => { showMa60 = !showMa60; syncIndicatorButtons(); drawChart(); if (stockCurrent?.bars) drawStockChart(); };
$('#stockMa60Btn').onclick = () => { showMa60 = !showMa60; syncIndicatorButtons(); if (stockCurrent?.bars) drawStockChart(); if (current?.bars) drawChart(); };
$('#toggleMacdBtn').onclick = () => { showMacd = !showMacd; syncIndicatorButtons(); drawChart(); if (stockCurrent?.bars) drawStockChart(); };
$('#stockMacdBtn').onclick = () => { showMacd = !showMacd; syncIndicatorButtons(); if (stockCurrent?.bars) drawStockChart(); if (current?.bars) drawChart(); };
$('#toggleHistBtn').onclick = () => { showHistScore = !showHistScore; syncIndicatorButtons(); drawChart(); if (stockCurrent?.bars) drawStockChart(); };
$('#stockHistBtn').onclick = () => { showHistScore = !showHistScore; syncIndicatorButtons(); if (stockCurrent?.bars) drawStockChart(); if (current?.bars) drawChart(); };
$('#toggleLevelsBtn').onclick = () => { showLevels = !showLevels; syncIndicatorButtons(); drawChart(); };

$('#assetStarBtn').onclick = () => {
  if (!current) return;
  toggleStar({ type: 'asset', code: current.code, name: current.name, category: current.category || '外盘' });
};
$('#stockStarBtn').onclick = () => {
  if (!stockCurrent) return;
  toggleStar({ type: 'stock', code: stockCurrent.code, name: stockCurrent.name, industry: stockCurrent.industry || stockAllInd?.name || (stockSrc === 'sw' ? '有色金属' : '') });
};

$('#watchlistFilters').onclick = e => {
  const b = e.target.closest('[data-wl-filter]');
  if (!b) return;
  wlFilter = b.dataset.wlFilter;
  $('#watchlistFilters').querySelectorAll('[data-wl-filter]').forEach(x => x.classList.toggle('active', x === b));
  renderWatchlistPage();
};

$('#watchlistTable').onclick = async e => {
  const del = e.target.closest('[data-wl-del-code]');
  if (del) {
    watchlist = watchlist.filter(x => !(x.type === del.dataset.wlDelType && x.code === del.dataset.wlDelCode));
    saveWatchlist();
    syncWatchlistUI();
    return;
  }
  const openA = e.target.closest('[data-wl-open-asset]');
  if (openA) {
    const code = openA.dataset.wlOpenAsset;
    let found = valid.find(x => x.code === code);
    if (!found) {
      await ensureExternal().catch(() => {});
      found = (window.HT_EXTERNAL_DATA?.items || []).find(x => x.code === code);
    }
    if (found) { window.btMarks = null; current = found; chartMode = 'D'; resetView(); openSheet('chartSheet'); }
    return;
  }
  const openS = e.target.closest('[data-wl-open-stock]');
  if (openS) {
    const code = openS.dataset.wlOpenStock, name = openS.dataset.wlOpenName || '';
    analyzeCustomStock(code, name, false, { statusEl: $('#wlSearchStatus'), returnTab: 'watchlistSheet' });
  }
};

$('#chartPeriods').onclick = async e => {
  const b = e.target.closest('[data-chart-mode]');
  if (!b) return;
  const mode = b.dataset.chartMode;
  if (mode === 'M30') {
    try { await ensureBars30(current); } catch (_) { alert('该品种暂无30分钟K线数据'); return; }
  }
  chartMode = mode;
  view[mode] = { count: VIEW_DEFAULTS[mode] || 120, start: null };
  chartScrollLatest = true;
  draftLine = null;
  document.querySelectorAll('[data-chart-mode]').forEach(x => x.classList.toggle('active', x === b));
  drawChart();
};

$('#analysisPeriods').onclick = e => {
  const b = e.target.closest('[data-analysis-period]');
  if (!b) return;
  analysisPeriod = b.dataset.analysisPeriod;
  chartHistPeriod = analysisPeriod;
  document.querySelectorAll('[data-analysis-period]').forEach(x => x.classList.toggle('active', x === b));
  renderAnalysis();
  renderAssetHistoryCard();
  drawChart();
};

$('#rangeSlider').oninput = e => { view[chartMode].start = Number(e.target.value); drawChart(); };
$('#latestBtn').onclick = () => { const all = allBars(), v = view[chartMode]; v.start = Math.max(0, all.length - v.count); chartScrollLatest = true; drawChart(); };

$('#stockRangeSlider').oninput = e => { if (!stockCurrent?.bars) return; stockView[stockMode].start = Number(e.target.value); drawStockChart(); };
$('#stockLatestBtn').onclick = () => { if (!stockCurrent?.bars) return; const all = stockBars(), v = stockView[stockMode]; v.start = Math.max(0, all.length - v.count); stockScrollLatest = true; drawStockChart(); };

const chartWheelState = { acc: 0, ts: 0 };
$('#chartStage').addEventListener('wheel', e => {
  e.preventDefault();
  if (drawingMode) return;
  const steps = consumeWheelSteps(e, chartWheelState);
  if (!steps) return;
  const all = allBars(), v = view[chartMode], old = v.count;
  const delta = Math.max(2, Math.round(old * 0.06)) * steps;
  const next = Math.max(20, Math.min(all.length, old + delta));
  const ratio = wheelAnchorRatio(e, $('#chartStage'));
  v.count = next;
  v.start = Math.round(v.start + (old - next) * ratio);
  drawChart();
}, { passive: false });

$('#drawBtn').onclick = () => {
  drawingMode = !drawingMode;
  draftLine = null;
  $('#drawBtn').classList.toggle('active', drawingMode);
  $('#drawBtn').textContent = drawingMode ? '结束画线' : '画趋势线';
  $('#chartStage').classList.toggle('drawing', drawingMode);
  drawChart();
};
$('#clearDrawBtn').onclick = () => { delete drawings[drawingKey()]; draftLine = null; saveDrawings(); drawChart(); };

$('#chartStage').addEventListener('pointerdown', e => {
  if (drawingMode) {
    const q = pointerData(e);
    if (!q) return;
    drag = { type: 'draw', point: q };
    draftLine = { i1: q.i, v1: q.v, i2: q.i, v2: q.v };
  } else {
    drag = { type: 'pan', x: e.clientX, start: view[chartMode].start };
    $('#chartStage').classList.add('dragging');
  }
  $('#chartStage').setPointerCapture(e.pointerId);
});
$('#chartStage').addEventListener('pointermove', e => {
  if (drag) {
    if (drag.type === 'draw') {
      const q = pointerData(e);
      if (!q) return;
      draftLine = { i1: drag.point.i, v1: drag.point.v, i2: q.i, v2: q.v };
    } else {
      const delta = Math.round((drag.x - e.clientX) / Math.max(1, $('#chartStage').clientWidth) * view[chartMode].count);
      view[chartMode].start = drag.start + delta;
    }
    drawChart();
  } else if (!drawingMode) {
    updateCrosshair($('#chartStage'), $('#chartHud'), chartGeom, allBars(), chartIndicators, e);
  }
});
$('#chartStage').addEventListener('pointerup', () => {
  if (drag?.type === 'draw' && draftLine && (draftLine.i1 !== draftLine.i2 || Math.abs(draftLine.v1 - draftLine.v2) > 0)) {
    (drawings[drawingKey()] ??= []).push(draftLine);
    saveDrawings();
  }
  drag = null;
  draftLine = null;
  $('#chartStage').classList.remove('dragging');
  drawChart();
});
$('#chartStage').addEventListener('pointerleave', () => {
  if (!drag) clearCrosshair($('#chartStage'), $('#chartHud'), chartGeom, allBars(), chartIndicators);
});

$('#stockDrawBtn').onclick = () => {
  stockDrawing = !stockDrawing;
  stockDraft = null;
  $('#stockDrawBtn').classList.toggle('active', stockDrawing);
  $('#stockDrawBtn').textContent = stockDrawing ? '结束画线' : '画趋势线';
  $('#stockChart').classList.toggle('drawing', stockDrawing);
  if (stockCurrent?.bars) drawStockChart();
};
$('#stockClearBtn').onclick = () => {
  if (!stockCurrent) return;
  delete stockLines[stockCurrent.code + '|' + stockMode];
  stockDraft = null;
  saveStockLines();
  drawStockChart();
};

const stockWheelState = { acc: 0, ts: 0 };
$('#stockChart').addEventListener('wheel', e => {
  e.preventDefault();
  if (stockDrawing || !stockCurrent?.bars) return;
  const steps = consumeWheelSteps(e, stockWheelState);
  if (!steps) return;
  const all = stockBars(), v = stockView[stockMode], old = v.count;
  const delta = Math.max(2, Math.round(old * 0.06)) * steps;
  const next = Math.max(20, Math.min(all.length, old + delta));
  const ratio = wheelAnchorRatio(e, $('#stockChart'));
  v.count = next;
  v.start = Math.round(v.start + (old - next) * ratio);
  drawStockChart();
}, { passive: false });

$('#stockChart').addEventListener('pointerdown', e => {
  if (stockDrawing) {
    const q = stockPoint(e);
    if (!q) return;
    stockDrag = { type: 'draw', point: q };
    stockDraft = { i1: q.i, v1: q.v, i2: q.i, v2: q.v };
  } else {
    stockDrag = { type: 'pan', x: e.clientX, start: stockView[stockMode].start };
    $('#stockChart').classList.add('dragging');
  }
  $('#stockChart').setPointerCapture(e.pointerId);
});
$('#stockChart').addEventListener('pointermove', e => {
  if (stockDrag) {
    if (stockDrag.type === 'draw') {
      const q = stockPoint(e);
      if (!q) return;
      stockDraft = { i1: stockDrag.point.i, v1: stockDrag.point.v, i2: q.i, v2: q.v };
    } else {
      const delta = Math.round((stockDrag.x - e.clientX) / Math.max(1, $('#stockChart').clientWidth) * stockView[stockMode].count);
      stockView[stockMode].start = stockDrag.start + delta;
    }
    drawStockChart();
  } else if (!stockDrawing && stockCurrent?.bars) {
    updateCrosshair($('#stockChart'), $('#stockHud'), stockGeom, stockBars(), stockIndicators, e);
  }
});
$('#stockChart').addEventListener('pointerup', () => {
  if (stockDrag?.type === 'draw' && stockDraft) {
    (stockLines[stockCurrent.code + '|' + stockMode] ??= []).push(stockDraft);
    saveStockLines();
  }
  stockDrag = null;
  stockDraft = null;
  $('#stockChart').classList.remove('dragging');
  if (stockCurrent?.bars) drawStockChart();
});
$('#stockChart').addEventListener('pointerleave', () => {
  if (!stockDrag && stockCurrent?.bars) clearCrosshair($('#stockChart'), $('#stockHud'), stockGeom, stockBars(), stockIndicators);
});

// Init
attachStockSearch('#wlStockSearchInput', '#wlStockAnalyzeBtn', '#wlStockSuggest', '#wlSearchStatus', 'watchlistSheet');
updateHero();
renderTable();
renderAssetList();
syncWatchlistUI();
