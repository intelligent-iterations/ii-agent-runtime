// Shared console UI. Every value from a journal or configuration enters the DOM as text, never as markup.

const SVG = 'http://www.w3.org/2000/svg';

/** Objects that came from the server. h() shows one as text, so a journal can never supply attributes, markup or styles. */
const received = new WeakSet();

/** Parses a response from the server. Use it in place of JSON.parse, so h() can tell the server's objects from the page's own. */
export function parseReceived(text) {
  const parsed = JSON.parse(text);
  const unmarked = [parsed];
  while (unmarked.length) {
    const value = unmarked.pop();
    if (!value || typeof value !== 'object') continue;
    received.add(value);
    for (const part of Object.values(value)) unmarked.push(part);
  }
  return parsed;
}

/** h('div.card#id', { attrs, on: { click } }, ...children) */
export function h(tag, props, ...children) {
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const node = document.createElement(name || 'div');
  for (const part of rest) part[0] === '.' ? node.classList.add(part.slice(1)) : (node.id = part.slice(1));
  applyProps(node, props);
  append(node, children);
  return node;
}

export function s(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, String(value));
  append(node, children);
  return node;
}

/** Whether h()'s second argument sets attributes. A node, text, a list or an object from the server is a child instead. */
function isProps(value) {
  return !!value && typeof value === 'object' && !(value instanceof Node) && !Array.isArray(value) && !received.has(value);
}

function applyProps(node, props) {
  if (!isProps(props)) { append(node, [props]); return; }
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    else if (key === 'class') node.className += ` ${value}`;
    else if (key === 'style') Object.assign(node.style, value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'value' && 'value' in node) node.value = String(value);
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
}

/** Replace a node's children; skips null, undefined and false, and flattens arrays, like h(). */
export function fill(node, ...children) {
  node.replaceChildren();
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(received.has(child) ? JSON.stringify(child) : String(child)));
  }
}

const paths = {
  overview: 'M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z',
  runtimes: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.3 7 12 12l8.7-5M12 22V12',
  runs: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM10 8l6 4-6 4z',
  tools: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z',
  shield: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z',
  shieldCheck: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9 12l2 2 4-4',
  shieldX: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM14.5 9.5l-5 5M9.5 9.5l5 5',
  key: 'M2.59 18.59A2 2 0 0 0 2 20v2h3v-2h2v-2h2l1.41-1.41a6.5 6.5 0 1 0-4-4zM16.5 7.5h.01',
  server: 'M2 4h20v6H2zM2 14h20v6H2zM6 7h.01M6 17h.01',
  cloud: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z',
  cpu: 'M4 4h16v16H4zM9 9h6v6H9zM15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2',
  harness: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
  database: 'M3 5a9 3 0 1 0 18 0A9 3 0 1 0 3 5M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0',
  plus: 'M12 5v14M5 12h14',
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  alert: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01',
  minus: 'M5 12h14',
  slash: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM4.93 4.93l14.14 14.14',
  chevron: 'M9 18l6-6-6-6',
  arrow: 'M5 12h14M12 5l7 7-7 7',
  copy: 'M8 8h12v12H8zM4 16V4h12',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z',
  monitor: 'M2 3h20v14H2zM8 21h8M12 17v4',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  map: 'M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0zM12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  box: 'M21 8 12 3 3 8v8l9 5 9-5zM3 8l9 5 9-5M12 13v8',
  layers: 'M12 2 2 7l10 5 10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M16 13H8M16 17H8M10 9H8',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  sparkles: 'M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2zM19 3v4M21 5h-4',
  menu: 'M3 6h18M3 12h18M3 18h18',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  lock: 'M5 11h14v10H5zM7 11V7a5 5 0 0 1 10 0v4',
  play: 'M6 3l14 9-14 9z',
  stop: 'M6 6h12v12H6z',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  coins: 'M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4M16.71 13.88l.7.71-2.82 2.82',
  terminal: 'M4 17l6-6-6-6M12 19h8',
  filter: 'M22 3H2l8 9.46V19l4 2v-8.54z',
};

