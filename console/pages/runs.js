import { api, navigate, setQuery } from '../app.js';
import { capabilityList, explainCall, preflightView } from '../permissions.js';
import { deploymentSteps, limitMeters, usageLimits } from '../run-resources.js';
import { button, callout, card, cardHead, chip, codeBlock, emptyState, facts, fmt, h, icon, metaItem, pageHead, pill, preflightPill, providerTag,
  searchBox, segmented, statTile, table, tabs, verdictStatus, fill } from '../ui.js';

export function runsPage({ workspace, query }) {
  const status = query.get('status') ?? 'all';
  const runtime = query.get('runtime') ?? '';
  const text = query.get('q') ?? '';
  const byRuntime = runtime ? workspace.runs.filter(run => run.runtime === runtime) : workspace.runs;
  const counts = status => byRuntime.filter(run => run.status === status).length;
  const shown = byRuntime.filter(run => (status === 'all' || run.status === status) && (!text || `${run.id} ${run.runtime} ${run.subject ?? ''}`.includes(text)));
  const toolbar = h('div.toolbar',
    segmented([{ id: 'all', label: 'All', count: byRuntime.length }, { id: 'started', label: 'Running', count: counts('started') }, { id: 'succeeded', label: 'Succeeded', count: counts('succeeded') },
      { id: 'ended', label: 'Ended', count: counts('ended') },
      { id: 'failed', label: 'Failed', count: counts('failed') }, { id: 'denied', label: 'Denied', count: counts('denied') }, { id: 'cancelled', label: 'Cancelled', count: counts('cancelled') }]
      .filter(option => option.id === 'all' || option.count), status, value => setQuery('status', value === 'all' ? undefined : value), 'Filter by status'),
    h('select.select', { style: { width: 'auto', minHeight: '32px', padding: '4px 10px' }, 'aria-label': 'Runtime', on: { change: event => setQuery('runtime', event.target.value) } },
      h('option', { value: '' }, 'All runtimes'), workspace.runtimes.filter(item => item.stats.total).map(item => h('option', { value: item.id, selected: item.id === runtime }, item.id))),
    h('span', { style: { flex: 1 } }),
    searchBox(text, value => { clearTimeout(runsPage.timer); runsPage.timer = setTimeout(() => setQuery('q', value), 250); }, 'Search run ID'));
  return [pageHead({ title: 'Runs' }),
    card(toolbar, runTable(shown, { showRuntime: !runtime, among: byRuntime }))];
}

/**
 * Runs, with the tool-call and preflight columns only where some run records them: an application that never opens a
 * tool session, such as a pipeline whose gateway grants repository access itself, would show None and Not recorded on every row.
 * `among` is the unfiltered set, so filtering never moves the columns.
 */
export function runTable(runs, { showRuntime = true, among = runs } = {}) {
  const { tools, preflight } = recorded(among);
  return table([
    { label: 'Run', cell: run => h('div', h('div.primary-text.mono', fmt.shortId(run.id)), h('div.secondary-text', fmt.time(run.startedAt))) },
    showRuntime ? { label: 'Runtime', cell: run => h('div', h('div', run.runtime), h('div.secondary-text', `Revision ${run.revision}`)) }
      : { label: 'Revision', cell: run => h('span.num', `Revision ${run.revision}`) },
    { label: 'Status', cell: run => pill(run.status) },
    { label: 'Duration', align: 'right', cell: run => h('span.num', run.status === 'started' ? fmt.ago(run.startedAt).replace(' ago', '') : fmt.duration(run.durationMs)) },
    tools ? { label: 'Tool calls', cell: run => decisionSummary(run.decisions) } : null,
    preflight ? { label: 'Preflight', cell: run => preflightPill(run.preflight) } : null,
    { label: 'Placement', cell: run => run.placement ? h('span.muted', [run.placement.hosting, run.placement.isolation].join(' · ')) : h('span.faint', '\u2014') },
  ].filter(Boolean), runs, { onRow: run => navigate(`#/runs/${run.id}`), label: 'Runs',
    empty: emptyState({ iconName: 'runs', title: 'No runs match', body: 'Change the filters, or start a run that records an SDK run journal.' }) });
}

/** Whether any of these runs records tool decisions, and whether any records a preflight or would be expected to. */
export function recorded(runs) {
  const tools = runs.some(run => decisionTotal(run.decisions) > 0);
  return { tools, preflight: runs.some(run => run.preflight || run.subject) };
}

