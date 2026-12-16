import { createPipeline, type FactoryPipelineAdapters } from '../execution/factory-pipeline.js';
import type { ActionsIdentity } from '../intake/github-authorization.js';
import { cloudEnvironment } from '../execution/cloud-environment.js';
import { constants, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGitHubApi, getRecord, record, type GitHubApi } from '../github/github-api.js';
import { localRunHistory, saveConfigurationArtifact } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { hasOtlpEndpoint } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { dockerTofuTarget, openshellTarget, executionServices, type DockerWorkerOperations, type ExecutionTarget } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { HUB_ARTIFACT_FOLDER, HUB_LAYOUT_VARIABLE, validateHubManifest, type HubManifest } from './hub-files.js';
import { compileHubPolicy, hubLaunchSettings, type HubLaunchSettings } from './hub-policy.js';
import { checkFailedMessage, explainRefusal, finishedMessage, missingBaseMessage, missingTargetMessage, notInstalledMessage } from './hub-messages.js';
import type { PipelineEvent, PipelineOutcome, PipelineTask } from '../execution/pipeline-ports.js';
import type { CompiledFactoryRuntime, FactoryTelemetry } from '../runtime.js';
import { hubRequestReader, parseTargetRepository } from '../intake/hub-issue-form.js';
import { hubLayout, PRODUCT_NAME, type HubLayout } from './hub-layout.js';

/** The package's own directory, which names its run history: the console reads it with no flags. */
const PACKAGE_DIRECTORY = join(import.meta.dirname, '..', '..');
/** The run's journal inside its evidence, laid out as the run history `ii-agent-runtime console --history` opens. */
const EVIDENCE_HISTORY_FOLDER = 'run-history';

function required(workflowEnvironment: NodeJS.ProcessEnv, name: string): string {
  const value = workflowEnvironment[name];
  if (!value) throw Error(`Missing ${name}`);
  return value;
}
function positive(value: string): number {
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(number)) throw Error('Invalid Actions identity');
  return number;
}
export function hubLaunchIdentity(workflowEnvironment: NodeJS.ProcessEnv): ActionsIdentity {
  if (workflowEnvironment.GITHUB_ACTIONS !== 'true' || workflowEnvironment.RUNNER_OS !== 'Linux' || workflowEnvironment.RUNNER_ENVIRONMENT !== 'github-hosted' || workflowEnvironment.GITHUB_EVENT_NAME !== 'issues' ||
    workflowEnvironment.GITHUB_SERVER_URL !== 'https://github.com' || workflowEnvironment.GITHUB_API_URL !== 'https://api.github.com') throw Error(`Hub launch requires the ${PRODUCT_NAME} hub workflow on a GitHub-hosted runner`);
  const repository = required(workflowEnvironment, 'GITHUB_REPOSITORY').toLowerCase();
  const workflowSha = required(workflowEnvironment, 'GITHUB_WORKFLOW_SHA');
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(workflowSha)) throw Error('Invalid hub identity');
  return { repository, workflowSha, repositoryId: positive(required(workflowEnvironment, 'GITHUB_REPOSITORY_ID')),
    runId: positive(required(workflowEnvironment, 'GITHUB_RUN_ID')), attempt: positive(required(workflowEnvironment, 'GITHUB_RUN_ATTEMPT')) };
}
async function hubFile(api: GitHubApi, { repository, path, revision }: { repository: string; path: string; revision: string }): Promise<string> {
  const file = await getRecord(api, `/repos/${repository}/contents/${path}?ref=${revision}`);
  if (file.encoding !== 'base64' || typeof file.content !== 'string' || file.content.length > 200000) throw Error('Invalid hub file');
  return Buffer.from(file.content, 'base64').toString('utf8');
}
function readEvent(path: string): Record<string, unknown> {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 1048576) throw Error('Invalid Actions event');
    return record(JSON.parse(readFileSync(descriptor, 'utf8')));
  } finally { closeSync(descriptor); }
}

export interface HubLaunchAdapters extends FactoryPipelineAdapters {
  worker?: Partial<DockerWorkerOperations>;
}