export function icon(name, label) {
  const svg = s('svg', { class: 'ico', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': label ? undefined : 'true', role: label ? 'img' : undefined, 'aria-label': label });
  svg.append(s('path', { d: paths[name] ?? paths.help }));
  return svg;
}

// Formatting
export const fmt = {
  int: value => new Intl.NumberFormat().format(value ?? 0),
  compact: value => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value ?? 0),
  pct: value => `${Math.round((value ?? 0) * 100)}%`,
  usd: microusd => microusd === undefined ? '\u2014' : `$${(microusd / 1_000_000).toFixed(microusd < 10_000_000 ? 2 : 0)}`,
  duration(ms) {
    if (ms === undefined || ms === null) return '\u2014';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes} min`;
    return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes / 60} h`;
  },
  ago(iso) {
    if (!iso) return '\u2014';
    const diff = Date.now() - Date.parse(iso);
    const units = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000]];
    for (const [unit, size] of units) if (diff >= size) return `${Math.floor(diff / size)}${unit} ago`;
    return 'just now';
  },
  time: iso => iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '\u2014',
  // A bare YYYY-MM-DD is a local calendar day; parsed as UTC it would show the day before west of Greenwich.
  date: iso => iso ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00` : iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '\u2014',
  shortId: id => id ? id.split('-').slice(1, 2).join('') || id.slice(0, 8) : '\u2014',
  digest: value => value ? value.replace(/^sha256:/, '').slice(0, 12) : '\u2014',
  image(image) {
    if (!image) return '\u2014';
    const [name, digest] = image.split('@');
    return digest ? `${name}@${digest.replace('sha256:', '').slice(0, 10)}` : name;
  },
  memory: mib => mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 ? 1 : 0)} GiB` : `${mib} MiB`,
};

// Status vocabulary: one icon, one word and one tone per state.
export const runStatus = {
  succeeded: { tone: 'good', icon: 'check', label: 'Succeeded', color: 'var(--good)' },
  // Recorded by the SDK on its own: the work is over, and only the application knew whether it went well.
  ended: { tone: '', icon: 'minus', label: 'Ended', color: 'var(--ink-3)' },
  failed: { tone: 'critical', icon: 'x', label: 'Failed', color: 'var(--critical)' },
  denied: { tone: 'serious', icon: 'shieldX', label: 'Denied', color: 'var(--serious)' },
  cancelled: { tone: '', icon: 'slash', label: 'Cancelled', color: 'var(--neutral)' },
  started: { tone: 'info', icon: 'activity', label: 'Running', color: 'var(--info)' },
};
export const verdictStatus = {
  allowed: { tone: 'good', icon: 'shieldCheck', label: 'Allowed', color: 'var(--good)', on: 'var(--good-on)' },
  refused: { tone: 'critical', icon: 'shieldX', label: 'Refused', color: 'var(--critical)', on: 'var(--critical-on)' },
  failed: { tone: 'warning', icon: 'alert', label: 'Failed', color: 'var(--warning)', on: 'var(--warning-on)' },
  pending: { tone: 'info', icon: 'clock', label: 'In progress', color: 'var(--info)', on: 'var(--info-on)' },
};
export const checkStatus = {
  finding: { tone: 'critical', icon: 'alert', label: 'Finding' },
  unknown: { tone: 'warning', icon: 'help', label: 'Unknown' },
  clear: { tone: 'good', icon: 'check', label: 'Clear' },
  'not-applicable': { tone: '', icon: 'minus', label: 'Not applicable' },
};