function decisionTotal(decisions) {
  return decisions.allowed + decisions.refused + decisions.failed;
}

function decisionSummary(decisions) {
  const total = decisionTotal(decisions);
  if (!total) return h('span.faint', 'None');
  return h('span.cell-flex', h('span.num', fmt.int(total)),
    decisions.refused ? h('span.pill.critical', { style: { height: '20px' } }, icon('shieldX'), `${decisions.refused} refused`) : null,
    decisions.failed ? h('span.pill.warning', { style: { height: '20px' } }, icon('alert'), `${decisions.failed} failed`) : null);
}

export async function runPage({ workspace, query, live }, id) {
  const entry = workspace.runs.find(run => run.id === id);
  let detail;
  try { detail = await api(`/api/runs/${encodeURIComponent(id)}`); }
  catch (error) { return card(emptyState({ iconName: 'runs', title: 'Run unavailable', body: error.message, action: button('All runs', { href: '#/runs' }) })); }
  const { run, insight } = detail;
  const tab = query.get('tab') ?? 'timeline';
  const calls = insight.toolCalls;
  const head = pageHead({ title: `Run ${fmt.shortId(run.runId)}`, badge: pill(run.status),
    lede: h('span', h('a', { href: `#/runtimes/${encodeURIComponent(run.runtime)}` }, run.runtime), entry ? ` · revision ${entry.revision}` : '', ` · started ${fmt.time(run.startedAt)}`),
    meta: [run.harness ? metaItem('harness', `${[run.harness.name, run.harness.version].filter(Boolean).join(' ')}`, h('span.faint', '·'), run.harness.model) : null,
      insight.placement ? metaItem('cloud', [insight.placement.hosting, insight.placement.isolation, insight.placement.location].filter(Boolean).join(' · ')) : null,
      metaItem('link', h('span.mono', { title: run.runId }, run.runId))].filter(Boolean) });
  const shape = runShape(detail);
  const tileList = [
    statTile({ label: 'Duration', iconName: 'clock', value: run.status === 'started' ? fmt.ago(run.startedAt).replace(' ago', '') : fmt.duration(run.durationMs), foot: run.finishedAt ? `Finished ${fmt.time(run.finishedAt)}` : 'Still running' }),
    shape.tools && (calls.length || shape.agent) ? statTile({ label: 'Tool calls', iconName: 'tools', value: fmt.int(calls.length), foot: calls.length ? verdictPills(countVerdicts(calls)) : 'No tool calls recorded' }) : null,
    shape.model ? statTile({ label: 'Model', iconName: 'coins', value: fmt.compact(insight.usage.inputTokens + insight.usage.outputTokens), unit: 'tokens',
      foot: modelFoot(run, insight.usage) }) : null,
    shape.session ? statTile({ label: 'Preflight', iconName: 'shield', value: insight.preflight ? `${insight.preflight.checks.length} ${insight.preflight.checks.length === 1 ? 'check' : 'checks'}` : '\u2014', foot: preflightCounts(entry?.preflight) }) : null,
    shape.worker && run.worker ? statTile({ label: 'Worker', iconName: 'cloud', value: `${run.worker.cpu} CPU`, foot: `${fmt.memory(run.worker.memoryMiB)} · ${fmt.duration(run.worker.timeoutSeconds * 1000)} limit` }) : null,
    statTile({ label: 'Events', iconName: 'activity', value: fmt.int(detail.events.length), foot: detail.integrity?.droppedEvents ? `${detail.integrity.droppedEvents} dropped` : 'All recorded' }),
  ].filter(Boolean).slice(0, 4);
  const tiles = h(`div.grid.cols-${tileList.length}`, tileList);
  const panels = {
    timeline: () => timelinePanel(detail, query),
    preflight: () => preflightPanel(detail, query, live),
    permissions: () => permissionsPanel(detail, entry),
    deployment: () => deploymentPanel(detail, entry),
    events: () => eventsPanel(detail, query),
  };
  const tabList = [
    { id: 'timeline', label: 'Timeline' },
    shape.session ? { id: 'preflight', label: 'Preflight', count: insight.preflight?.checks.length } : null,
    shape.tools ? { id: 'permissions', label: 'Permissions', count: calls.length } : null,
    shape.worker || insight.placement ? { id: 'deployment', label: 'Deployment' } : null,
    { id: 'events', label: 'Events', count: detail.events.length },
  ].filter(Boolean);
  const shown = tabList.some(item => item.id === tab) ? tab : 'timeline';
  const rail = lifecycleRail(detail, shown, shape);
  return [head, tiles, rail ? card({ style: { marginTop: '16px' } }, rail) : null,
    h('div', { style: { marginTop: '20px' } }, tabs(tabList, shown, value => setQuery('tab', value === 'timeline' ? undefined : value))),
    panels[shown]()].filter(Boolean);
}

