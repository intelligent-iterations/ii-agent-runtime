import { dailyRunsChart, statusLegend } from '../charts.js';
import { setQuery } from '../app.js';
import { callTester, capabilityList } from '../permissions.js';
import { button, callout, card, cardHead, chip, codeBlock, copyButton, emptyState, facts, fmt, h, icon, metaItem, openDialog, pageHead, preflightPill, providerTag, statTile, tabs, fill } from '../ui.js';
import { presentStatuses, reportedRuns, runtimeTable, successRate } from './overview.js';
import { recorded, runTable } from './runs.js';
import { grantDefinitions, grantedTool } from './tools.js';

export function runtimesPage({ workspace }) {
  return [pageHead({ title: 'Runtimes' }),
  card(workspace.runtimes.length ? runtimeTable(workspace.runtimes) : emptyState({ iconName: 'runtimes', title: 'No runtimes found yet',
    body: 'Runtimes appear when an SDK run journal or a runtime configuration file is found.', action: button('Data sources', { href: '#/sources' }) }))];
}

export function runtimePage({ workspace, query }, id) {
  const runtime = workspace.runtimes.find(candidate => candidate.id === id);
  if (!runtime) return card(emptyState({ iconName: 'runtimes', title: 'Runtime not found', body: `No journal or definition for \u201c${id}\u201d.`, action: button('All runtimes', { href: '#/runtimes' }) }));
  const runs = workspace.runs.filter(run => run.runtime === id);
  const tab = query.get('tab') ?? 'overview';
  const definition = runtime.definition?.configuration;
  // The preflight badge belongs to runtimes that check tools; one that never records a tool session has nothing to show there.
  const head = pageHead({ title: runtime.id, badge: runtime.preflight || runtime.tools.length || recorded(runs).preflight ? preflightPill(runtime.preflight) : undefined,
    lede: definition?.instructions ? truncate(definition.instructions, 180) : undefined,
    meta: [
      runtime.harness ? metaItem('harness', `${[runtime.harness.name, runtime.harness.version].filter(Boolean).join(' ')}`, h('span.faint', '·'), runtime.harness.model) : null,
      runtime.placement ? metaItem('cloud', [runtime.placement.hosting, runtime.placement.isolation, runtime.placement.location].filter(Boolean).join(' · ')) : null,
      runtime.stats.lastRunAt ? metaItem('clock', `Last run ${fmt.ago(runtime.stats.lastRunAt)}`) : null,
    ].filter(Boolean) });
  const panels = {
    overview: () => overviewPanel(runtime, runs),
    runs: () => card(runTable(runs, { showRuntime: false })),
    permissions: () => permissionsPanel(runtime, workspace),
    definition: () => definitionPanel(runtime),
  };
  return [head, tabs([
    { id: 'overview', label: 'Overview' },
    { id: 'runs', label: 'Run history', count: runs.length },
    { id: 'permissions', label: 'Permissions', count: runtime.tools.length },
    { id: 'definition', label: 'Definition' },
  ], tab, value => setQuery('tab', value === 'overview' ? undefined : value)), (panels[tab] ?? panels.overview)()];
}

function overviewPanel(runtime, runs) {
  const usage = runs.reduce((sum, run) => ({ input: sum.input + run.usage.inputTokens, output: sum.output + run.usage.outputTokens, cost: sum.cost + (run.usage.reservedMicrousd ?? 0) }), { input: 0, output: 0, cost: 0 });
  return [
    h('div.grid.cols-4',
      statTile({ label: 'Runs', iconName: 'runs', value: fmt.int(runtime.stats.total), foot: `${runtime.stats.byStatus.started} running now` }),
      statTile({ label: 'Success rate', iconName: 'check', value: successRate(runtime), foot: `${runtime.stats.byStatus.failed} failed · ${runtime.stats.byStatus.denied} denied of ${reportedRuns(runtime)}` }),
      statTile({ label: 'Median duration', iconName: 'clock', value: fmt.duration(runtime.stats.medianDurationMs), foot: 'Across finished runs' }),
      statTile({ label: 'Model tokens', iconName: 'coins', value: fmt.compact(usage.input + usage.output), foot: `${fmt.compact(usage.input)} in · ${fmt.compact(usage.output)} out · ${fmt.usd(usage.cost)} reserved` })),
    h('div.grid.cols-main', { style: { marginTop: '16px' } },
      card(cardHead('Runs per day', 'Last 14 days'), h('div.card-body', dailyRunsChart(runtime.stats.daily), h('div', { style: { marginTop: '10px' } }, statusLegend(presentStatuses(runs))))),
      card(cardHead('Revisions', 'By configuration digest'), h('div.card-body', runtime.revisions.length ? revisionList(runtime.revisions) : h('span.faint', 'No runs recorded yet.')))),
    h('div.section-title', h('h2', 'Latest runs'), h('a.sub', { href: `#/runtimes/${encodeURIComponent(runtime.id)}?tab=runs` }, 'All runs')),
    card(runTable(runs.slice(0, 6), { showRuntime: false, among: runs })),
  ];
}