/** What each preflight result means and what to do about it. Shown beside results, in tooltips and on the Preflight page. */
export const checkMeaning = {
  finding: { means: 'The inspector found a way the granted access reaches something sensitive, such as a secret or a deploy path.',
    action: 'Narrow the grant to the exact values the agent needs, then run again. Admission refuses a run while a required check has a finding.' },
  unknown: { means: 'Preflight could not decide this check. Either its inspector lacked evidence, such as read access to a resource, or no inspector was configured for the provider.',
    action: 'Give the inspector what it lists as missing, then run again. Admission refuses a run while a required check is unknown, unless your application leaves that check out of its required checks.' },
  clear: { means: 'Checked with the evidence available, and no known risky pattern was found.',
    action: 'Nothing to do. Clear is not proof of safety: each check only covers the patterns it knows.' },
  'not-applicable': { means: 'The check does not apply to the tools this agent was granted.', action: 'Nothing to do.' },
  uninspected: { means: 'No inspector for this provider was passed to preflightTools, so preflight did not look at what these tools can reach.',
    action: 'Pass an inspector for the provider to preflightTools and run again. Until then the tools run unassessed, and admission refuses the run only if it requires this check.' },
  missing: { means: 'No preflight report was recorded, so the console cannot show what was checked. The run may still have been preflighted.',
    action: 'Call preflightTools inside the run, or pass the run\'s journal as its record option. With record: false no report is kept.' },
};
export const severityTone = { high: 'critical', warning: 'serious', info: 'info', none: 'good' };

export function pill(status, vocabulary = runStatus, override) {
  const entry = vocabulary[status] ?? { tone: '', icon: 'help', label: status };
  const tone = override ?? entry.tone;
  return h(`span.pill${tone ? `.${tone}` : ''}`, icon(entry.icon), entry.label);
}

/** preflightTools reports a provider without an inspector as one unknown check with this fixed id and summary. */
export const isUninspected = check => check.status === 'unknown' && check.id === `${check.provider}.coverage`
  && check.summary === 'No inspector configured for this provider';

export function checkPill(check) {
  if (isUninspected(check)) return h('span.pill.warning', icon('help'), 'Not checked');
  if (check.status === 'finding') return h(`span.pill.${severityTone[check.severity]}`, icon('alert'), `Finding · ${check.severity}`);
  return pill(check.status, checkStatus);
}

/**
 * The preflight result in one pill. With `href` it links to the checks behind it, and its tooltip says what the result
 * means, so "1 unknown" is never a dead end.
 */
export function preflightPill(summary, { href } = {}) {
  const [tone, iconName, label, key] = !summary ? ['outline', 'minus', 'Not recorded', 'missing']
    : summary.findings ? [severityTone[summary.highest], 'alert', `${summary.findings} ${summary.findings === 1 ? 'finding' : 'findings'}`, 'finding']
      : summary.unknown && summary.unknown === summary.uninspected && !summary.clear && !summary.notApplicable ? ['warning', 'help', 'Not checked', 'uninspected']
      : summary.unknown ? ['warning', 'help', `${summary.unknown} unknown`, 'unknown']
        : summary.coverage === 'partial' ? ['warning', 'help', 'Partial coverage', 'unknown'] : ['good', 'shieldCheck', 'No findings', 'clear'];
  const title = `${checkMeaning[key].means} ${href ? 'Open to see the checks.' : ''}`.trim();
  const tag = href ? 'a' : 'span';
  return h(`${tag}.pill.${tone}${href ? '.pill-link' : ''}`, { href, title, 'aria-label': `Preflight: ${label}. ${title}`,
    on: href ? { click: event => event.stopPropagation() } : undefined }, icon(iconName), label, href ? icon('chevron') : null);
}

const providerOrder = [];
/** Fixes provider colours for the whole workspace, alphabetically, so a provider keeps its colour on every page. */
export function registerProviders(providers) {
  providerOrder.splice(0, providerOrder.length, ...[...new Set(providers.filter(Boolean))].sort());
}

/** Eight categorical slots; providers past the eighth share a neutral colour instead of repeating a hue. */
export function providerColor(provider) {
  if (!providerOrder.includes(provider)) providerOrder.push(provider);
  const index = providerOrder.indexOf(provider);
  return index < 8 ? `var(--cat-${index + 1})` : 'var(--ink-3)';
}