interface HubLaunch {
  env: NodeJS.ProcessEnv;
  adapters: HubLaunchAdapters;
  hub: ActionsIdentity;
  layout: HubLayout;
  secrets: { codeHostKey: string; modelKey: string };
  /** The OpenTelemetry collector settings, taken out of the environment at launch; absent without an endpoint. */
  collector: Record<string, string> | undefined;
  api: GitHubApi;
  event: Record<string, unknown>;
  issueNumber: number;
  runUrl: string;
}
interface RequestedLaunch {
  manifest: HubManifest;
  target: string;
  compiled: CompiledFactoryRuntime;
  current: CompiledFactoryRuntime;
  settings: HubLaunchSettings;
}
interface EvidenceDirectory { artifact: string; runnerTemp: string }

/** Run an issue request using the hub's own policy, records, and reply rules. */
export async function launchFromHub(workflowEnvironment: NodeJS.ProcessEnv = process.env, adapters: HubLaunchAdapters = {}): Promise<void> {
  const launch = hubLaunch(workflowEnvironment, adapters);
  const request = await requestedLaunch(launch);
  if (!request) return;
  const evidence = createEvidenceDirectory(launch.env, request);
  const launchResult = await runRequestedIssue(launch, withRetainedHistory(request, evidence), evidence);
  await reportOutcome(launch, request.target, launchResult);
  writeRunEvidence(launch.env, evidence.artifact, { report: launchResult.report, maxBytes: request.settings.evidence.maxBytes });
  if (launchResult.failed) throw Error('Agent launch failed; inspect the bounded run evidence.');
}

function hubLaunch(workflowEnvironment: NodeJS.ProcessEnv, adapters: HubLaunchAdapters): HubLaunch {
  const hub = hubLaunchIdentity(workflowEnvironment);
  const layout = hubLayout(required(workflowEnvironment, HUB_LAYOUT_VARIABLE));
  const { githubToken, ...secrets } = takeSecrets(workflowEnvironment);
  const collector = takeCollectorSettings(workflowEnvironment);
  const api = (adapters.github?.createGitHubApi ?? createGitHubApi)({ credential: () => githubToken, maxRequests: 200 });
  const event = readEvent(required(workflowEnvironment, 'GITHUB_EVENT_PATH'));
  const issueNumber = Number(record(event.issue).number);
  const runUrl = `https://github.com/${hub.repository}/actions/runs/${hub.runId}`;
  return { env: workflowEnvironment, adapters, hub, layout, api, secrets, collector, event, issueNumber, runUrl };
}

function takeSecrets(workflowEnvironment: NodeJS.ProcessEnv): HubLaunch['secrets'] & { githubToken: string } {
  const githubToken = required(workflowEnvironment, 'FACTORY_GITHUB_TOKEN');
  const codeHostKey = required(workflowEnvironment, 'FACTORY_APP_PRIVATE_KEY');
  const modelKey = required(workflowEnvironment, 'FACTORY_CODEX_API_KEY');
  delete workflowEnvironment.FACTORY_APP_PRIVATE_KEY;
  delete workflowEnvironment.FACTORY_CODEX_API_KEY;
  delete workflowEnvironment.FACTORY_GITHUB_TOKEN;
  return { githubToken, codeHostKey, modelKey };
}

/**
 * Takes the standard OTEL_EXPORTER_OTLP_* settings out of the environment, as the secrets are, so a collector
 * credential reaches no process the run starts. Unset workflow values arrive empty and are dropped.
 */
function takeCollectorSettings(workflowEnvironment: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const settings: Record<string, string> = {};
  for (const name of Object.keys(workflowEnvironment).filter(name => name.startsWith('OTEL_EXPORTER_OTLP_'))) {
    const value = workflowEnvironment[name];
    if (value) settings[name] = value;
    delete workflowEnvironment[name];
  }
  return hasOtlpEndpoint(settings) ? settings : undefined;
}

async function requestedLaunch(launch: HubLaunch): Promise<RequestedLaunch | undefined> {
  const { hub, layout, api, event } = launch;
  const manifest = await readHubManifest(launch);
  const target = parseTargetRepository(record(event.issue).body, manifest.organization);
  if (!target || target === hub.repository) {
    if (event.action !== 'labeled') await comment(launch, missingTargetMessage(manifest.organization));
    return;
  }
  const policy = await hubFile(api, { repository: hub.repository, path: layout.policyPath, revision: hub.workflowSha });
  const compiled = compileHubPolicy(policy, manifest, { target, telemetry: launchTelemetry(launch.env, launch.collector) });
  const settings = hubLaunchSettings(policy);
  if (!matchesLaunchEvent(event, compiled.configuration.launchPolicy)) return;
  return { manifest, target, compiled, settings, current: await currentPolicy(launch, { manifest, target }) };
}