function revisionList(revisions) {
  return h('ol', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '0' } }, revisions.map((revision, index) => h('li', { style: { display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr) auto', gap: '10px', paddingBottom: '14px', position: 'relative' } },
    h('span', { style: { position: 'relative', display: 'grid', justifyItems: 'center' } },
      h('span.dot', { style: { width: '10px', height: '10px', marginTop: '4px', background: index === 0 ? 'var(--ink)' : 'var(--border-strong)' } }),
      index < revisions.length - 1 ? h('span', { style: { position: 'absolute', top: '16px', bottom: '-14px', width: '2px', background: 'var(--border)' } }) : null),
    h('span', h('div', { style: { fontWeight: 500 } }, `Revision ${revision.number}`, index === 0 ? h('span.faint', ' · current') : null),
      h('div.faint.mono', { title: revision.digest }, fmt.digest(revision.digest)),
      h('div.faint', { style: { fontSize: '12.5px' } }, `${fmt.date(revision.firstRunAt)} \u2013 ${fmt.date(revision.lastRunAt)}`)),
    h('span.num.muted', { style: { fontSize: '12.5px' } }, `${revision.runs} runs`))));
}

function permissionsPanel(runtime, workspace) {
  const tools = workspace.tools.filter(tool => runtime.tools.includes(tool.id));
  const grants = grantDefinitions(workspace.grants.filter(grant => grant.runtimes.includes(runtime.id) && tools.some(tool => grantedTool(grant, tool))));
  const currentGrants = latestGrants(runtime, workspace, grants);
  const usageByTool = decisionsByTool(workspace.runs.filter(run => run.runtime === runtime.id));
  const test = tool => openDialog({ title: 'Test a call', body: callTester({ tools, grants: currentGrants, initialTool: tool.name }), actions: close => [button('Done', { primary: true, onClick: close })] });
  return h('div.stack',
    card(cardHead(runtime.subjects.length > 1 ? 'What these agents can do' : 'What this agent can do',
      runtime.subjects.length > 1 ? `Latest sessions of ${runtime.subjects.join(' and ')}` : 'Latest admitted session',
      tools.length ? button('Test a call', { small: true, iconName: 'play', onClick: () => test(tools[0]) }) : null),
      h('div.card-body.flush', capabilityList({ tools, grants: currentGrants, usageByTool, onTest: test }))),
    latestPreflight(runtime),
    grants.length > currentGrants.length ? card(cardHead('Earlier grants'), h('div.card-body',
      h('div.chips', grants.filter(grant => !currentGrants.includes(grant)).map(grant => chip(`${grant.tool}: ${Object.entries(grant.resources).map(([key, values]) => `${key}=${values.join('|')}`).join(' ')}`))))) : null);
}

/** The grants of the most recent run that recorded a session; older grants stay visible separately. */
function latestGrants(runtime, workspace, grants) {
  const latestRun = workspace.runs.find(run => run.runtime === runtime.id && run.subject);
  if (!latestRun) return grants;
  const recent = grants.filter(grant => grant.lastSeenAt === latestRun.startedAt);
  return recent.length ? recent : grants;
}

/** The newest preflight in one row; the report itself opens on its run's Preflight tab, alone on the screen. */
function latestPreflight(runtime) {
  const latest = runtime.latestPreflight;
  return card(cardHead('Latest preflight', latest ? `Run ${fmt.shortId(latest.runId)} · revision ${latest.revision}` : 'Not recorded',
    latest ? button('Open preflight', { small: true, iconName: 'shield', href: `#/runs/${encodeURIComponent(latest.runId)}?tab=preflight` }) : null),
  h('div.card-body', h('div.cell-flex', preflightPill(runtime.preflight), latest ? h('span.faint', fmt.ago(new Date(latest.report.evaluatedAt).toISOString())) : null)));
}