/**
 * What a run involved, read from its summary and journal. A preflight check starts no worker, a render runs no agent:
 * their stages, tiles and tabs are left out rather than shown as missing.
 */
function runShape({ run, events, insight }) {
  const has = prefix => events.some(event => event.type.startsWith(prefix));
  return {
    tools: Boolean(insight.toolSession || insight.preflight || insight.toolCalls.length || has('admission.')),
    // Preflight checks a tool session. A gateway that grants repositories itself records calls but opens no session, so none is missing.
    session: Boolean(insight.toolSession || insight.preflight || has('admission.')),
    worker: Boolean(run.worker || insight.deployment.length || has('worker.') || has('cleanup.')),
    agent: Boolean(run.harness || has('agent.')),
    model: Boolean(run.harness || insight.usage.modelRequests || has('model.')),
  };
}

/** Model use in one line, against the run's limits when its journal names them. */
function modelFoot(run, usage) {
  const { maxModelRequests, maxModelCostMicrousdPerRun } = run.limits ?? {};
  return `${fmt.int(usage.modelRequests)}${maxModelRequests ? ` of ${fmt.int(maxModelRequests)}` : ''} requests · ${fmt.usd(usage.reservedMicrousd ?? (maxModelCostMicrousdPerRun ? 0 : undefined))}${maxModelCostMicrousdPerRun ? ` of ${fmt.usd(maxModelCostMicrousdPerRun)}` : ''} reserved`;
}

function verdictPills(counts) {
  return h('span.cell-flex', ['allowed', 'refused', 'failed'].filter(verdict => counts[verdict]).map(verdict =>
    h(`span.pill.${verdictStatus[verdict].tone}`, { style: { height: '20px' } }, icon(verdictStatus[verdict].icon), `${counts[verdict]} ${verdict}`)));
}

function countVerdicts(calls) {
  return calls.reduce((sum, call) => { if (call.verdict !== 'pending') sum[call.verdict]++; return sum; }, { allowed: 0, refused: 0, failed: 0 });
}

/** Counts for a stat tile: what the report holds, in words. A tile is never a link; the Preflight tab and the rail open the report. */
function preflightCounts(summary) {
  if (!summary) return 'Not recorded';
  if (summary.unknown && summary.unknown === summary.uninspected && !summary.clear && !summary.notApplicable) return 'Not checked';
  return [summary.findings ? `${summary.findings} ${summary.findings === 1 ? 'finding' : 'findings'}` : null, summary.unknown ? `${summary.unknown} unknown` : null,
    summary.clear ? `${summary.clear} clear` : null, summary.notApplicable ? `${summary.notApplicable} not applicable` : null].filter(Boolean).join(' · ') || 'No checks';
}

/**
 * A run may start several workers, as a render and its validation do: cleanup is done after the last one, and failed if any failed.
 * The application's own event comes first, since it can cover more than the worker; the execution target records its teardown anyway.
 */
function finalCleanup(events) {
  const last = type => events.findLast(event => event.type === type);
  return events.find(event => cleanupFailed(event)) ?? last('cleanup.completed') ?? last('deployment.teardown.completed');
}

function cleanupFailed(event) {
  return event?.type === 'cleanup.failed' || event?.type === 'deployment.teardown.failed';
}

/** When the worker came up and was cut off from the network, from the application's events or else the execution target's. */
function workerEvents(events) {
  const all = (type, recorded) => { const own = events.filter(event => event.type === type); return own.length ? own : events.filter(event => event.type === recorded); };
  return { provisioned: all('worker.provisioned', 'deployment.worker.completed'), isolated: all('worker.isolated', 'deployment.isolated') };
}

/**
 * The stages a governed run passes through, read from conventional journal event types and shown in the order they happened.
 * Each step opens the tab that holds its detail, as a pipeline's steps do.
 */
function lifecycleRail(detail, openTab, shape) {
  const stages = inRecordedOrder(lifecycleStages(detail, shape).filter(stage => stage.applies || stage.event));
  if (!stages.length) return null;
  return h('div.rail', { role: 'list', 'aria-label': 'Run lifecycle' }, stages.map(stage => railStep(stage, detail.run.runId, openTab)));
}

