// SVG charts. Thin marks, 2px surface gaps, recessive grid, a hover layer on every mark, text in text tokens.
import { attachTooltip, fmt, h, runStatus, s, tooltipRows } from './ui.js';

export const statusOrder = ['succeeded', 'ended', 'failed', 'denied', 'cancelled', 'started'];

/** Runs per day, stacked by status. One shared axis; status colour plus a legend and a table-backed tooltip. */
export function dailyRunsChart(days, { height = 180 } = {}) {
  const width = 640;
  const pad = { top: 8, right: 4, bottom: 22, left: 30 };
  const totals = days.map(day => statusOrder.reduce((sum, status) => sum + (day.byStatus[status] ?? 0), 0));
  const { max, ticks } = countAxis(Math.max(1, ...totals));
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const band = plotW / days.length;
  const barW = Math.min(24, band * 0.62);
  const y = value => pad.top + plotH - (value / max) * plotH;
  const svg = s('svg', { class: 'chart', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Runs per day for the last ${days.length} days` });
  for (const tick of ticks) {
    svg.append(s('line', { class: 'gridline', x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick) }));
    svg.append(s('text', { x: pad.left - 6, y: y(tick) + 3.5, 'text-anchor': 'end' }, fmt.compact(tick)));
  }
  days.forEach((day, index) => {
    const x = pad.left + band * index + (band - barW) / 2;
    const group = s('g', { class: 'bar-group', tabindex: '0', 'aria-label': `${fmt.date(day.date)}: ${totals[index]} runs` });
    let base = 0;
    const present = statusOrder.filter(status => day.byStatus[status]);
    present.forEach((status, position) => {
      const value = day.byStatus[status];
      const top = y(base + value);
      const gap = position > 0 ? 2 : 0;
      const barHeight = Math.max(0, y(base) - top - gap);
      group.append(position === present.length - 1 ? roundedTop(x, top, barW, barHeight, runStatus[status].color) :
        s('rect', { x, y: top, width: barW, height: barHeight, fill: runStatus[status].color }));
      base += value;
    });
    group.prepend(s('rect', { class: 'hit', x: pad.left + band * index, y: pad.top, width: band, height: plotH }));
    attachTooltip(group, () => tooltipRows(fmt.date(day.date), [
      ...statusOrder.filter(status => day.byStatus[status]).map(status => [runStatus[status].label, fmt.int(day.byStatus[status]), runStatus[status].color]),
      ['Total', fmt.int(totals[index])]]));
    svg.append(group);
    // Count back from today so the newest day is always labelled and labels never crowd each other.
    if ((days.length - 1 - index) % Math.ceil(days.length / 7) === 0)
      svg.append(s('text', { x: x + barW / 2, y: height - 6, 'text-anchor': 'middle' }, fmt.date(day.date)));
  });
  svg.append(s('line', { x1: pad.left, x2: width - pad.right, y1: y(0), y2: y(0), stroke: 'var(--border-strong)' }));
  return svg;
}

export function statusLegend(present = statusOrder) {
  return h('div.legend', present.map(status => h('span', h('span.swatch', { style: { background: runStatus[status].color } }), runStatus[status].label)));
}

/** A 14-day mini column chart for table rows. Single series: no legend; the column header names it. */
export function sparkColumns(days, { width = 112, height = 26 } = {}) {
  const totals = days.map(day => Object.values(day.byStatus).reduce((sum, value) => sum + value, 0));
  const failures = days.map(day => (day.byStatus.failed ?? 0) + (day.byStatus.denied ?? 0));
  const max = Math.max(1, ...totals);
  const band = width / days.length;
  const barW = Math.max(2, band - 2);
  const svg = s('svg', { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${totals.reduce((a, b) => a + b, 0)} runs in ${days.length} days` });
  days.forEach((day, index) => {
    const total = totals[index];
    const x = index * band;
    if (!total) { svg.append(s('rect', { x, y: height - 1, width: barW, height: 1, fill: 'var(--border-strong)' })); return; }
    const barH = Math.max(2, (total / max) * (height - 2));
    const badH = failures[index] ? Math.max(2, (failures[index] / max) * (height - 2)) : 0;
    const okH = Math.max(0, barH - (badH ? badH + 1 : 0));
    if (okH) svg.append(s('rect', { x, y: height - barH, width: barW, height: okH, rx: 1, fill: 'var(--ink-3)', opacity: 0.55 }));
    if (badH) svg.append(s('rect', { x, y: height - Math.min(badH, barH), width: barW, height: Math.min(badH, barH), fill: 'var(--critical)' }));
  });
  attachTooltip(svg, () => tooltipRows('Last 14 days', [['Runs', fmt.int(totals.reduce((a, b) => a + b, 0))], ['Failed or denied', fmt.int(failures.reduce((a, b) => a + b, 0)), 'var(--critical)']]));
  return svg;
}

/** Horizontal bars for a ranked comparison, with the value at the tip. */
export function barList(rows, { color = 'var(--cat-1)', format = fmt.int } = {}) {
  const max = Math.max(1, ...rows.map(row => row.value));
  return h('div', { style: { display: 'grid', gap: '10px' } }, rows.map(row => h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 140px) minmax(0, 1fr) 56px', gap: '10px', alignItems: 'center', fontSize: '13px' } },
    h('span.truncate', { title: row.label }, row.label),
    h('div.meter', { style: { height: '8px' } }, h('i', { style: { width: `${(row.value / max) * 100}%`, background: row.color ?? color } })),
    h('span.num.right', { style: { textAlign: 'right', color: 'var(--ink-2)' } }, format(row.value)))));
}

function roundedTop(x, y, width, height, fill) {
  const r = Math.min(4, height, width / 2);
  if (height <= 0) return s('g');
  return s('path', { fill, d: `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z` });
}

/** A count axis: whole-number steps of 1, 2 or 5 times a power of ten, about four of them, ending at or above the value. */
function countAxis(value) {
  const rough = Math.max(1, value / 4);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].find(candidate => candidate * magnitude >= rough) * magnitude;
  const max = Math.max(step, Math.ceil(value / step) * step);
  return { max, ticks: Array.from({ length: max / step + 1 }, (_, index) => index * step) };
}
