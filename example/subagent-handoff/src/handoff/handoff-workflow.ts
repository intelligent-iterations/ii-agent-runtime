import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { analyzeInvocations, withRunTelemetry, type InvocationAnalysis, type RunTelemetryObservation,
  type ToolGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { recordExecutionPlacement } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { agentHarness, runAgent } from '../agents/agent-worker.js';
import type { ModelObserver, ModelSession } from '../agents/handoff-model-session.js';
import { CODER, CODER_INSTRUCTIONS, defineHandoffRuntime, HANDOFF_TIMEOUT_MS, PLANNER, PLANNER_INSTRUCTIONS, route, TASK_EVENT } from '../runtime.js';
import { narrowCoderGrants, openAgentGateway, recordable } from './handoff-agent-gateway.js';
import { HANDOFF_EVENT } from './handoff-to-coder-tool.js';
import { summarizeHandoffExposure } from '../handoff-report.js';
import { projectFiles, projectName, runScript, workspaceTools, type HandoffRequest } from '../workspace/workspace-tools.js';
import { WORKSPACE_PATH_PATTERN } from '../workspace/workspace-tool-definition.js';

export interface HandoffOptions {
  root: string;
  task: string;
  testScript: string;
  /** Upper bound for coder writes. Omitted means every project file. */
  coderWritablePaths?: readonly string[];
  model: string;
  /** One model session per agent run; `observe` records its requests in the run's journal. */
  models(subject: string, observe: ModelObserver): ModelSession;
  signal: AbortSignal;
  telemetryFile?: string;
  /** Run history directory for this run's journal, which the local console reads. Omitted means no journal. */
  history?: string;
  /**
   * Demo and tests: after the coder finishes, try write-file with its token on every project file outside its
   * narrowed grant. Each probe re-writes the file's current content, so even a wrongly allowed write changes nothing.
   */
  probe?: boolean;
}

interface HandoffRun {
  options: HandoffOptions;
  name: string;
  files: string[];
  tools: ReturnType<typeof workspaceTools>;
  system: ReturnType<typeof defineHandoffRuntime>;
  handoffs: HandoffRequest[];
  brief: string;
}

type AgentGateway = { endpoint: string; token: string };
type AgentConnection = Awaited<ReturnType<typeof openAgentGateway>>;

export async function runHandoff(handoffOptions: HandoffOptions) {
  const run = prepareHandoffRun(handoffOptions);
  // Both agents run the example's agent loop as local processes: there is a harness, but no isolated worker.
  const harness = agentHarness(handoffOptions.model);
  return withRunTelemetry(run.system.telemetry, { runtime: 'subagent-handoff', signal: handoffOptions.signal, harness,
    configuration: { harness, testScript: handoffOptions.testScript, catalog: run.system.catalog } },
    telemetry => executeHandoff(run, telemetry));
}

function prepareHandoffRun(handoffOptions: HandoffOptions): HandoffRun {
  const { root, testScript } = handoffOptions;
  const name = projectName(root);
  const handoffs: HandoffRequest[] = [];
  const tools = workspaceTools({ root, name, onHandoff: request => {
    if (handoffs.length) throw Error('One handoff per run');
    handoffs.push(request);
    return 'task-1';
  } });
  const files = projectFiles(root);
  const system = defineHandoffRuntime(tools, { projectName: name, files, testScript, telemetryFile: handoffOptions.telemetryFile,
    history: handoffOptions.history, ...(handoffOptions.coderWritablePaths ? { coderWritablePaths: handoffOptions.coderWritablePaths } : {}) });
  return { options: handoffOptions, name, files, tools, system, handoffs, brief: `Project: ${name}\nTest script: ${testScript}\n` };
}

async function executeHandoff(run: HandoffRun, telemetry: RunTelemetryObservation) {
  const { name, system, options, handoffs } = run;
  const analysis = analyzeInvocations(system.catalog);
  const exposure = summarizeHandoffExposure(analysis);
  telemetry.record('supervisor', 'invocations.analyzed', analysisEvent(analysis, exposure));
  // The agents are ordinary local processes, not sandboxed; only the gateway bounds what they can do.
  recordExecutionPlacement(telemetry, { hosting: 'local', isolation: 'none' });
  const agents = agentRunner(run, telemetry);
  const before = await runTestScript(run, telemetry, 'before');
  const planner = await runPlanner(run, agents);
  const handoff = await routeHandoff(handoffs[0], run, agents, telemetry);
  const after = await runTestScript(run, telemetry, 'after');
  if (options.signal.aborted) telemetry.setStatus('cancelled');
  else if (after.exitCode !== 0) telemetry.setStatus('failed');
  return { name, writable: system.writable, analysis, exposure, preflight: planner.coverage,
    planner: planner.result, handoff: handoff?.decision, coder: handoff?.result, probes: handoff?.probes ?? [],
    before: before.exitCode, after: after.exitCode };
}

function agentRunner({ options, tools }: HandoffRun, telemetry: RunTelemetryObservation) {
  const deadlineMs = Date.now() + HANDOFF_TIMEOUT_MS;
  const handle = randomBytes(32).toString('hex');
  const inputDigest = 'sha256:' + createHash('sha256').update(options.task).digest('hex');
  const open = async (subject: string, grants: readonly ToolGrant[]): Promise<AgentConnection> => {
    const connection = await openAgentGateway({ subject, tools, grants, inputDigest, deadlineMs, signal: options.signal, handle, telemetry,
      openModel: () => {
        const model = options.models(subject, (phase, data) => telemetry.record('gateway', `model.request.${phase}`, { ...data, agent: subject }));
        if (model.snapshot) telemetry.observeModel(() => model.snapshot?.());
        return model;
      },
    });
    telemetry.observeGateway(connection.gateway.snapshot);
    return connection;
  };
  const invoke = async (subject: string, { endpoint, token }: AgentGateway, instructions: string, task: string) => {
    // The id pairs each agent's events into one span; the name labels it.
    telemetry.record('supervisor', 'agent.started', { id: subject, name: subject });
    try {
      const agentResult = await runAgent({ endpoint, token, model: options.model, instructions, task }, options.signal, Math.max(1, deadlineMs - Date.now()));
      telemetry.record('supervisor', 'agent.completed', { id: subject, name: subject, outcome: agentResult.status, toolCalls: agentResult.steps.length });
      return agentResult;
    } catch (error) {
      telemetry.record('supervisor', 'agent.failed', { id: subject, name: subject });
      throw error;
    }
  };
  return { open, invoke };
}

type AgentRunner = ReturnType<typeof agentRunner>;

async function runPlanner({ options, name, system, brief }: HandoffRun, agents: AgentRunner) {
  if (!route(system.catalog, TASK_EVENT, { project: name }).includes(PLANNER)) throw Error('No planner invoker matches this task');
  const planner = await agents.open(PLANNER, system.grants[PLANNER]);
  try {
    const plannerResult = await agents.invoke(PLANNER, planner.gateway, PLANNER_INSTRUCTIONS, `${brief}\n${options.task}`);
    return { result: plannerResult, coverage: planner.report.coverage };
  } finally {
    await planner.gateway.close();
  }
}

async function routeHandoff(request: HandoffRequest | undefined, run: HandoffRun, agents: AgentRunner, telemetry: RunTelemetryObservation) {
  if (request) return runCoder(request, run, agents, telemetry);
}

async function runCoder(request: HandoffRequest, run: HandoffRun, agents: AgentRunner, telemetry: RunTelemetryObservation) {
  const { system, options } = run;
  // The planner's request can only narrow the coder's configured writable files.
  const routedTo = route(system.catalog, HANDOFF_EVENT, { project: request.project });
  const granted = request.files.filter(path => system.writable.includes(path));
  const decision = { ...request, routedTo, grantedFiles: granted, refusedFiles: request.files.filter(path => !granted.includes(path)) };
  const probes: Array<{ path: string; status: number; unchanged: boolean }> = [];
  const routed = routedTo.includes(CODER) && granted.length > 0;
  telemetry.record('handoff', routed ? 'handoff.routed' : 'handoff.refused', handoffEvent(decision));
  if (!routed) return { decision, result: undefined, probes };

  const grants = narrowCoderGrants(system.grants[CODER], granted);
  const coder = await agents.open(CODER, grants);
  try {
    const coderResult = await agents.invoke(CODER, coder.gateway, CODER_INSTRUCTIONS,
      `${run.brief}Files you may edit: ${granted.join(', ')}\n\nPlan from the planner:\n${request.summary}\n${request.plan}`);
    if (options.probe) {
      // These writes are the supervisor's check with the coder's token, not the coder's own calls.
      coder.caller.origin = 'grant-probe';
      for (const path of run.files.filter(file => !granted.includes(file))) {
        probes.push(await testDeniedWrite(coder.gateway, { root: options.root, project: run.name, path }));
      }
    }
    return { decision, result: coderResult, probes };
  } finally {
    await coder.gateway.close();
  }
}

/** The project's test script, run by the supervisor before the planner and after the coder. */
async function runTestScript({ options }: HandoffRun, telemetry: RunTelemetryObservation, id: 'before' | 'after') {
  telemetry.record('supervisor', 'test-script.started', { id, script: options.testScript });
  const scriptResult = await runScript(options.root, options.testScript);
  telemetry.record('supervisor', 'test-script.completed', { id, script: options.testScript, exitCode: scriptResult.exitCode });
  return scriptResult;
}

/** Counts and tool names only: what the planner can reach through the handoff, not the files or grants themselves. */
function analysisEvent(analysis: InvocationAnalysis, exposure: ReturnType<typeof summarizeHandoffExposure>) {
  const reachable = analysis.warnings.filter(warning => warning.caller === PLANNER);
  return { exhaustive: analysis.exhaustive, truncated: analysis.truncated, edges: analysis.edges.length, warnings: analysis.warnings.length,
    plannerWriteGrants: exposure.directWrites, reachableTools: [...new Set(reachable.map(warning => warning.capability.tool))].sort(),
    reachableWriteFiles: exposure.reachableWrites.length };
}

/** Where the handoff went. The files are the planner's text, so each is recorded only if it is a valid project path. */
function handoffEvent({ routedTo, grantedFiles, refusedFiles }: { routedTo: string[]; grantedFiles: string[]; refusedFiles: string[] }) {
  const path = new RegExp(WORKSPACE_PATH_PATTERN);
  const reason = !routedTo.includes(CODER) ? 'no-matching-invoker' : grantedFiles.length ? undefined : 'no-writable-files';
  return { event: HANDOFF_EVENT, routedTo, grantedFiles, refusedFiles: refusedFiles.map(file => recordable(file, path) ?? '(invalid path)'),
    ...(reason ? { reason } : {}) };
}

async function testDeniedWrite(gateway: AgentGateway, { root, project, path }: { root: string; project: string; path: string }) {
  const file = `${root}/${path}`;
  const content = readFileSync(file, 'utf8');
  const response = await fetch(`${gateway.endpoint}/tools/write-file`, { method: 'POST',
    headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project, path, content }) });
  await response.body?.cancel();
  return { path, status: response.status, unchanged: readFileSync(file, 'utf8') === content };
}

export type HandoffResult = Awaited<ReturnType<typeof runHandoff>>;
