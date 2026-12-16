// Console shell: data loading, live updates, hash routing, navigation and theme.
import { h, icon, button, fmt, fill, parseReceived, registerProviders } from './ui.js';
import { overviewPage } from './pages/overview.js';
import { runtimesPage, runtimePage } from './pages/runtimes.js';
import { runsPage, runPage } from './pages/runs.js';
import { toolsPage, toolPage } from './pages/tools.js';
import { credentialsPage } from './pages/credentials.js';
import { harnessesPage } from './pages/harnesses.js';
import { environmentsPage } from './pages/environments.js';
import { sourcesPage } from './pages/sources.js';

const state = { workspace: undefined, version: undefined, renders: 0, polling: false, stale: false };
/** How often a visible page asks whether the workspace changed. An unchanged workspace costs one empty 304 response. */
const POLL_MS = 5_000;

const nav = [
  { group: null, items: [
    { id: 'overview', label: 'Overview', href: '#/', icon: 'overview' },
    { id: 'runtimes', label: 'Runtimes', href: '#/runtimes', icon: 'runtimes', count: ws => ws.runtimes.length },
    { id: 'runs', label: 'Runs', href: '#/runs', icon: 'runs', count: ws => ws.runs.length },
  ] },
  { group: 'Library', items: [
    { id: 'tools', label: 'Tools and grants', href: '#/tools', icon: 'tools', count: ws => ws.tools.length },
    { id: 'harnesses', label: 'Harnesses', href: '#/harnesses', icon: 'harness', count: ws => ws.harnesses.length },
    { id: 'credentials', label: 'Access and credentials', href: '#/credentials', icon: 'key', count: ws => ws.credentials.length },
    { id: 'environments', label: 'Environments', href: '#/environments', icon: 'cloud', count: ws => ws.environments.length },
  ] },
  { group: 'Workspace', items: [
    { id: 'sources', label: 'Data sources', href: '#/sources', icon: 'database' },
  ] },
];

const routes = [
  [/^\/$/, () => ({ nav: 'overview', crumbs: [], render: overviewPage })],
  [/^\/runtimes$/, () => ({ nav: 'runtimes', crumbs: [['Runtimes']], render: runtimesPage })],
  [/^\/runtimes\/([^/]+)$/, ([id]) => ({ nav: 'runtimes', crumbs: [['Runtimes', '#/runtimes'], [id]], render: ctx => runtimePage(ctx, id) })],
  [/^\/runs$/, () => ({ nav: 'runs', crumbs: [['Runs']], render: runsPage })],
  [/^\/runs\/([^/]+)$/, ([id]) => ({ nav: 'runs', crumbs: [['Runs', '#/runs'], [`Run ${fmt.shortId(id)}`]], render: ctx => runPage(ctx, id) })],
  [/^\/tools$/, () => ({ nav: 'tools', crumbs: [['Tools and grants']], render: toolsPage })],
  [/^\/tools\/([^/]+)$/, ([name]) => ({ nav: 'tools', crumbs: [['Tools and grants', '#/tools'], [name]], render: ctx => toolPage(ctx, name) })],
  [/^\/credentials$/, () => ({ nav: 'credentials', crumbs: [['Access and credentials']], render: credentialsPage })],
  [/^\/harnesses$/, () => ({ nav: 'harnesses', crumbs: [['Harnesses']], render: harnessesPage })],
  [/^\/environments$/, () => ({ nav: 'environments', crumbs: [['Environments']], render: environmentsPage })],
  [/^\/sources$/, () => ({ nav: 'sources', crumbs: [['Data sources']], render: sourcesPage })],
];

async function receivedBody(response) {
  try { return parseReceived(await response.text()); } catch { return {}; }
}

export async function api(path, options) {
  const response = await fetch(path, options);
  const body = await receivedBody(response);
  if (!response.ok) throw Object.assign(new Error(body.error ?? `Request failed (${response.status})`), { status: response.status, body });
  return body;
}