export function providerTag(provider) {
  return h('span.provider-tag', h('span.swatch', { style: { background: providerColor(provider) } }), provider);
}

export function chip(text, { key, ref, iconName } = {}) {
  return h(`span.chip${ref ? '.ref' : ''}`, { title: key ? `${key}: ${text}` : text }, iconName ? icon(iconName) : null, key ? h('span.key', `${key}=`) : null, text);
}

export function card(...children) { return h('section.card', ...children); }
export function cardHead(title, sub, ...extra) { return h('div.card-head', h('h2', title), sub ? h('span.sub', sub) : null, ...extra); }

export function pageHead({ title, lede, meta, actions, badge }) {
  return h('header.page-head',
    h('div.titles', h('h1', title, badge ?? null), lede ? h('p.lede', lede) : null, meta?.length ? h('div.head-meta', meta) : null),
    actions?.length ? h('div.actions', actions) : null);
}

export function metaItem(iconName, ...content) { return h('span', icon(iconName), ...content); }

export function button(label, { iconName, primary, small, ghost, href, onClick, disabled, title } = {}) {
  const classes = `.btn${primary ? '.primary' : ''}${small ? '.small' : ''}${ghost ? '.ghost' : ''}`;
  const content = [iconName ? icon(iconName) : null, label];
  if (href) return h(`a${classes}`, { href, title }, content);
  return h(`button${classes}`, { type: 'button', disabled, title, on: onClick ? { click: onClick } : undefined }, content);
}

/**
 * A number to read, never a control: a flat tile with no border, shadow, hover or link inside it.
 * Anything that opens something is a bordered card, a table row or a pill with a chevron, so the two never look alike.
 */
export function statTile({ label, iconName, value, unit, foot }) {
  return h('div.stat.stat-tile', h('div.stat-label', iconName ? icon(iconName) : null, label),
    h('div.stat-value', value, unit ? h('small', ` ${unit}`) : null), foot ? h('div.stat-foot', foot) : null);
}

/** Content that stays out of the way until asked for, such as setup code: closed by default, opened with a click. */
export function disclosure(summary, ...content) {
  return h('details.disclosure', h('summary', icon('chevron'), h('span', summary)), h('div.disclosure-body', ...content));
}

export function emptyState({ iconName = 'database', title, body, action }) {
  return h('div.empty', h('div.empty-icon', icon(iconName)), h('h3', title), body ? h('p', body) : null, action ?? null);
}

export function callout(tone, iconName, ...content) {
  return h(`div.callout${tone ? `.${tone}` : ''}`, icon(iconName), h('div', ...content));
}

export function facts(rows) {
  return h('dl.facts', rows.filter(Boolean).flatMap(([term, value]) => [h('dt', term), h('dd', value ?? '\u2014')]));
}

/** columns: [{ label, cell(row) => node, align, width }] */
export function table(columns, rows, { onRow, empty, label } = {}) {
  if (!rows.length && empty) return empty;
  return h('div.table-wrap', { role: 'region', tabindex: '0', 'aria-label': label ?? 'Table' }, h('table',
    h('thead', h('tr', columns.map(column => h(`th${column.align === 'right' ? '.right' : ''}`, { style: column.width ? { width: column.width } : undefined }, column.label)),
      onRow ? h('th.chev-cell', { 'aria-hidden': 'true' }) : null)),
    h('tbody', rows.map(row => h(`tr${onRow ? '.link' : ''}`, {
      tabindex: onRow ? '0' : undefined,
      on: onRow ? { click: () => onRow(row), keydown: event => { if (event.key === 'Enter') onRow(row); } } : undefined,
    }, columns.map(column => h(`td${column.align === 'right' ? '.right' : ''}`, column.cell(row))),
    // A row that opens something ends in a chevron, so it reads as a link before it is hovered.
    onRow ? h('td.chev-cell', { 'aria-hidden': 'true' }, icon('chevron')) : null)))));
}

