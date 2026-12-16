import { createHash } from 'node:crypto';
import type { RuntimeConfiguration } from '../configuration/runtime-configuration.js';
import type { CredentialBinding } from '../permissions/credential-bindings.js';
import type { PreflightReport } from '../permissions/tool-preflight.js';
import type { ToolConstraints } from '../permissions/tool-session.js';
import type { ExecutionPlacement } from '../telemetry/run-context.js';
import type { RunJournalSummary } from '../telemetry/run-journal.js';
import type { RunInsight, ToolVerdict } from './run-events.js';
import type { ConfigurationFile, JournalRun, WorkspaceInventory, WorkspaceSource } from './workspace-sources.js';

/** The console's read model. Every entry is derived from SDK journals and runtime configuration files. */
export interface WorkspaceSnapshot {
  generatedAt: string;
  sources: WorkspaceSource[];
  runtimes: RuntimeEntry[];
  runs: RunEntry[];
  tools: ToolEntry[];
  grants: GrantEntry[];
  harnesses: HarnessEntry[];
  credentials: CredentialEntry[];
  environments: EnvironmentEntry[];
}

type RunStatus = RunJournalSummary['status'];
type StatusCounts = Record<RunStatus, number>;
type DecisionCounts = Record<Exclude<ToolVerdict, 'pending'>, number>;

export interface PreflightSummary {
  findings: number;
  unknown: number;
  /** Unknown checks that are preflightTools' placeholder for a provider with no inspector: nothing was checked for it. */
  uninspected: number;
  clear: number;
  notApplicable: number;
  highest: 'info' | 'warning' | 'high' | 'none';
  coverage: PreflightReport['coverage'];
  evaluatedAt: number;
}

export interface RunEntry {
  id: string;
  runtime: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  /** The agent harness. Absent for a run without an agent, such as a preflight check. */
  harness?: NonNullable<RunJournalSummary['harness']>;
  /** The worker's image and limits. Absent for a run that started no worker. */
  worker?: NonNullable<RunJournalSummary['worker']>;
  /** The environment that ran the worker; absent when there was no worker. */
  environment?: string;
  revision: number;
  configurationDigest: string;
  placement?: ExecutionPlacement;
  subject?: string;
  decisions: DecisionCounts;
  decisionsByTool: Record<string, DecisionCounts>;
  preflight?: PreflightSummary;
  usage: RunInsight['usage'];
  integrity: { droppedEvents: number };
}

export interface RuntimeEntry {
  id: string;
  definition?: { path: string; revision: string; setupDigest: string; configuration: RuntimeConfiguration };
  harness?: RunEntry['harness'];
  environment?: string;
  placement?: ExecutionPlacement;
  subjects: string[];
  tools: string[];
  grants: number;
  revisions: { number: number; digest: string; firstRunAt: string; lastRunAt: string; runs: number }[];
  stats: { total: number; byStatus: StatusCounts; lastRunAt?: string; medianDurationMs?: number; daily: DailyRuns[] };
  decisions: DecisionCounts;
  preflight?: PreflightSummary;
  /** The newest recorded preflight report and the run it came from, so every check can be explained without another request. */
  latestPreflight?: { runId: string; runStatus: RunEntry['status']; revision: number; admission: RunInsight['admission'];
    admissionChecks?: RunInsight['admissionChecks']; report: PreflightReport };
}

export interface DailyRuns { date: string; byStatus: StatusCounts }

export interface ToolEntry {
  /** `provider:name`. Two providers may each define a tool of the same name, such as a workspace and a GitHub `write-file`. */
  id: string;
  name: string;
  provider: string;
  operation: string;
  description: string;
  resourceFields: string[];
  inputSchema: Record<string, unknown>;
  credential?: CredentialBinding;
  runtimes: string[];
  subjects: string[];
  decisions: DecisionCounts;
  lastSeenAt: string;
}

export interface GrantEntry {
  subject: string;
  tool: string;
  /** The provider of the granted tool in the session that recorded the grant; with `tool` it names one tool entry. */
  provider?: string;
  resources: ToolConstraints;
  arguments: ToolConstraints;
  runtimes: string[];
  lastSeenAt: string;
}