/**
 * Fetches the workspace only when it changed. The server's version is its ETag; sent back as If-None-Match, an
 * unchanged workspace is answered with 304 and no body. Returns whether the workspace changed.
 */
async function load() {
  const response = await fetch('/api/workspace', { cache: 'no-store', headers: state.version ? { 'If-None-Match': state.version } : {} });
  document.querySelector('.refresh-button')?.setAttribute('title', `Checked ${new Date().toLocaleTimeString()}. The console checks every ${POLL_MS / 1000} seconds.`);
  if (response.status === 304) return false;
  const body = await receivedBody(response);
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  state.workspace = body;
  state.version = response.headers.get('ETag') ?? undefined;
  const { tools, credentials, environments, runtimes } = body;
  registerProviders([...tools.map(tool => tool.provider), ...credentials.map(item => item.provider), ...environments.map(item => item.hosting),
    ...runtimes.map(item => item.placement?.hosting)]);
  return true;
}

function parseLocation() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, query = ''] = raw.split('?');
  return { path: path || '/', query: new URLSearchParams(query) };
}

/** Updates one query parameter without adding a history entry, then re-renders. */
export function setQuery(key, value) {
  const { path, query } = parseLocation();
  if (value === undefined || value === null || value === '') query.delete(key); else query.set(key, value);
  const next = `#${path}${query.toString() ? `?${query}` : ''}`;
  history.replaceState(null, '', next);
  render();
}

/** Goes to a route. */
export function navigate(hash) { location.hash = hash; }

/** Loads the workspace if it changed, then draws the current route. `live` keeps the reader's place on the page. */
async function render({ live = false } = {}) {
  const ticket = ++state.renders;
  try {
    await load();
  } catch (error) {
    // A failed check keeps showing the data already on screen; only a first load has nothing to show.
    if (ticket === state.renders && !state.workspace) fill(document.querySelector('.main .page-slot'),
      h('div.page', h('div.callout.critical', icon('alert'), h('div', h('strong', 'The console could not load the workspace. '), error.message))));
    return;
  }
  if (ticket === state.renders) await draw(ticket, { live });
}

async function draw(ticket, { live }) {
  const { path, query } = parseLocation();
  const match = routes.map(([pattern, build]) => { const found = path.match(pattern); return found ? build(found.slice(1).map(decodeURIComponent)) : undefined; }).find(Boolean)
    ?? { nav: '', crumbs: [['Not found']], render: () => h('div.page', h('h1', 'Page not found')) };
  const main = document.querySelector('.main .page-slot');
  const view = live ? captureView(main) : undefined;
  const page = await match.render({ workspace: state.workspace, query, live });
  if (ticket !== state.renders) return; // A newer render started while this page loaded its data.
  renderShell(match);
  fill(main, h('div.page', page));
  if (view) restoreView(main, view);
  state.stale = false;
  document.title = `${match.crumbs.at(-1)?.[0] ?? 'Overview'} · Agent Runtime console`;
}

/** Checks for changes while the page is visible, and redraws when the reader is not in a dialog or a form field. */
async function poll() {
  if (document.visibilityState !== 'visible' || state.polling) return;
  state.polling = true;
  try { if (await load()) state.stale = true; }
  catch { /* The next check retries; the page keeps the data it has. */ }
  finally { state.polling = false; }
  if (state.stale && !interacting()) await draw(++state.renders, { live: true });
}

function interacting() {
  const active = document.activeElement;
  return Boolean(document.querySelector('dialog[open]')) || Boolean(active?.matches('input, select, textarea'));
}

/** What a live redraw keeps: the scroll position, opened disclosures and checks, and the selected timeline row. */
function captureView(root) {
  return {
    scrollY: window.scrollY,
    details: [...root.querySelectorAll('details')].map(node => node.open),
    checks: new Map([...root.querySelectorAll('.check-row[data-check]')].map(node => [node.dataset.check, node.querySelector('.check-head')?.getAttribute('aria-expanded') === 'true'])),
    row: root.querySelector('.wf-row[aria-selected="true"]')?.dataset.key,
  };
}

