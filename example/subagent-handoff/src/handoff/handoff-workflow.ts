import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { analyzeInvocations, withRunTelemetry, type RunTelemetryObservation, type ToolGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { runAgent } from '../agents/agent-worker.js';
import type { ModelSession } from '../agents/handoff-model-session.js';
import { CODER, CODER_INSTRUCTIONS, defineHandoffRuntime, HANDOFF_TIMEOUT_MS, PLANNER, PLANNER_INSTRUCTIONS, route, TASK_EVENT } from '../runtime.js';
import { narrowCoderGrants, openAgentGateway } from './handoff-agent-gateway.js';
import { HANDOFF_EVENT } from './handoff-to-coder-tool.js';
import { summarizeHandoffExposure } from '../handoff-report.js';
import { projectFiles, projectName, runScript, workspaceTools, type HandoffRequest } from '../workspace/workspace-tools.js';

export interface HandoffOptions {
  root: string;
  task: string;
  testScript: string;
  /** Upper bound for coder writes. Omitted means every project file. */
  coderWritablePaths?: readonly string[];
  model: string;
  models(subject: string): ModelSession;
  signal: AbortSignal;
  telemetryFile?: string;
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
  return withRunTelemetry(run.system.telemetry, { runtime: 'subagent-handoff', signal: handoffOptions.signal },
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
    ...(handoffOptions.coderWritablePaths ? { coderWritablePaths: handoffOptions.coderWritablePaths } : {}) });
  return { options: handoffOptions, name, files, tools, system, handoffs, brief: `Project: ${name}\nTest script: ${testScript}\n` };
}

async function executeHandoff(run: HandoffRun, telemetry: RunTelemetryObservation) {
  const { name, system, options, handoffs } = run;
  const analysis = analyzeInvocations(system.catalog);
  const agents = agentRunner(run, telemetry);
  const before = await runScript(options.root, options.testScript);
  const planner = await runPlanner(run, agents);
  const handoff = await routeHandoff(handoffs[0], run, agents);
  const after = await runScript(options.root, options.testScript);
  if (options.signal.aborted) telemetry.setStatus('cancelled');
  else if (after.exitCode !== 0) telemetry.setStatus('failed');
  return { name, writable: system.writable, analysis, exposure: summarizeHandoffExposure(analysis), preflight: planner.coverage,
    planner: planner.result, handoff: handoff?.decision, coder: handoff?.result, probes: handoff?.probes ?? [],
    before: before.exitCode, after: after.exitCode };
}

function agentRunner({ options, tools }: HandoffRun, telemetry: RunTelemetryObservation) {
  const deadlineMs = Date.now() + HANDOFF_TIMEOUT_MS;
  const handle = randomBytes(32).toString('hex');
  const inputDigest = 'sha256:' + createHash('sha256').update(options.task).digest('hex');
  const open = async (subject: string, grants: readonly ToolGrant[]): Promise<AgentConnection> => {
    const connection = await openAgentGateway({ subject, tools, grants, inputDigest, deadlineMs, signal: options.signal, handle,
      openModel: () => {
        const model = options.models(subject);
        if (model.snapshot) telemetry.observeModel(() => model.snapshot?.());
        return model;
      },
    });
    telemetry.observeGateway(connection.gateway.snapshot);
    return connection;
  };
  const invoke = ({ endpoint, token }: AgentGateway, instructions: string, task: string) =>
    runAgent({ endpoint, token, model: options.model, instructions, task }, options.signal, Math.max(1, deadlineMs - Date.now()));
  return { open, invoke };
}

type AgentRunner = ReturnType<typeof agentRunner>;

async function runPlanner({ options, name, system, brief }: HandoffRun, agents: AgentRunner) {
  if (!route(system.catalog, TASK_EVENT, { project: name }).includes(PLANNER)) throw Error('No planner invoker matches this task');
  const planner = await agents.open(PLANNER, system.grants[PLANNER]);
  try {
    const plannerResult = await agents.invoke(planner.gateway, PLANNER_INSTRUCTIONS, `${brief}\n${options.task}`);
    return { result: plannerResult, coverage: planner.report.coverage };
  } finally {
    await planner.gateway.close();
  }
}

async function routeHandoff(request: HandoffRequest | undefined, run: HandoffRun, agents: AgentRunner) {
  if (request) return runCoder(request, run, agents);
}

async function runCoder(request: HandoffRequest, run: HandoffRun, agents: AgentRunner) {
  const { system, options } = run;
  // The planner's request can only narrow the coder's configured writable files.
  const routedTo = route(system.catalog, HANDOFF_EVENT, { project: request.project });
  const granted = request.files.filter(path => system.writable.includes(path));
  const decision = { ...request, routedTo, grantedFiles: granted, refusedFiles: request.files.filter(path => !granted.includes(path)) };
  const probes: Array<{ path: string; status: number; unchanged: boolean }> = [];
  if (!routedTo.includes(CODER) || !granted.length) return { decision, result: undefined, probes };

  const grants = narrowCoderGrants(system.grants[CODER], granted);
  const coder = await agents.open(CODER, grants);
  try {
    const coderResult = await agents.invoke(coder.gateway, CODER_INSTRUCTIONS,
      `${run.brief}Files you may edit: ${granted.join(', ')}\n\nPlan from the planner:\n${request.summary}\n${request.plan}`);
    if (options.probe) {
      for (const path of run.files.filter(file => !granted.includes(file))) {
        probes.push(await testDeniedWrite(coder.gateway, { root: options.root, project: run.name, path }));
      }
    }
    return { decision, result: coderResult, probes };
  } finally {
    await coder.gateway.close();
  }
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