export interface HarnessEntry { name?: string; version: string; model: string; runtimes: string[]; runs: number; lastRunAt: string }

export interface CredentialEntry extends CredentialBinding {
  origins: ('tool binding' | 'runtime configuration')[];
  /** Tool ids, as in `ToolEntry.id`. */
  tools: string[];
  runtimes: string[];
}

export interface EnvironmentEntry {
  id: string;
  image: string;
  cpu: number;
  memoryMiB: number;
  timeoutSeconds?: number;
  diskGiB?: number;
  isolation?: string;
  hosting?: string;
  location?: string;
  setupCommands?: number;
  runtimes: string[];
  runs: number;
  lastRunAt?: string;
}

const statuses: RunStatus[] = ['succeeded', 'ended', 'failed', 'denied', 'cancelled', 'started'];
const DAYS = 14;

export function buildSnapshot(inventory: WorkspaceInventory, insightFor: (run: JournalRun) => RunInsight,
  now = new Date()): WorkspaceSnapshot {
  const ordered = [...inventory.runs].sort((left, right) => right.summary.startedAt.localeCompare(left.summary.startedAt));
  const revisions = revisionNumbers(ordered);
  const insights = new Map(ordered.map(run => [run.summary.runId, insightFor(run)]));
  const runs = ordered.map(run => runEntry(run, insights.get(run.summary.runId)!, revisions));
  return {
    generatedAt: now.toISOString(), sources: inventory.sources,
    runtimes: runtimeEntries(runs, inventory.configurations, insights, now),
    runs,
    tools: toolEntries(runs, insights),
    grants: grantEntries(runs, insights),
    harnesses: harnessEntries(runs, inventory.configurations),
    credentials: credentialEntries(runs, insights, inventory.configurations),
    environments: environmentEntries(runs, inventory.configurations),
  };
}

/** Revisions are numbered per runtime in the order their configuration digest first appeared. */
function revisionNumbers(runs: readonly JournalRun[]): Map<string, number> {
  const numbers = new Map<string, number>();
  const perRuntime = new Map<string, number>();
  for (const { summary } of [...runs].reverse()) {
    const key = `${summary.runtime}\u0000${summary.configurationDigest}`;
    if (numbers.has(key)) continue;
    const next = (perRuntime.get(summary.runtime) ?? 0) + 1;
    perRuntime.set(summary.runtime, next);
    numbers.set(key, next);
  }
  return numbers;
}

function runEntry({ summary }: JournalRun, insight: RunInsight, revisions: Map<string, number>): RunEntry {
  return {
    id: summary.runId, runtime: summary.runtime, status: summary.status, startedAt: summary.startedAt,
    ...(summary.finishedAt ? { finishedAt: summary.finishedAt } : {}),
    ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
    ...(summary.harness ? { harness: summary.harness } : {}),
    ...(summary.worker ? { worker: summary.worker, environment: environmentId(summary.worker, insight.placement) } : {}),
    revision: revisions.get(`${summary.runtime}\u0000${summary.configurationDigest}`) ?? 1,
    configurationDigest: summary.configurationDigest,
    ...(insight.placement ? { placement: insight.placement } : {}),
    ...(insight.toolSession ? { subject: insight.toolSession.subject } : {}),
    decisions: decisionCounts(insight.toolCalls),
    decisionsByTool: Object.fromEntries([...new Set(insight.toolCalls.map(call => call.tool))]
      .map(tool => [tool, decisionCounts(insight.toolCalls.filter(call => call.tool === tool))])),
    ...(insight.preflight ? { preflight: preflightSummary(insight.preflight) } : {}),
    usage: insight.usage,
    integrity: { droppedEvents: summary.droppedEvents ?? 0 },
  };
}

export function preflightSummary(report: PreflightReport): PreflightSummary {
  const count = (status: string) => report.checks.filter(check => check.status === status).length;
  const severities = report.checks.filter(check => check.status === 'finding' || check.status === 'unknown').map(check => check.severity);
  const highest = (['high', 'warning', 'info'] as const).find(level => severities.includes(level)) ?? 'none';
  const uninspected = report.checks.filter(check => check.status === 'unknown' && check.id === `${check.provider}.coverage`
    && check.summary === 'No inspector configured for this provider').length;
  return { findings: count('finding'), unknown: count('unknown'), uninspected, clear: count('clear'), notApplicable: count('not-applicable'),
    highest, coverage: report.coverage, evaluatedAt: report.evaluatedAt };
}