/** Applications order these stages differently: recorded stages follow their timestamps; unrecorded ones keep their place. */
function inRecordedOrder(stages) {
  const recorded = stages.filter(stage => stage.event).sort((a, b) => a.event.offsetMs - b.event.offsetMs);
  return stages.map(stage => stage.event ? recorded.shift() : stage);
}

const stageIcon = { done: 'check', fail: 'x', blocked: 'shieldX', active: 'activity', none: 'minus' };

function railStep({ label, tab, state, meta, event }, runId, openTab) {
  const href = `#/runs/${encodeURIComponent(runId)}${tab === 'timeline' ? '' : `?tab=${tab}`}`;
  // Preflight and Admission open the same tab, and only Preflight is marked as the open one.
  const isOpen = tab === openTab && label !== 'Admission';
  return h(`div.rail-step.${state}`, { role: 'listitem' },
    h('a.rail-link', { href, 'aria-current': isOpen ? 'true' : undefined },
      h('span.rail-node', icon(stageIcon[state])), h('span.rail-label', label),
      h('span.rail-meta', meta, event ? ` · +${fmt.duration(event.offsetMs)}` : '')));
}

/** Every stage in its usual order. One that does not apply to this run is shown only if an event records it. */
function lifecycleStages(detail, shape) {
  const { events, insight: { placement } } = detail;
  const { provisioned, isolated } = workerEvents(events);
  return [
    { label: 'Preflight', tab: 'preflight', applies: shape.session, ...preflightStage(detail) },
    { label: 'Admission', tab: 'preflight', applies: shape.session, ...admissionStage(detail, shape) },
    { label: 'Provisioned', tab: 'deployment', applies: shape.worker, ...provisionedStage(provisioned, placement) },
    { label: 'Isolated', tab: 'deployment', applies: shape.worker, ...isolatedStage(isolated, placement) },
    { label: 'Agent', tab: 'timeline', applies: shape.agent, ...agentStage(events) },
    { label: 'Cleanup', tab: 'deployment', applies: shape.worker, ...cleanupStage(events) },
  ];
}

const unrecordedStage = { state: 'none', meta: '\u2014' };

function preflightStage({ events, insight: { preflight } }) {
  const event = events.find(candidate => candidate.type === 'preflight.completed');
  if (!preflight) return { event, state: 'none', meta: 'Not recorded' };
  const { checks } = preflight;
  const blocked = checks.some(check => check.status === 'finding' && check.severity === 'high');
  return { event, state: blocked ? 'blocked' : 'done', meta: `${checks.length} ${checks.length === 1 ? 'check' : 'checks'}` };
}

function admissionStage({ run, events, insight }, shape) {
  const denied = events.find(event => event.type === 'admission.denied');
  const event = denied ?? (shape.session ? admissionProof(events) : undefined);
  if (insight.admission === 'refused') return { event, state: 'blocked', meta: 'Denied' };
  if (insight.admission === 'admitted') return { event, state: 'done', meta: 'Admitted' };
  return { event, state: run.status === 'started' ? 'active' : 'none', meta: 'Not shown' };
}

/** Admission records the admitted session; without that, the gateway opens only after admission, so the first agent, tool or model event proves it. */
function admissionProof(events) {
  return events.find(event => event.type === 'tools.admitted' && Array.isArray(event.data.requiredChecks))
    ?? events.find(event => event.type === 'agent.started' || event.type === 'tool.started' || event.type.startsWith('model.request.'));
}

function provisionedStage(workers, placement) {
  if (!workers.length) return unrecordedStage;
  const count = workers.length > 1 ? `${workers.length} workers` : null;
  return { event: workers[0], state: 'done', meta: [placement?.hosting ?? 'Done', count].filter(Boolean).join(' · ') };
}

function isolatedStage(workers, placement) {
  return workers.length ? { event: workers[0], state: 'done', meta: placement?.isolation ?? 'Done' } : unrecordedStage;
}

/** Several agents may run in turn, as a planner hands off to a coder: the stage ends with the last, and fails if any failed. */
function agentStage(events) {
  const failed = events.find(event => event.type === 'agent.failed');
  if (failed) return { event: failed, state: 'fail', meta: 'Failed' };
  const completed = events.findLast(event => event.type === 'agent.completed');
  if (completed) return { event: completed, state: 'done', meta: 'Completed' };
  const started = events.find(event => event.type === 'agent.started');
  return started ? { event: started, state: 'active', meta: 'Working' } : unrecordedStage;
}