/** Tabs switch the visible panel and record the choice in the URL query. */
export function tabs(items, selected, onSelect) {
  return h('div.tabs', { role: 'tablist' }, items.map(item => h('button.tab', {
    type: 'button', role: 'tab', 'aria-selected': String(item.id === selected),
    on: { click: () => onSelect(item.id) },
  }, item.iconName ? icon(item.iconName) : null, item.label, item.count !== undefined ? h('span.badge', fmt.int(item.count)) : null)));
}

export function segmented(options, selected, onSelect, label) {
  return h('div.seg', { role: 'group', 'aria-label': label }, options.map(option => h('button', {
    type: 'button', 'aria-pressed': String(option.id === selected), on: { click: () => onSelect(option.id) },
  }, option.label, option.count !== undefined ? h('span.count', fmt.int(option.count)) : null)));
}

export function searchBox(value, onInput, placeholder) {
  const input = h('input', { type: 'search', value, placeholder, 'aria-label': placeholder, on: { input: event => onInput(event.target.value) } });
  return h('label.search', icon('search'), input);
}

export function copyButton(getText, label = 'Copy') {
  return button(label, { iconName: 'copy', small: true, onClick: async () => {
    try { await navigator.clipboard.writeText(typeof getText === 'function' ? getText() : getText); toast('Copied to clipboard'); }
    catch { toast('Copy failed. Select the text and copy it manually.'); }
  } });
}

let toastTimer;
export function toast(message) {
  document.querySelector('.toast')?.remove();
  const node = h('div.toast', { role: 'status' }, icon('check'), message);
  document.body.append(node);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.remove(), 2400);
}

export function segbar(parts, { thin, label } = {}) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const bar = h(`div.segbar${thin ? '.thin' : ''}`, { role: 'img', 'aria-label': label ?? parts.map(part => `${part.label} ${part.value}`).join(', ') },
    total ? parts.filter(part => part.value).map(part => h('i', { style: { width: `${(part.value / total) * 100}%`, background: part.color } })) : null);
  attachTooltip(bar, () => tooltipRows(label ?? 'Breakdown', parts.map(part => [part.label, fmt.int(part.value), part.color])));
  return bar;
}

// Tooltip shared by charts and compact figures.
let tip;
export function attachTooltip(node, content) {
  node.addEventListener('pointermove', event => showTooltip(event, content()));
  node.addEventListener('pointerleave', hideTooltip);
  node.addEventListener('focus', () => { const box = node.getBoundingClientRect(); showTooltip({ clientX: box.left + box.width / 2, clientY: box.top }, content()); });
  node.addEventListener('blur', hideTooltip);
}

export function tooltipRows(title, rows) {
  return [h('div.t-title', title), ...rows.map(([label, value, color]) => h('div.t-row',
    h('span', color ? h('span.dot', { style: { background: color } }) : null, label), h('strong.num', value)))];
}

function showTooltip(event, content) {
  tip ??= document.body.appendChild(h('div.tooltip', { role: 'tooltip' }));
  fill(tip, ...content);
  tip.hidden = false;
  const box = tip.getBoundingClientRect();
  const x = Math.min(event.clientX + 14, window.innerWidth - box.width - 8);
  const y = event.clientY - box.height - 12 < 8 ? event.clientY + 16 : event.clientY - box.height - 12;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${y}px`;
}

export function hideTooltip() { if (tip) tip.hidden = true; }

/** Native dialog with actions at the bottom right; Escape closes it and focus returns to the opener. */
export function openDialog({ title, body, actions }) {
  const opener = document.activeElement;
  const dialog = h('dialog', { 'aria-label': title }, h('div.dialog-body', h('h2', title), body), h('div.dialog-actions', actions(() => dialog.close())));
  dialog.addEventListener('close', () => { dialog.remove(); opener?.focus?.(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function codeBlock(text) { return h('pre.code', text); }
