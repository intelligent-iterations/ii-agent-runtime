import { dailyRunsChart, sparkColumns, statusLegend, statusOrder } from '../charts.js';
import { navigate } from '../app.js';
import { button, card, cardHead, emptyState, fmt, h, icon, isUninspected, pageHead, pill, preflightPill, segbar, statTile, table, verdictStatus } from '../ui.js';

export function overviewPage({ workspace }) {
  const head = pageHead({ title: 'Overview' });
  if (!workspace.runtimes.length) return [head, card(emptyState({ iconName: 'runtimes', title: 'No runtimes found yet',
    body: 'Run an agent with an SDK run journal, or point the console at your history and configuration files. See Data sources for where it looked.',
    action: button('Data sources', { href: '#/sources' }) }))];
  return [head, stats(workspace), h('div.grid.cols-main', { style: { marginTop: '16px' } },
    card(cardHead('Runs per day', 'Last 14 days, all runtimes'), h('div.card-body', dailyRunsChart(combinedDaily(workspace.runtimes)),
      h('div', { style: { marginTop: '10px' } }, statusLegend(presentStatuses(workspace.runs))))),
    attention(workspace)),
  h('div.section-title', h('h2', 'Runtimes'), h('span.sub', `${workspace.runtimes.length} found`)),
  card(runtimeTable(workspace.runtimes))];
}

function stats(workspace) {
  const recent = workspace.runs.filter(run => Date.now() - Date.parse(run.startedAt) < 14 * 86_400_000);
  const reported = recent.filter(run => run.status !== 'started' && run.status !== 'ended');
  const succeeded = reported.filter(run => run.status === 'succeeded').length;
  const decisions = workspace.runs.reduce((sum, run) => ({ allowed: sum.allowed + run.decisions.allowed, refused: sum.refused + run.decisions.refused, failed: sum.failed + run.decisions.failed }), { allowed: 0, refused: 0, failed: 0 });
  const calls = decisions.allowed + decisions.refused + decisions.failed;
  const running = workspace.runs.filter(run => run.status === 'started').length;
  return h('div.grid.cols-4',
    statTile({ label: 'Runtimes', iconName: 'runtimes', value: fmt.int(workspace.runtimes.length),
      foot: running ? `${running} running` : 'None running' }),
    statTile({ label: 'Runs, last 14 days', iconName: 'runs', value: fmt.int(recent.length), foot: sparkColumns(combinedDaily(workspace.runtimes), { width: 150 }) }),
    statTile({ label: 'Success rate', iconName: 'check', value: reported.length ? fmt.pct(succeeded / reported.length) : '\u2014',
      foot: `${reported.filter(run => run.status === 'failed').length} failed · ${reported.filter(run => run.status === 'denied').length} denied by admission` }),
    statTile({ label: 'Tool calls refused', iconName: 'shieldX', value: fmt.int(decisions.refused), unit: `of ${fmt.int(calls)}`,
      foot: segbar([{ label: 'Allowed', value: decisions.allowed, color: verdictStatus.allowed.color }, { label: 'Refused', value: decisions.refused, color: verdictStatus.refused.color },
        { label: 'Failed', value: decisions.failed, color: verdictStatus.failed.color }], { label: 'Gateway decisions' }) }));
}