function cleanupStage(events) {
  const event = finalCleanup(events);
  if (!event) return unrecordedStage;
  return cleanupFailed(event) ? { event, state: 'fail', meta: 'Failed' } : { event, state: 'done', meta: 'Released' };
}

const categoryColor = { permission: 'var(--cat-7)', tool: 'var(--cat-1)', model: 'var(--cat-3)', agent: 'var(--cat-4)', lifecycle: 'var(--neutral)', other: 'var(--neutral)' };
const categoryLabel = { permission: 'Permission', tool: 'Tool call', model: 'Model', agent: 'Agent', lifecycle: 'Lifecycle', other: 'Application' };

/** Waterfall: one row per operation or notable event; refusals carry their own marker shape. */
function timelinePanel(detail, query) {
  const filter = query.get('show') ?? 'all';
  const selected = query.get('row');
  const rows = timelineRows(detail);
  const total = Math.max(1, detail.run.durationMs ?? Math.max(...detail.events.map(event => event.offsetMs), 1));
  const visible = rows.filter(row => filter !== 'tools' || row.category === 'tool' || row.category === 'permission');
  const matchesRefused = row => row.verdict === 'refused' || row.outcome === 'error';
  const refusedCount = rows.filter(matchesRefused).length;
  if (!rows.length) return card(emptyState({ iconName: 'activity', title: 'No events recorded', body: 'This run journal has a summary but no events.' }));
  const scale = value => `${Math.min(100, (value / total) * 100)}%`;
  const tickValues = [0, 0.25, 0.5, 0.75, 1].map(fraction => fraction * total);
  const inspector = h('div.inspector');
  // Scoped to this list: the first selection runs before the page is in the document, while the previous page still is.
  const select = row => {
    list.querySelectorAll('.wf-row').forEach(node => node.setAttribute('aria-selected', String(node.dataset.key === row.key)));
    fill(inspector, rowInspector(row, detail));
  };
  const list = h('div.waterfall',
    h('div.wf-axis', h('span', { style: { padding: '6px 16px' } }, 'Operation'), h('div.ticks', tickValues.map(value => h('span', { style: { left: scale(value) } }, fmt.duration(value)))), h('span')),
    visible.slice(0, 400).map(row => {
      const node = h(`div.wf-row${filter === 'refused' && !matchesRefused(row) ? '.dim' : ''}`, { role: 'button', tabindex: '0', dataset: { key: row.key }, 'aria-selected': 'false',
        'aria-label': `${row.label}, ${categoryLabel[row.category]}, at ${fmt.duration(row.startMs)}${row.verdict ? `, ${row.verdict}` : ''}`,
        on: { click: () => select(row), keydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(row); } } } },
      h('div.wf-label', h('span.lane', row.source), h('span.dot', { style: { background: categoryColor[row.category] } }), h('span.truncate', { title: row.label }, row.label)),
      h('div.wf-track', tickValues.map(value => h('span.wf-grid', { style: { left: scale(value) } })),
        row.endMs !== undefined ? h('span.wf-bar', { style: { left: scale(row.startMs), width: `max(3px, calc(${scale(row.endMs - row.startMs)}))`, background: row.outcome === 'error' ? 'var(--critical)' : categoryColor[row.category], opacity: row.outcome === 'open' ? 0.45 : 1 } }) : null,
        row.verdict ? h('span.wf-mark', { style: { left: scale(row.endMs ?? row.startMs), background: verdictStatus[row.verdict].color, color: verdictStatus[row.verdict].on } }, icon(verdictStatus[row.verdict].icon))
          : row.endMs === undefined ? h('span.wf-mark', { style: { left: scale(row.startMs), background: categoryColor[row.category], width: '10px', height: '10px', top: '11px', marginLeft: '-5px', borderRadius: '2px', transform: 'rotate(45deg)' } }) : null),
      h('div.wf-dur', row.endMs !== undefined ? fmt.duration(row.endMs - row.startMs) : `+${fmt.duration(row.startMs)}`));
      return node;
    }),
    visible.length > 400 ? h('div.faint', { style: { padding: '10px 16px', fontSize: '12.5px' } }, `Showing 400 of ${visible.length} rows. The Events tab lists more.`) : null);
  const toolbar = h('div.toolbar',
    segmented([{ id: 'all', label: 'Everything', count: rows.length }, { id: 'tools', label: 'Tools and permissions', count: rows.filter(row => row.category === 'tool' || row.category === 'permission').length },
      { id: 'refused', label: 'Refused or failed', count: refusedCount }], filter, value => setQuery('show', value === 'all' ? undefined : value), 'Show'),
    h('span', { style: { flex: 1 } }),
    h('div.legend', Object.entries(categoryLabel).filter(([key]) => rows.some(row => row.category === key)).map(([key, label]) => h('span', h('span.swatch', { style: { background: categoryColor[key] } }), label))));
  const initial = rows.find(row => row.key === selected) ?? rows.find(matchesRefused) ?? rows.find(row => row.verdict) ?? rows[0];
  queueMicrotask(() => select(initial));
  return h('div.grid.cols-main', card(toolbar, list), inspector);
}

