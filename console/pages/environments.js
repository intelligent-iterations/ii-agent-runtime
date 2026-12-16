import { setQuery } from '../app.js';
import { button, card, cardHead, chip, emptyState, fmt, h, icon, pageHead, providerTag, statTile, table, tabs } from '../ui.js';

const hostingIcon = provider => provider === 'github' ? 'terminal' : provider === 'local' ? 'monitor' : 'cloud';

export function environmentsPage({ workspace, query }) {
  const tab = query.get('tab') ?? 'environments';
  const environments = workspace.environments;
  const head = pageHead({ title: 'Environments' });
  if (!environments.length) return [head, card(emptyState({ iconName: 'cloud', title: 'No environments recorded', body: 'Environments appear from run journals and runtime definition files.' }))];
  const images = groupBy(environments, environment => environment.image);
  const hosting = groupBy(environments, environment => environment.hosting ?? 'Not recorded');
  const panels = {
    environments: () => h('div.grid.cols-2', environments.map(environmentCard)),
    images: () => card(table([
      { label: 'Image', cell: ([image]) => h('div', h('div.mono.primary-text', { title: image }, fmt.image(image)), h('div.secondary-text', image.includes('@sha256:') ? 'Pinned by digest' : 'Not pinned')) },
      { label: 'Environments', align: 'right', cell: ([, items]) => h('span.num', items.length) },
      { label: 'Runtimes', cell: ([, items]) => h('div.chips', [...new Set(items.flatMap(item => item.runtimes))].map(runtime => chip(runtime))) },
      { label: 'Runs', align: 'right', cell: ([, items]) => h('span.num', fmt.int(items.reduce((sum, item) => sum + item.runs, 0))) },
    ], images, { label: 'Images' })),
    hosting: () => card(table([
      { label: 'Hosting', cell: ([provider]) => h('span.cell-flex', icon(hostingIcon(provider)), providerTag(provider)) },
      { label: 'Isolation', cell: ([, items]) => h('div.chips', [...new Set(items.map(item => item.isolation ?? '\u2014'))].map(value => chip(value))) },
      { label: 'Locations', cell: ([, items]) => h('div.chips', [...new Set(items.map(item => item.location).filter(Boolean))].map(value => chip(value))) },
      { label: 'Runs', align: 'right', cell: ([, items]) => h('span.num', fmt.int(items.reduce((sum, item) => sum + item.runs, 0))) },
    ], hosting, { label: 'Hosting providers' })),
  };
  return [head,
    h('div.grid.cols-3', { style: { marginBottom: '20px' } },
      statTile({ label: 'Environments', iconName: 'layers', value: fmt.int(environments.length), foot: 'Image, resources and placement' }),
      statTile({ label: 'Hosting providers', iconName: 'cloud', value: fmt.int(hosting.filter(([name]) => name !== 'Not recorded').length), foot: h('div.chips', hosting.map(([name]) => providerTag(name))) }),
      statTile({ label: 'Images', iconName: 'box', value: fmt.int(images.length), foot: `${images.filter(([image]) => image.includes('@sha256:')).length} pinned by digest` })),
    tabs([{ id: 'environments', label: 'Environments', count: environments.length }, { id: 'images', label: 'Images', count: images.length }, { id: 'hosting', label: 'Hosting', count: hosting.length }],
      tab, value => setQuery('tab', value === 'environments' ? undefined : value)),
    (panels[tab] ?? panels.environments)()];
}

function environmentCard(environment) {
  const resource = (label, value, max, text) => h('div.res-row', h('span', label), h('div.meter', h('i', { style: { width: `${Math.min(100, (value / max) * 100)}%` } })), h('span.num', { style: { textAlign: 'right' } }, text));
  return card(h('div.env-card',
    h('div.env-top', h('div.env-icon', icon(hostingIcon(environment.hosting))), h('div', { style: { flex: 1, minWidth: 0 } },
      h('h3', [environment.hosting ?? 'Unknown hosting', environment.isolation].filter(Boolean).join(' · ')),
      h('div.faint', { style: { fontSize: '12.5px' } }, environment.location ?? 'Location not recorded')),
    h('span.faint.num', { style: { fontSize: '12.5px' } }, `${fmt.int(environment.runs)} runs`)),
    h('div.mono.truncate', { title: environment.image, style: { fontSize: '12px', color: 'var(--ink-2)' } }, environment.image),
    h('div', { style: { display: 'grid', gap: '8px' } },
      resource('CPU', environment.cpu, 4, `${environment.cpu} vCPU`),
      resource('Memory', environment.memoryMiB, 8192, fmt.memory(environment.memoryMiB)),
      environment.timeoutSeconds ? resource('Timeout', environment.timeoutSeconds, 7200, fmt.duration(environment.timeoutSeconds * 1000)) : null,
      environment.diskGiB ? resource('Disk', environment.diskGiB, 80, `${environment.diskGiB} GiB`) : null),
    h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } }, h('span.faint', { style: { fontSize: '12.5px' } }, 'Used by'),
      environment.runtimes.map(runtime => h('a', { href: `#/runtimes/${encodeURIComponent(runtime)}` }, chip(runtime))),
      environment.setupCommands ? h('span.pill.outline', `${environment.setupCommands} setup commands`) : null)));
}

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) { const value = key(item); groups.set(value, [...(groups.get(value) ?? []), item]); }
  return [...groups.entries()];
}

export { cardHead };
