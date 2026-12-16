import { card, codeBlock, copyButton, disclosure, h, icon, pageHead, pill, table } from '../ui.js';

const statusView = { ok: ['good', 'check', 'Read'], empty: ['', 'minus', 'Empty'], partial: ['warning', 'alert', 'Partly read'], unreadable: ['critical', 'alert', 'Unreadable'] };

export function sourcesPage({ workspace }) {
  return [pageHead({ title: 'Data sources' }),
    card(table([
      { label: 'Kind', cell: source => h('span.cell-flex', icon(source.kind === 'run-history' ? 'activity' : 'file'), source.kind === 'run-history' ? 'Run journal directory' : 'Runtime configuration') },
      { label: 'Location', cell: source => h('span.mono', { style: { overflowWrap: 'anywhere' } }, source.location) },
      { label: 'Status', cell: source => { const [tone, iconName, label] = statusView[source.status]; return h(`span.pill${tone ? `.${tone}` : ''}`, icon(iconName), label); } },
      { label: 'Detail', cell: source => h('span.muted', [source.runs !== undefined ? `${source.runs} ${source.runs === 1 ? 'run' : 'runs'}` : null, source.detail].filter(Boolean).join(' · ')) },
    ], workspace.sources, { label: 'Sources' })),
    h('div', { style: { marginTop: '16px' } }, disclosure('Show your own runtimes',
      h('div', h('h3.disclosure-title', 'Name your runs'),
        snippet(`import { withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';

// Workers and gateways are recorded on their own. Wrap them to name the run and report its outcome.
await withRunTelemetry({}, { runtime: 'release-notes' }, async run => {
  // Start workers and open gateways here.
});`)),
      h('div', h('h3.disclosure-title', 'Point the console at it'),
        snippet(`ii-agent-runtime console \\
  --history ~/.local/state/ii-agent-runtime \\
  --config ./runtimes`))))];
}

function snippet(text) {
  return h('div', { style: { display: 'grid', gap: '8px' } }, codeBlock(text), h('div', copyButton(text)));
}

export { pill };