function definitionPanel(runtime) {
  const definition = runtime.definition;
  if (!definition) return card(emptyState({ iconName: 'file', title: 'No definition file found',
    body: 'This runtime is known only from its run journals. Pass --config <file or directory> to show its runtime configuration.' }));
  const configuration = definition.configuration;
  const environment = configuration.environment;
  const limits = configuration.limits;
  return h('div.grid.cols-main',
    h('div.stack',
      card(cardHead('Instructions'), h('div.card-body', h('p', { style: { margin: 0, whiteSpace: 'pre-wrap' } }, configuration.instructions))),
      card(cardHead('Limits', limits.enabled ? 'Enforced at admission' : 'Not enforced'), h('div.card-body', facts([
        ['Run timeout', `${limits.timeoutMinutes} min`], ['Concurrent runs', limits.maxConcurrent], ['Runs per subject', limits.maxRunsPerSubject], ['Runs per month', limits.maxRunsPerMonth],
        ['Model requests per run', limits.maxModelRequests], ['Tokens per request', `${fmt.compact(limits.maxInputTokensPerRequest)} in · ${fmt.compact(limits.maxOutputTokensPerRequest)} out`],
        ['Model cost per run', fmt.usd(limits.maxModelCostMicrousdPerRun)], ['Cost per month', fmt.usd(limits.maxCostMicrousdPerMonth)],
        ['Compute rate', `${fmt.usd(limits.computeMicrousdPerMinute)} / min`]]))),
      card(cardHead('Credential bindings', `${configuration.credentialBindings?.length ?? 0} references`), h('div.card-body', configuration.credentialBindings?.length
        ? h('div.chips', configuration.credentialBindings.map(binding => chip(`${binding.provider} / ${binding.resource} / ${binding.key} → ${binding.assignment}`, { ref: true, iconName: 'key' })))
        : h('span.faint', 'None. Tools may still bind credentials through their own definitions.'))),
      card(cardHead('Configuration', definition.path), h('div.card-body', h('div.actions', { style: { marginBottom: '10px' } }, copyButton(() => JSON.stringify(configuration, null, 2), 'Copy JSON')), codeBlock(JSON.stringify(configuration, null, 2))))),
    h('div.stack',
      card(cardHead('Summary'), h('div.card-body', facts([
        ['File', h('span.mono', definition.path)], ['Revision', definition.revision], ['Setup digest', h('span.mono', { title: definition.setupDigest }, fmt.digest(definition.setupDigest))],
        ['Harness', `${configuration.harness.name} ${configuration.harness.version}`], ['Model', configuration.harness.model],
        ['Hosting', providerTag(environment.hosting.provider)], ['Isolation', environment.provider], ['Image', h('span.mono', { title: environment.image }, fmt.image(environment.image))],
        ['Resources', `${environment.cpu} CPU · ${fmt.memory(environment.memoryMiB)}${environment.diskGiB ? ` · ${environment.diskGiB} GiB disk` : ''}`],
        ['Setup commands', environment.setup?.commands?.length ?? 0], ['Invokers', configuration.invokers?.length ?? 0],
        ['Run history', configuration.history === false ? 'Off' : 'On']]))),
      configuration.invokers?.length ? card(cardHead('Declared invokers', 'Advisory, not enforced'), h('div.card-body', h('div.chips', configuration.invokers.map(invoker => chip(`${invoker.id}: ${invoker.event}`, { iconName: 'link' }))))) : null));
}

export function decisionsByTool(runs) {
  const totals = {};
  for (const run of runs) for (const [tool, counts] of Object.entries(run.decisionsByTool ?? {})) {
    totals[tool] ??= { allowed: 0, refused: 0, failed: 0 };
    for (const key of Object.keys(totals[tool])) totals[tool][key] += counts[key];
  }
  return totals;
}

function truncate(text, length) { return text.length > length ? `${text.slice(0, length - 1)}\u2026` : text; }

export { icon };