/** Items that need a person: open findings, incomplete assessments, refusals and recent failures. */
function attention(workspace) {
  const items = [];
  for (const runtime of workspace.runtimes) {
    const preflight = runtime.preflight;
    const latest = runtime.latestPreflight;
    const open = check => latest ? `#/runs/${encodeURIComponent(latest.runId)}?tab=preflight${check.id ? `&check=${encodeURIComponent(check.id)}` : ''}` : `#/runtimes/${encodeURIComponent(runtime.id)}?tab=permissions`;
    // A check no inspector looked at is shown as Not checked where the runtime is listed; it is not an open question for a person.
    const first = status => latest?.report.checks.find(check => check.status === status && !isUninspected(check));
    const undecided = (preflight?.unknown ?? 0) - (preflight?.uninspected ?? 0);
    if (preflight?.findings) items.push({ tone: 'critical', iconName: 'alert', title: `${runtime.id}: ${preflight.findings} preflight ${preflight.findings === 1 ? 'finding' : 'findings'}`,
      sub: first('finding')?.summary ?? 'Review the authority path before admitting the next run.', href: first('finding') ? open(first('finding')) : open({ id: '' }) });
    else if (undecided > 0) items.push({ tone: 'warning', iconName: 'help', title: `${runtime.id}: ${undecided} preflight check${undecided === 1 ? '' : 's'} unknown`,
      sub: !first('unknown') ? 'Preflight could not decide.' : isUninspected(first('unknown')) ? `Not checked: no inspector for ${first('unknown').provider}` : `Could not decide: ${first('unknown').summary}`, href: first('unknown') ? open(first('unknown')) : open({ id: '' }) });
    else if (preflight?.coverage === 'partial' && !preflight.uninspected) items.push({ tone: 'warning', iconName: 'help', title: `${runtime.id}: partial preflight coverage`,
      sub: 'The report does not claim to cover everything that was granted.', href: open({ id: '' }) });
    if (runtime.decisions.refused) items.push({ tone: 'critical', iconName: 'shieldX', title: `${runtime.id}: ${runtime.decisions.refused} refused tool ${runtime.decisions.refused === 1 ? 'call' : 'calls'}`, sub: 'The agent asked for something outside its grants.', href: `#/runtimes/${encodeURIComponent(runtime.id)}?tab=permissions` });
  }
  const running = workspace.runs.filter(run => run.status === 'started');
  for (const run of running.slice(0, 2)) items.unshift({ tone: 'info', iconName: 'activity', title: `${run.runtime} is running`, sub: `Started ${fmt.ago(run.startedAt)}`, href: `#/runs/${run.id}` });
  return card(cardHead('Needs attention', items.length ? `${items.length}` : ''), items.length
    ? h('div', items.slice(0, 6).map(item => h('a', { href: item.href, style: { display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr) 16px', gap: '10px', alignItems: 'center', padding: '11px 16px', borderTop: '1px solid var(--border)', textDecoration: 'none' } },
      h(`span.pill${item.tone ? `.${item.tone}` : ''}`, { style: { width: '28px', justifyContent: 'center', padding: 0 } }, icon(item.iconName)),
      h('span', { style: { minWidth: 0 } }, h('div.truncate', { style: { fontWeight: 500, fontSize: '13.5px' } }, item.title), h('div.faint.truncate', { style: { fontSize: '12.5px' } }, item.sub)),
      h('span.faint', icon('chevron')))))
    : h('div.card-body', h('div.callout.good', icon('check'), h('div', 'No open findings, refusals or running jobs.'))));
}

export function runtimeTable(runtimes) {
  return table([
    { label: 'Runtime', cell: runtime => h('div', h('div.primary-text', runtime.id), h('div.secondary-text', runtimeKind(runtime))) },
    { label: 'Placement', cell: runtime => runtime.placement ? h('div', h('div', runtime.placement.hosting), h('div.secondary-text', [runtime.placement.isolation, runtime.placement.location].filter(Boolean).join(' · ')))
      : h('span.faint', runtime.environment ? 'Not recorded' : '\u2014') },
    { label: 'Last run', cell: runtime => runtime.stats.lastRunAt ? h('div', h('div', fmt.ago(runtime.stats.lastRunAt)), h('div.secondary-text', `${fmt.int(runtime.stats.total)} ${runtime.stats.total === 1 ? 'run' : 'runs'}`)) : h('span.faint', '\u2014') },
    { label: 'Runs, 14 days', cell: runtime => sparkColumns(runtime.stats.daily) },
    { label: 'Success', align: 'right', cell: runtime => successRate(runtime) },
    { label: 'Preflight', cell: runtime => runtime.preflight || runtime.tools.length ? preflightPill(runtime.preflight) : h('span.faint', '\u2014') },
  ], runtimes, { onRow: runtime => navigate(`#/runtimes/${encodeURIComponent(runtime.id)}`), label: 'Runtimes' });
}

/** What a runtime runs, from its runs: its agent harness, or else an isolated worker, or a preflight check alone. */
function runtimeKind(runtime) {
  if (runtime.harness) return `${[runtime.harness.name, runtime.harness.version].filter(Boolean).join(' ')} · ${runtime.harness.model}`;
  if (!runtime.stats.total) return runtime.definition?.configuration.history === false ? 'Run history is off' : 'Definition only, no runs yet';
  return runtime.environment ? 'Isolated worker' : runtime.tools.length ? 'Preflight check' : '';
}

export function successRate(runtime) {
  const reported = reportedRuns(runtime);
  if (!reported) return h('span.faint', '\u2014');
  return h('span.num', fmt.pct(runtime.stats.byStatus.succeeded / reported));
}

/** Runs with a known outcome. One that only ended has none: no application said how it went. */
export function reportedRuns({ stats: { total, byStatus } }) {
  return total - byStatus.started - byStatus.ended;
}

export function combinedDaily(runtimes) {
  const days = runtimes[0]?.stats.daily.map(day => ({ date: day.date, byStatus: Object.fromEntries(statusOrder.map(status => [status, 0])) })) ?? [];
  for (const runtime of runtimes) runtime.stats.daily.forEach((day, index) => { for (const status of statusOrder) days[index].byStatus[status] += day.byStatus[status] ?? 0; });
  return days;
}

export function presentStatuses(runs) {
  return statusOrder.filter(status => runs.some(run => run.status === status));
}

export { pill };