function timelineRows({ events, spans, insight }) {
  const spanned = new Set(spans.flatMap(span => [span.startIndex, span.endIndex].filter(index => index !== undefined)));
  const callsById = new Map(insight.toolCalls.filter(call => call.callId).map(call => [call.callId, call]));
  const spanRows = spans.map(span => {
    const start = events[span.startIndex];
    const call = typeof start.data.callId === 'string' ? callsById.get(start.data.callId) : undefined;
    return { key: `span-${span.startIndex}`, label: call ? `${call.tool} ${Object.values(call.target).slice(-1)[0] ?? ''}`.trim() : span.label, source: span.source, category: span.category,
      startMs: span.startMs, endMs: span.endMs, outcome: span.outcome, verdict: call?.verdict, call, events: [start, events[span.endIndex]].filter(Boolean) };
  });
  const pointRows = events.filter(event => !spanned.has(event.index)).map(event => ({ key: `event-${event.index}`, label: pointLabel(event), source: event.source, category: event.category,
    startMs: event.offsetMs, endMs: undefined, outcome: event.type.endsWith('.failed') || event.type.endsWith('.denied') || event.type.endsWith('.refused') ? 'error' : 'ok', events: [event] }));
  return [...spanRows, ...pointRows].sort((a, b) => a.startMs - b.startMs);
}

/**
 * The session a call was decided under. With one subject it is that subject's; with several, the call must name its subject
 * (a `subject` or `agent` target field); otherwise the decision is not re-derived.
 */
function sessionOf(call, sessions) {
  if (sessions.length === 1) return sessions[0].session;
  const named = call.target.subject ?? call.target.agent;
  return sessions.find(({ session }) => session.subject === named)?.session;
}

/** A point names what it is about when its data says, such as which worker was provisioned. */
function pointLabel(event) {
  const subject = ['tool', 'name', 'agent', 'worker', 'repository'].map(key => event.data[key]).find(value => typeof value === 'string');
  return subject ? `${event.type} · ${subject}` : event.type;
}

function rowInspector(row, detail) {
  const session = row.call ? sessionOf(row.call, detail.insight.sessions) : undefined;
  const explanation = row.call && session ? explainCall(session.grants, row.call.tool, row.call.target) : undefined;
  return card(cardHead(row.call ? 'Tool call' : categoryLabel[row.category], row.source),
    h('div.card-body', { style: { display: 'grid', gap: '14px' } },
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        row.verdict ? pill(row.verdict, verdictStatus) : row.outcome === 'error' ? h('span.pill.critical', icon('x'), 'Error') : row.outcome === 'open' ? h('span.pill.info', icon('activity'), 'Open') : null,
        h('strong', { style: { overflowWrap: 'anywhere' } }, row.label)),
      facts([['Started', `+${fmt.duration(row.startMs)}`], row.endMs !== undefined ? ['Duration', fmt.duration(row.endMs - row.startMs)] : null,
        row.call?.status ? ['Gateway status', row.call.status] : null,
        ...Object.entries(row.call?.target ?? {}).map(([key, value]) => [key, h('span.mono', value)])]),
      explanation ? h('div', h('div.faint', { style: { fontSize: '12px', marginBottom: '6px' } }, 'Why'),
        explanation.allowed ? callout('good', 'shieldCheck', row.call.verdict === 'failed' ? `The grant allowed this call; it failed after admission${row.call.status ? ` with status ${row.call.status}` : ''}. ` : 'A recorded grant matches every field. ', grantText(explanation.winner.grant))
          : row.call.verdict === 'refused' ? callout('critical', 'shieldX', explanation.noGrant ? `The subject holds no grant for ${row.call.tool}.` : 'No single grant matches every field: ',
            explanation.clauses.flatMap(clause => clause.checks.filter(check => !check.ok)).slice(0, 3).map(check => h('div.mono', `${check.field}=${check.supplied ?? '(missing)'} not in [${check.values.join(', ')}]`)))
            : callout('', 'help', 'The recorded target fields do not cover every grant field, so the decision cannot be re-derived here. The gateway decision above is authoritative.')) : null,
      h('div', h('div.faint', { style: { fontSize: '12px', marginBottom: '6px' } }, row.events.length > 1 ? 'Journal events' : 'Journal event'),
        codeBlock(row.events.map(event => JSON.stringify({ type: event.type, source: event.source, timestamp: event.timestamp, data: event.data }, null, 2)).join('\n\n')))));
}