/**
 * The JSONL summary goes where `II_TELEMETRY_FILE` says; the journal goes to the run history unless that is turned off,
 * and with collector settings it is also sent to that OpenTelemetry collector when the run ends.
 */
function launchTelemetry(workflowEnvironment: NodeJS.ProcessEnv, collector: Record<string, string> | undefined): FactoryTelemetry {
  return { file: workflowEnvironment.II_TELEMETRY_FILE, history: localRunHistory(PACKAGE_DIRECTORY, workflowEnvironment) ?? false,
    ...(collector ? { collector } : {}) };
}

async function readHubManifest({ hub, api, layout }: HubLaunch): Promise<HubManifest> {
  const manifestFile = await hubFile(api, { repository: hub.repository, path: layout.manifestPath, revision: hub.workflowSha });
  const manifest = validateHubManifest(JSON.parse(manifestFile), layout);
  if (manifest.hub.repository !== hub.repository || manifest.hub.id !== hub.repositoryId) throw Error('Hub identity mismatch');
  return manifest;
}

function matchesLaunchEvent(event: Record<string, unknown>, policy: CompiledFactoryRuntime['configuration']['launchPolicy']): boolean {
  return event.action !== 'labeled' || policy.mode === 'maintainer-approval' && record(event.label).name === policy.label;
}

async function currentPolicy({ hub, api, layout }: HubLaunch, { manifest, target }: { manifest: HubManifest; target: string }): Promise<CompiledFactoryRuntime> {
  const head = await getRecord(api, `/repos/${hub.repository}/commits/${encodeURIComponent(manifest.hub.branch)}`);
  if (!/^[a-f0-9]{40}$/.test(String(head.sha))) throw Error('Invalid hub revision');
  const policy = await hubFile(api, { repository: hub.repository, path: layout.policyPath, revision: String(head.sha) });
  return compileHubPolicy(policy, manifest, { target });
}

function createEvidenceDirectory(workflowEnvironment: NodeJS.ProcessEnv, { compiled, settings }: RequestedLaunch): EvidenceDirectory {
  if (settings.evidence.maxBytes < Buffer.byteLength(compiled.canonical) + Buffer.byteLength(compiled.runtime.canonical) + 32_768)
    throw Error('Artifact budget must include 32 KiB for run evidence');
  const evidenceParentDirectory = resolve(required(workflowEnvironment, 'FACTORY_ARTIFACT_PARENT'));
  const runnerTemp = realpathSync(required(workflowEnvironment, 'RUNNER_TEMP'));
  if (evidenceParentDirectory !== join(runnerTemp, HUB_ARTIFACT_FOLDER)) throw Error('Invalid artifact parent');
  mkdirSync(evidenceParentDirectory, { mode: 0o700 });
  const artifact = saveConfigurationArtifact(evidenceParentDirectory, compiled.runtime.configuration);
  writeFileSync(join(artifact, 'application.json'), compiled.canonical, { flag: 'wx', mode: 0o600 });
  return { artifact, runnerTemp };
}

/**
 * With `artifacts.runHistory` the run's journal is written into the evidence folder, which the workflow already uploads.
 * Without it the journal stays in this machine's run history. A hub that turned run history off keeps none either way.
 */
function withRetainedHistory(request: RequestedLaunch, { artifact }: EvidenceDirectory): RequestedLaunch {
  const { compiled, settings } = request;
  if (!settings.evidence.runHistory || !compiled.telemetry.history) return request;
  const history = { directory: join(artifact, EVIDENCE_HISTORY_FOLDER) };
  return { ...request, compiled: { ...compiled, telemetry: { ...compiled.telemetry, history } } };
}

function boundExecutionTarget(launch: HubLaunch, compiled: CompiledFactoryRuntime, runnerTemp: string): ExecutionTarget | undefined {
  const { environment } = compiled.configuration;
  if (environment.hosting.provider !== 'github') return;
  // Bind the verified job explicitly when GitHub owns execution.
  const host = { parent: runnerTemp, executablePath: required(launch.env, 'PATH') };
  if (environment.provider === 'openshell') {
    const address = launch.env.FACTORY_WORKER_GATEWAY_ADDRESS;
    return openshellTarget({ ...host, ...(address ? { host: { gatewayAddress: address } } : {}) });
  }
  return dockerTofuTarget({ ...host, services: { ...executionServices, ...launch.adapters.worker } });
}

