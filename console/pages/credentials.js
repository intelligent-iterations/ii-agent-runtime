import { card, cardHead, chip, emptyState, fmt, h, icon, pageHead, providerColor, providerTag, statTile, table } from '../ui.js';

/** Where keys come from: provider and resource, the key name, how it is injected, and who depends on it. Never values. */
export function credentialsPage({ workspace }) {
  const credentials = workspace.credentials;
  const head = pageHead({ title: 'Access and credentials' });
  if (!credentials.length) return [head, card(emptyState({ iconName: 'key', title: 'No credential references found',
    body: 'References appear when a run records its tool session or a runtime configuration declares credentialBindings.' }))];
  const providers = [...new Set(credentials.map(credential => credential.provider))];
  const assignments = new Set(credentials.map(credential => credential.assignment));
  return [head,
    h('div.grid.cols-3',
      statTile({ label: 'Credential references', iconName: 'key', value: fmt.int(credentials.length), foot: `${assignments.size} distinct injected names` }),
      statTile({ label: 'Providers', iconName: 'cloud', value: fmt.int(providers.length), foot: h('div.chips', providers.map(provider => providerTag(provider))) }),
      statTile({ label: 'Shared by several tools', iconName: 'link', value: fmt.int(credentials.filter(credential => credential.tools.length > 1).length), foot: 'A shared key widens what one leak exposes' })),
    card({ style: { marginTop: '16px' } }, cardHead('How keys reach tools', 'Hover a reference to trace it'), flowDiagram(credentials, workspace)),
    h('div.section-title', h('h2', 'References')),
    card(table([
      { label: 'Source', cell: credential => h('div', providerTag(credential.provider), h('div.secondary-text.mono', credential.resource)) },
      { label: 'Key', cell: credential => h('span.mono', credential.key) },
      { label: 'Injected as', cell: credential => chip(credential.assignment, { ref: true, iconName: 'lock' }) },
      { label: 'Declared by', cell: credential => h('div.chips', credential.origins.map(origin => h('span.pill.outline', origin))) },
      { label: 'Tools', cell: credential => credential.tools.length ? h('div.chips', credential.tools.map(tool => h('a', { href: `#/tools/${encodeURIComponent(tool)}` }, chip(toolName(tool))))) : h('span.faint', '\u2014') },
      { label: 'Runtimes', cell: credential => h('div', credential.runtimes.map(runtime => h('div', h('a', { href: `#/runtimes/${encodeURIComponent(runtime)}` }, runtime)))) },
    ], credentials, { label: 'Credential references' })),
    h('p.faint', { style: { fontSize: '12.5px', marginTop: '12px' } }, icon('lock'), ' The trusted host resolves each reference outside the worker at call time. Runs never journal resolved values.')];
}

/** Three columns: source → reference → consumer. Links are drawn after layout so they follow the real node positions. */
function flowDiagram(credentials, workspace) {
  const sources = [...new Set(credentials.map(credential => `${credential.provider} / ${credential.resource}`))];
  const consumers = [...new Set(credentials.flatMap(credential => credential.tools.length ? credential.tools : credential.runtimes.map(runtime => `runtime:${runtime}`)))];
  const node = (column, key, ...content) => h('div.flow-node', { dataset: { column, key } }, ...content);
  const diagram = h('div.flow',
    h('div.flow-col', h('h4', 'Credential source'), sources.map(source => node('source', source, h('div', providerTag(source.split(' / ')[0])), h('div.mono', source.split(' / ').slice(1).join(' / '))))),
    h('div.flow-col', h('h4', 'Reference and injection'), credentials.map(credential => node('ref', refKey(credential), h('div.mono', credential.key), h('div.faint', `→ ${credential.assignment}`)))),
    h('div.flow-col', h('h4', 'Used by'), consumers.map(consumer => {
      const tool = workspace.tools.find(item => item.id === consumer);
      return node('consumer', consumer, consumer.startsWith('runtime:') ? [h('div', consumer.slice(8)), h('div.faint', 'runtime configuration')] : [h('div', toolName(consumer)), h('div.faint', tool ? tool.runtimes.join(', ') : '')]);
    })));
  const links = credentials.flatMap(credential => [[`${credential.provider} / ${credential.resource}`, refKey(credential), credential],
    ...(credential.tools.length ? credential.tools : credential.runtimes.map(runtime => `runtime:${runtime}`)).map(consumer => [refKey(credential), consumer, credential])]);
  const draw = () => {
    diagram.querySelector('svg.links')?.remove();
    const box = diagram.getBoundingClientRect();
    if (!box.width) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('links');
    for (const [from, to, credential] of links) {
      const a = diagram.querySelector(`[data-key="${CSS.escape(from)}"]`)?.getBoundingClientRect();
      const b = diagram.querySelector(`[data-key="${CSS.escape(to)}"]`)?.getBoundingClientRect();
      if (!a || !b) continue;
      const x1 = a.right - box.left; const y1 = a.top + a.height / 2 - box.top;
      const x2 = b.left - box.left; const y2 = b.top + b.height / 2 - box.top;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M${x1},${y1} C${x1 + 20},${y1} ${x2 - 20},${y2} ${x2},${y2}`);
      path.dataset.ref = refKey(credential);
      path.style.stroke = providerColor(credential.provider);
      path.style.opacity = '0.55';
      svg.append(path);
    }
    diagram.prepend(svg);
  };
  diagram.addEventListener('pointerover', event => highlight(diagram, event.target.closest('.flow-node'), credentials));
  diagram.addEventListener('pointerleave', () => highlight(diagram, null, credentials));
  new ResizeObserver(draw).observe(diagram);
  return diagram;
}

function refKey(credential) { return `${credential.provider}|${credential.resource}|${credential.key}|${credential.assignment}`; }

function highlight(diagram, target, credentials) {
  const related = new Set();
  if (target) {
    const key = target.dataset.key;
    for (const credential of credentials) {
      const consumers = credential.tools.length ? credential.tools : credential.runtimes.map(runtime => `runtime:${runtime}`);
      const source = `${credential.provider} / ${credential.resource}`;
      if ([source, refKey(credential), ...consumers].includes(key)) { related.add(source); related.add(refKey(credential)); consumers.forEach(consumer => related.add(consumer)); }
    }
  }
  diagram.querySelectorAll('.flow-node').forEach(node => node.classList.toggle('hl', related.has(node.dataset.key)));
  diagram.querySelectorAll('svg.links path').forEach(path => { path.style.opacity = !target ? '0.55' : related.has(path.dataset.ref) ? '1' : '0.12'; path.style.strokeWidth = related.has(path.dataset.ref) && target ? '2.5' : '1.5'; });
}

/** A tool id is provider:name; people read the name. */
function toolName(id) {
  return id.slice(id.indexOf(':') + 1);
}