function grantText(grant) {
  return h('span.mono', Object.entries({ ...grant.resources, ...grant.arguments }).map(([key, values]) => `${key} ∈ [${values.join(', ')}]`).join(' and '));
}

function permissionsPanel(detail, entry) {
  const { sessions } = detail.insight;
  const calls = detail.insight.toolCalls;
  const access = ({ session, admission }) => {
    const tools = session.tools.map((tool, index) => ({ ...tool, credential: session.credentials[index] }));
    const title = sessions.length > 1 ? `${admission === 'refused' ? 'Requested' : 'Admitted'} access · ${session.subject}` : admission === 'refused' ? 'Requested access' : 'Admitted access';
    return card(cardHead(title), h('div.card-body.flush',
      capabilityList({ tools, grants: session.grants, usageByTool: Object.fromEntries(tools.map(tool => [tool.name, entry?.decisionsByTool?.[tool.name] ?? { allowed: 0, refused: 0, failed: 0 }])) })));
  };
  return h('div.stack',
    card(cardHead('Tool decisions', `${calls.length} calls`), calls.length ? table([
      { label: 'At', cell: call => h('span.num.muted', `+${fmt.duration(call.offsetMs)}`) },
      { label: 'Tool', cell: call => h('span.mono', call.tool) },
      { label: 'Target', cell: call => h('div.chips', Object.entries(call.target).map(([key, value]) => chip(value, { key }))) },
      { label: 'Decision', cell: call => pill(call.verdict, verdictStatus) },
      { label: 'Status', align: 'right', cell: call => h('span.num', call.status ?? '\u2014') },
      { label: 'Duration', align: 'right', cell: call => h('span.num', fmt.duration(call.durationMs)) },
    ], calls, { label: 'Tool decisions' }) : h('div.card-body', h('span.faint', 'No tool calls recorded in this run.'))),
    sessions.map(access));
}

/**
 * The run's preflight on its own tab, with nothing else on screen: the admission decision, then the report.
 * ?check=<id> opens one check and scrolls to it, except in a live redraw, which keeps the reader where they are.
 */
function preflightPanel({ insight }, query, live) {
  const focusCheck = live ? undefined : query.get('check') ?? undefined;
  // A run with several agents admits each one on its own report.
  if (insight.sessions.length > 1) return h('div.stack', insight.sessions.map(({ session, admission, preflight, checks }) =>
    card(cardHead(`Preflight and admission · ${session.subject}`, decisionText(admission, checks)),
      h('div.card-body.flush', preflightView(preflight, { admission, admissionChecks: checks, focusCheck })))));
  const { admission, admissionChecks } = insight;
  return card(cardHead('Preflight and admission', decisionText(admission, admissionChecks)),
    h('div.card-body.flush', preflightView(insight.preflight, { admission, admissionChecks, focusCheck })));
}

function decisionText(admission, checks) {
  const required = checks?.required;
  return admission === 'refused' ? `Refused${checks?.failed?.length ? ` by ${checks.failed.join(', ')}` : ''}`
    : admission === 'admitted' ? `Admitted${required ? ` · required: ${required.length ? required.join(', ') : 'none'}` : ''}`
      : 'Admission not recorded';
}

function deploymentPanel(detail, entry) {
  const { run, insight } = detail;
  const hasSteps = insight.deployment.length > 0;
  return h('div.grid.cols-2',
    hasSteps ? card(cardHead('Deployment', 'From configuration to teardown'), h('div.card-body', deploymentSteps(detail, entry?.revision))) : null,
    h('div.stack', usageCard(detail), placementCard(insight.placement)),
    run.worker ? workerCard(run) : null,
    hasSteps ? null : timingCard(detail),
    recordCard(detail));
}