function runRequestedIssue(launch: HubLaunch, request: RequestedLaunch, { runnerTemp }: EvidenceDirectory): Promise<PipelineOutcome> {
  const { compiled, current, manifest, settings } = request;
  const { api, event, hub, env: workflowEnvironment } = launch;
  const executionTarget = boundExecutionTarget(launch, compiled, runnerTemp);
  const pipeline = createPipeline(compiled, {
    trigger: { kind: 'github-issue', api, run: hub, event, current, readRequest: hubRequestReader(manifest.organization), options: settings.trigger },
    consumer: launch.layout.identity, secrets: launch.secrets,
    host: { workParent: runnerTemp, executablePath: required(workflowEnvironment, 'PATH'), cloudEnvironment: cloudEnvironment(workflowEnvironment) },
    ...(executionTarget ? { executionTarget } : {}), adapters: launch.adapters,
  });
  return pipeline.run({
    report: { hub: hub.repository, issue: launch.issueNumber },
    onEvent: event => comment(launch, issueEventMessage(launch, request, event)),
    describeChange: task => changeDescription(launch, task),
  });
}

function issueEventMessage(launch: HubLaunch, request: RequestedLaunch, event: PipelineEvent): string {
  const { target, manifest, current, compiled } = request;
  switch (event.type) {
    case 'target-unreachable': return notInstalledMessage(target, manifest.organization);
    case 'missing-base': return missingBaseMessage(event.base, target);
    case 'denied': {
      const launchConfiguration = event.stage === 'authorization' ? current.configuration : compiled.configuration;
      return explainRefusal(event.reason, { target, config: launchConfiguration, policyPath: launch.layout.policyPath });
    }
    case 'started': return `Starting an agent on \`${target}\`. [Follow the run](${launch.runUrl})`;
  }
}

function changeDescription({ hub, issueNumber, runUrl }: HubLaunch, task: PipelineTask): { title: string; body: string } {
  return { title: task.title.replace(/^\[agent\]\s*/i, '') || `${PRODUCT_NAME} task #${issueNumber}`,
    body: `Opened by ${PRODUCT_NAME} for [${hub.repository}#${issueNumber}](https://github.com/${hub.repository}/issues/${issueNumber}). ` +
      `Review it like any other change before merging. [Agent run](${runUrl})` };
}

async function comment({ api, hub, issueNumber }: HubLaunch, body: string): Promise<void> {
  // Comments are best-effort feedback and never decide a launch.
  await api.request('POST', `/repos/${hub.repository}/issues/${issueNumber}/comments`, { body }).catch(() => undefined);
}

async function reportOutcome(launch: HubLaunch, target: string, { report, started }: PipelineOutcome): Promise<void> {
  if (started) await comment(launch, finishedMessage(report, { target, runUrl: launch.runUrl, policyPath: launch.layout.policyPath }));
  else if (report.status !== 'denied') await comment(launch, checkFailedMessage(launch.runUrl));
}

function folderBytes(directory: string): number {
  if (!existsSync(directory)) return 0;
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
}

function writeRunEvidence(workflowEnvironment: NodeJS.ProcessEnv, artifact: string, { report, maxBytes }: {
  report: Record<string, unknown>; maxBytes: number;
}): void {
  writeFileSync(join(artifact, 'run.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const journal = join(artifact, EVIDENCE_HISTORY_FOLDER);
  const journalBytes = folderBytes(journal);
  const evidenceBytes = folderBytes(artifact) - journalBytes;
  if (evidenceBytes > maxBytes) throw Error('Run evidence exceeds artifact budget');
  if (evidenceBytes + journalBytes > maxBytes) {
    // The journal is extra: one that does not fit is left out, and the run's own result stands.
    rmSync(journal, { recursive: true });
    console.log(`::warning::This run's journal was not kept: it would take the evidence past artifacts.maxBytes (${maxBytes}).`);
  }
  const output = required(workflowEnvironment, 'GITHUB_OUTPUT');
  if (/[\r\n]/.test(artifact)) throw Error('Unsafe artifact output');
  writeFileSync(output, `artifact_directory=${artifact}\n`, { flag: 'a' });
}
