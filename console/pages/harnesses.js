import { barList } from '../charts.js';
import { card, cardHead, emptyState, fmt, h, pageHead, table } from '../ui.js';

/** Harnesses as recorded by run journals and definition files; nothing here is typed in by the console. */
export function harnessesPage({ workspace }) {
  const harnesses = workspace.harnesses;
  const byModel = Object.entries(harnesses.reduce((sum, harness) => ({ ...sum, [harness.model]: (sum[harness.model] ?? 0) + harness.runs }), {}))
    .map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
  return [pageHead({ title: 'Harnesses' }),
    harnesses.length ? h('div.grid.cols-main',
      card(table([
        { label: 'Harness', cell: harness => h('div', h('div.primary-text', `${harness.name ?? 'Unnamed harness'} ${harness.version}`), h('div.secondary-text', harness.name ? '' : 'The journal did not record the harness name')) },
        { label: 'Model', cell: harness => h('span.mono', harness.model) },
        { label: 'Runtimes', cell: harness => h('div', harness.runtimes.map(runtime => h('div', h('a', { href: `#/runtimes/${encodeURIComponent(runtime)}` }, runtime)))) },
        { label: 'Runs', align: 'right', cell: harness => h('span.num', fmt.int(harness.runs)) },
        { label: 'Last run', cell: harness => harness.lastRunAt ? fmt.ago(harness.lastRunAt) : h('span.faint', 'Definition only') },
      ], harnesses, { label: 'Harnesses in use' })),
      card(cardHead('Runs by model'), h('div.card-body', barList(byModel))))
      : card(emptyState({ iconName: 'harness', title: 'No harness recorded yet' }))];
}