function usageCard(detail) {
  const limits = usageLimits(detail);
  if (!limits) return null;
  const { inputTokens, outputTokens } = detail.insight.usage;
  return card(cardHead('Usage and limits', 'Enforced at the gateway'), h('div.card-body', { style: { display: 'grid', gap: '14px' } }, limitMeters(limits),
    facts([['Tokens', `${fmt.int(inputTokens)} in · ${fmt.int(outputTokens)} out`]])));
}

function placementCard(placement) {
  const body = placement ? facts([['Hosting', providerTag(placement.hosting)], ['Isolation', placement.isolation],
    placement.location ? ['Location', placement.location] : null, placement.host ? ['Host', h('span.mono', placement.host)] : null])
    : callout('', 'help', 'The worker was not started by an SDK execution target, which records where it runs.');
  return card(cardHead('Where it ran'), h('div.card-body', body));
}

function workerCard({ worker, harness }) {
  return card(cardHead('Worker'), h('div.card-body', facts([['Image', h('span.mono', { title: worker.image }, worker.image)], ['CPU', worker.cpu],
    ['Memory', fmt.memory(worker.memoryMiB)], ['Timeout', fmt.duration(worker.timeoutSeconds * 1000)],
    ...(harness ? [['Harness', `${harness.name ?? '\u2014'} ${harness.version}`], ['Model', harness.model]] : [])])));
}

/** When each stage happened, for a run whose journal has no deployment steps. */
function timingCard({ run, events }) {
  const offset = event => event ? `+${fmt.duration(event.offsetMs)}` : 'Not recorded';
  const first = type => events.find(event => event.type === type);
  const cleanup = finalCleanup(events);
  return card(cardHead('Lifecycle timing'), h('div.card-body', facts([
    ['Preflight', offset(first('preflight.completed'))],
    ['Provisioned', offset(first('worker.provisioned'))],
    ['Isolated', offset(first('worker.isolated'))],
    ['Agent started', offset(first('agent.started'))],
    ['Cleanup', cleanupFailed(cleanup) ? 'Failed' : offset(cleanup)],
    ['Finished', run.finishedAt ? fmt.time(run.finishedAt) : 'Still running']])));
}

function recordCard({ run, source, integrity }) {
  const incomplete = integrity.droppedEvents || integrity.unreadableEvents;
  return card(cardHead('Record'), h('div.card-body',
    facts([['Run ID', h('span.mono', run.runId)], ['Configuration digest', h('span.mono', { title: run.configurationDigest }, fmt.digest(run.configurationDigest))],
      ['Journal', h('span.mono', source)], ['Dropped events', integrity.droppedEvents], ['Unreadable lines', integrity.unreadableEvents]]),
    incomplete ? h('div', { style: { marginTop: '12px' } }, callout('warning', 'alert', 'Some events were dropped or could not be read; the timeline is incomplete.')) : null));
}

const MAX_EVENTS = 1_000;

function eventsPanel({ events }, query) {
  const source = query.get('source') ?? 'all';
  const sources = [...new Set(events.map(event => event.source))];
  const shown = events.filter(event => source === 'all' || event.source === source);
  return card(h('div.toolbar', segmented([{ id: 'all', label: 'All sources', count: events.length }, ...sources.map(name => ({ id: name, label: name, count: events.filter(event => event.source === name).length }))],
    source, value => setQuery('source', value === 'all' ? undefined : value), 'Source')),
  table([
    { label: 'At', cell: event => h('span.num.muted', `+${fmt.duration(event.offsetMs)}`) },
    { label: 'Source', cell: event => h('span.mono', event.source) },
    { label: 'Type', cell: event => h('span.cell-flex', h('span.dot', { style: { background: categoryColor[event.category] } }), h('span.mono', event.type)) },
    { label: 'Data', cell: event => h('span.mono.faint.truncate', { style: { display: 'block', maxWidth: '520px' }, title: JSON.stringify(event.data) }, summarize(event.data)) },
  ], shown.slice(0, MAX_EVENTS), { label: 'Journal events' }),
  shown.length > MAX_EVENTS ? h('div.faint', { style: { padding: '10px 16px', fontSize: '12.5px' } },
    `Showing the first ${fmt.int(MAX_EVENTS)} of ${fmt.int(shown.length)} events. The run's events.jsonl file holds them all.`) : null);
}

function summarize(data) {
  const text = JSON.stringify(data);
  return text === '{}' ? '\u2014' : text.length > 160 ? `${text.slice(0, 159)}\u2026` : text;
}