function restoreView(root, view) {
  root.querySelectorAll('details').forEach((node, index) => { if (index < view.details.length) node.open = view.details[index]; });
  root.querySelectorAll('.check-row[data-check]').forEach(node => {
    const head = node.querySelector('.check-head');
    const wasOpen = view.checks.get(node.dataset.check);
    if (head && wasOpen !== undefined && wasOpen !== (head.getAttribute('aria-expanded') === 'true')) head.click();
  });
  if (view.row) root.querySelector(`.wf-row[data-key="${CSS.escape(view.row)}"]`)?.click();
  window.scrollTo(0, view.scrollY);
}

function renderShell(match) {
  document.querySelectorAll('.nav-item').forEach(item => item.setAttribute('aria-current', item.dataset.nav === match.nav ? 'page' : 'false'));
  document.querySelectorAll('.nav-count').forEach(node => { node.textContent = node.dataset.count ? fmt.int(nav.flatMap(g => g.items).find(i => i.id === node.dataset.count).count(state.workspace)) : ''; });
  const crumbs = document.querySelector('.crumbs');
  const parts = [['Agent Runtime', '#/'], ...match.crumbs];
  fill(crumbs, ...parts.flatMap(([label, href], index) => [index ? icon('chevron') : null,
    href && index < parts.length - 1 ? h('a', { href }, label) : h('span.current', label)]).filter(Boolean));
  document.querySelector('.shell').classList.remove('nav-open');
}

function buildShell() {
  const theme = localStorage.getItem('console-theme') ?? 'system';
  applyTheme(theme);
  const themeButton = (value, iconName, label) => h('button', { type: 'button', 'aria-pressed': String(theme === value), 'aria-label': label, title: label,
    dataset: { theme: value }, on: { click: () => { localStorage.setItem('console-theme', value); applyTheme(value);
      document.querySelectorAll('.theme-switch button').forEach(node => node.setAttribute('aria-pressed', String(node.dataset.theme === value))); } } }, icon(iconName));
  const sidebar = h('nav.sidebar', { 'aria-label': 'Console' },
    h('a.brand', { href: '#/' }, h('span.brand-mark', h('img', { src: '/orca.svg', width: 22, height: 22, alt: '' })), 'Agent Runtime'),
    nav.map(group => [group.group ? h('div.nav-label', group.group) : null,
      group.items.map(item => h('a.nav-item', { href: item.href, dataset: { nav: item.id } }, icon(item.icon), item.label,
        item.count ? h('span.nav-count', { dataset: { count: item.id } }) : null))]),
    h('div.sidebar-foot',
      h('div.theme-switch', { role: 'group', 'aria-label': 'Theme' }, themeButton('system', 'monitor', 'System theme'), themeButton('light', 'sun', 'Light theme'), themeButton('dark', 'moon', 'Dark theme'))));
  const refreshButton = button('Refresh', { small: true, ghost: true, iconName: 'refresh', onClick: () => render({ live: true }) });
  refreshButton.classList.add('refresh-button');
  const topbar = h('div.topbar',
    h('button.icon-btn.menu-button', { type: 'button', 'aria-label': 'Menu', on: { click: () => document.querySelector('.shell').classList.toggle('nav-open') } }, icon('menu')),
    h('div.crumbs'), h('span.spacer'), refreshButton);
  fill(document.body, h('div.shell', sidebar, h('main.main', topbar, h('div.page-slot', h('div.loading', 'Loading workspace\u2026')))));
}

function applyTheme(theme) {
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(localStorage.getItem('console-theme') ?? 'system'));
window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
document.addEventListener('visibilitychange', () => poll());
setInterval(() => poll(), POLL_MS);
buildShell();
render();