function decisionCounts(calls: RunInsight['toolCalls']): DecisionCounts {
  const counts: DecisionCounts = { allowed: 0, refused: 0, failed: 0 };
  for (const call of calls) if (call.verdict !== 'pending') counts[call.verdict]++;
  return counts;
}

function runtimeEntries(runs: RunEntry[], configurations: readonly ConfigurationFile[], insights: Map<string, RunInsight>, now: Date): RuntimeEntry[] {
  const ids = new Set([...runs.map(run => run.runtime), ...configurations.map(file => file.compiled.configuration.id)]);
  return [...ids].map(id => {
    const own = runs.filter(run => run.runtime === id);
    const latest = own[0];
    // The access the runtime runs with: every subject admitted or refused in its latest run that recorded any.
    const sessions = own.map(run => insights.get(run.id)?.sessions ?? []).find(found => found.length)?.map(({ session }) => session) ?? [];
    const file = configurations.find(candidate => candidate.compiled.configuration.id === id);
    return {
      id, ...(file ? { definition: definitionOf(file) } : {}),
      ...(latest?.harness ? { harness: latest.harness } : {}),
      ...(latest?.environment ? { environment: latest.environment } : {}),
      ...(own.find(run => run.placement) ? { placement: own.find(run => run.placement)!.placement! } : {}),
      subjects: unique([...own.map(run => run.subject), ...sessions.map(session => session.subject)]),
      tools: unique(sessions.flatMap(session => session.tools.map(toolId))), grants: sessions.reduce((total, session) => total + session.grants.length, 0),
      revisions: runtimeRevisions(own), stats: runtimeStats(own, now), decisions: sumDecisions(own),
      ...(own.find(run => run.preflight) ? { preflight: own.find(run => run.preflight)!.preflight! } : {}),
      ...latestPreflight(own, insights),
    };
  }).sort((left, right) => (right.stats.lastRunAt ?? '').localeCompare(left.stats.lastRunAt ?? '') || left.id.localeCompare(right.id));
}

function latestPreflight(own: readonly RunEntry[], insights: Map<string, RunInsight>): Pick<RuntimeEntry, 'latestPreflight'> {
  const run = own.find(candidate => insights.get(candidate.id)?.preflight);
  const insight = run && insights.get(run.id);
  return run && insight?.preflight ? { latestPreflight: { runId: run.id, runStatus: run.status, revision: run.revision, admission: insight.admission,
    ...(insight.admissionChecks ? { admissionChecks: insight.admissionChecks } : {}), report: insight.preflight } } : {};
}

function definitionOf({ path, compiled }: ConfigurationFile): NonNullable<RuntimeEntry['definition']> {
  return { path, revision: compiled.configuration.revision, setupDigest: compiled.setupDigest, configuration: compiled.configuration };
}

function runtimeRevisions(runs: readonly RunEntry[]): RuntimeEntry['revisions'] {
  const byNumber = new Map<number, RuntimeEntry['revisions'][number]>();
  for (const run of [...runs].reverse()) {
    const revision = byNumber.get(run.revision) ?? { number: run.revision, digest: run.configurationDigest, firstRunAt: run.startedAt, lastRunAt: run.startedAt, runs: 0 };
    revision.lastRunAt = run.startedAt;
    revision.runs++;
    byNumber.set(run.revision, revision);
  }
  return [...byNumber.values()].sort((left, right) => right.number - left.number);
}

function runtimeStats(runs: readonly RunEntry[], now: Date): RuntimeEntry['stats'] {
  const durations = runs.flatMap(run => run.durationMs === undefined ? [] : [run.durationMs]).sort((left, right) => left - right);
  return {
    total: runs.length, byStatus: statusCounts(runs),
    ...(runs[0] ? { lastRunAt: runs[0].startedAt } : {}),
    ...(durations.length ? { medianDurationMs: durations[Math.floor(durations.length / 2)]! } : {}),
    daily: dailyRuns(runs, now),
  };
}

/** Days are calendar days where the console runs, which is the machine whose runs it reads. */
function dailyRuns(runs: readonly RunEntry[], now: Date): DailyRuns[] {
  const days = Array.from({ length: DAYS }, (_, index) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS - 1 - index), 12)));
  return days.map(date => ({ date, byStatus: statusCounts(runs.filter(run => localDay(new Date(run.startedAt)) === date)) }));
}

function localDay(time: Date): string {
  return [time.getFullYear(), time.getMonth() + 1, time.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

function statusCounts(runs: readonly Pick<RunEntry, 'status'>[]): StatusCounts {
  const counts = Object.fromEntries(statuses.map(status => [status, 0])) as StatusCounts;
  for (const run of runs) counts[run.status]++;
  return counts;
}

function sumDecisions(runs: readonly RunEntry[]): DecisionCounts {
  return runs.reduce((total, run) => ({ allowed: total.allowed + run.decisions.allowed, refused: total.refused + run.decisions.refused,
    failed: total.failed + run.decisions.failed }), { allowed: 0, refused: 0, failed: 0 });
}

function toolEntries(runs: readonly RunEntry[], insights: Map<string, RunInsight>): ToolEntry[] {
  const tools = new Map<string, ToolEntry>();
  for (const run of runs) {
    const insight = insights.get(run.id);
    // Within one run a tool name means one tool; across runs the provider tells same-named tools apart.
    const ids = new Map<string, string>();
    for (const { session } of insight?.sessions ?? []) session.tools.forEach((tool, index) => {
      ids.set(tool.name, toolId(tool));
      const entry = tools.get(toolId(tool)) ?? { id: toolId(tool), name: tool.name, provider: tool.provider, operation: tool.operation, description: tool.description,
        resourceFields: [...tool.resourceFields], inputSchema: { ...tool.inputSchema }, runtimes: [], subjects: [],
        decisions: { allowed: 0, refused: 0, failed: 0 }, lastSeenAt: run.startedAt,
        ...(session.credentials[index] ? { credential: session.credentials[index] } : {}) };
      addUnique(entry.runtimes, run.runtime);
      addUnique(entry.subjects, session.subject);
      tools.set(entry.id, entry);
    });
    for (const call of insight?.toolCalls ?? []) {
      const entry = tools.get(ids.get(call.tool) ?? '');
      if (entry && call.verdict !== 'pending') entry.decisions[call.verdict]++;
    }
  }
  return [...tools.values()].sort((left, right) => left.name.localeCompare(right.name) || left.provider.localeCompare(right.provider));
}

function toolId(tool: { provider: string; name: string }): string {
  return `${tool.provider}:${tool.name}`;
}

function grantEntries(runs: readonly RunEntry[], insights: Map<string, RunInsight>): GrantEntry[] {
  const grants = new Map<string, GrantEntry>();
  for (const run of runs) {
    for (const { session } of insights.get(run.id)?.sessions ?? []) for (const grant of session.grants) {
      const provider = session.tools.find(tool => tool.name === grant.tool)?.provider;
      const key = JSON.stringify([grant.subject, provider ?? '', grant.tool, grant.resources, grant.arguments]);
      const entry = grants.get(key) ?? { subject: grant.subject, tool: grant.tool, ...(provider ? { provider } : {}), resources: grant.resources,
        arguments: grant.arguments, runtimes: [], lastSeenAt: run.startedAt };
      addUnique(entry.runtimes, run.runtime);
      grants.set(key, entry);
    }
  }
  return [...grants.values()].sort((left, right) => left.subject.localeCompare(right.subject) || left.tool.localeCompare(right.tool));
}

function harnessEntries(runs: readonly RunEntry[], configurations: readonly ConfigurationFile[]): HarnessEntry[] {
  const harnesses = new Map<string, HarnessEntry>();
  const add = (harness: { name?: string; version: string; model: string }, runtime: string, run?: RunEntry) => {
    const key = JSON.stringify([harness.name ?? '', harness.version, harness.model]);
    const entry = harnesses.get(key) ?? { ...(harness.name ? { name: harness.name } : {}), version: harness.version, model: harness.model,
      runtimes: [], runs: 0, lastRunAt: run?.startedAt ?? '' };
    addUnique(entry.runtimes, runtime);
    if (run) entry.runs++;
    harnesses.set(key, entry);
  };
  for (const run of runs) if (run.harness) add(run.harness, run.runtime, run);
  for (const { compiled: { configuration } } of configurations) add(configuration.harness, configuration.id);
  return [...harnesses.values()].sort((left, right) => right.lastRunAt.localeCompare(left.lastRunAt));
}

function credentialEntries(runs: readonly RunEntry[], insights: Map<string, RunInsight>, configurations: readonly ConfigurationFile[]): CredentialEntry[] {
  const credentials = new Map<string, CredentialEntry>();
  const add = (binding: CredentialBinding, origin: CredentialEntry['origins'][number], runtime: string, tool?: string) => {
    const key = JSON.stringify([binding.provider, binding.resource, binding.key, binding.assignment]);
    const entry = credentials.get(key) ?? { provider: binding.provider, resource: binding.resource, key: binding.key, assignment: binding.assignment,
      origins: [], tools: [], runtimes: [] };
    addUnique(entry.origins, origin);
    addUnique(entry.runtimes, runtime);
    if (tool) addUnique(entry.tools, tool);
    credentials.set(key, entry);
  };
  for (const run of runs) {
    for (const { session } of insights.get(run.id)?.sessions ?? [])
      session.credentials.forEach((binding, index) => add(binding, 'tool binding', run.runtime, session.tools[index] && toolId(session.tools[index])));
  }
  for (const { compiled: { configuration } } of configurations)
    for (const binding of configuration.credentialBindings ?? []) add(binding, 'runtime configuration', configuration.id);
  return [...credentials.values()].sort((left, right) => left.provider.localeCompare(right.provider) || left.resource.localeCompare(right.resource));
}

function environmentEntries(runs: readonly RunEntry[], configurations: readonly ConfigurationFile[]): EnvironmentEntry[] {
  const environments = new Map<string, EnvironmentEntry>();
  for (const run of runs) {
    const { worker, environment } = run;
    if (!worker || !environment) continue;
    const entry = environments.get(environment) ?? { id: environment, image: worker.image, cpu: worker.cpu,
      memoryMiB: worker.memoryMiB, timeoutSeconds: worker.timeoutSeconds, ...placementFields(run.placement), runtimes: [], runs: 0, lastRunAt: run.startedAt };
    addUnique(entry.runtimes, run.runtime);
    entry.runs++;
    environments.set(environment, entry);
  }
  for (const { compiled: { configuration } } of configurations) {
    const environment = configuration.environment;
    const placement = { hosting: environment.hosting.provider, isolation: environment.provider };
    const id = environmentId({ image: environment.image, cpu: environment.cpu, memoryMiB: environment.memoryMiB }, placement);
    const entry = environments.get(id) ?? { id, image: environment.image, cpu: environment.cpu, memoryMiB: environment.memoryMiB,
      ...placementFields(placement), runtimes: [], runs: 0 };
    if (environment.diskGiB) entry.diskGiB = environment.diskGiB;
    if (environment.setup?.commands) entry.setupCommands = environment.setup.commands.length;
    addUnique(entry.runtimes, configuration.id);
    environments.set(id, entry);
  }
  return [...environments.values()].sort((left, right) => right.runs - left.runs);
}

function placementFields(placement: Partial<ExecutionPlacement> | undefined): Partial<EnvironmentEntry> {
  return { ...(placement?.isolation ? { isolation: placement.isolation } : {}), ...(placement?.hosting ? { hosting: placement.hosting } : {}),
    ...(placement?.location ? { location: placement.location } : {}) };
}

/** An environment is the image, its resources and the placement that ran it. */
function environmentId(worker: Pick<NonNullable<RunJournalSummary['worker']>, 'image' | 'cpu' | 'memoryMiB'>, placement: Partial<ExecutionPlacement> | undefined): string {
  const identity = JSON.stringify([worker.image, worker.cpu, worker.memoryMiB, placement?.hosting ?? '', placement?.isolation ?? '']);
  return `env-${createHash('sha256').update(identity).digest('hex').slice(0, 10)}`;
}

function unique(values: readonly (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string'))];
}

function addUnique<T>(values: T[], value: T): void {
  if (!values.includes(value)) values.push(value);
}
