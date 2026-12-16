import { compileFactoryRuntime, type CompiledFactoryRuntime, type FactoryTelemetry } from '../runtime.js';
import type { IssueTriggerOptions } from '../intake/github-issue-intake.js';
import type { HubManifest } from './hub-files.js';
import { HUB_JOB_OVERHEAD_MINUTES } from './hub-layout.js';

/**
 * The hub policy (`policy.json` in the hub's configuration folder, see hub-layout.ts) is the Factory's own file, in the
 * Factory's own format: one policy for the whole organization, without a target. At launch it is compiled into the
 * runtime's configuration for the repository an issue names. Settings only the hub uses (its workflow's start limits, retained evidence, the worker
 * image's signer) stay here and never reach the runtime.
 */

/** A note at the top of the policy file. Keys starting with "_" are notes and are removed before compiling. */
export const POLICY_README = 'To change the model, set harness.model (for example gpt-6-luna) and set limits.inputMicrousdPerMillionTokens and ' +
  'limits.outputMicrousdPerMillionTokens to its price per 1M tokens in millionths of a dollar (gpt-6-astra: 10000000 and 50000000). ' +
  'Budgets are in millionths of a dollar too. Rerun example/software-factory/onboard.sh to change limits interactively. ' +
  'To run the worker from your own registry, set environment.image to your copy, pinned by digest. To require a signed build, set ' +
  'imageVerification.signerRepository to the repository whose workflow attested the image. Rerun example/software-factory/onboard.sh after changing either, ' +
  'so the hub workflow pulls and verifies the new image. Dependencies are installed before the agent starts, from the repository\'s ' +
  'lockfile; set environment.setup to {"enabled": false} to turn that off, or give environment.setup.commands to replace it.';

/** What every hub agent is told, after the organization's instructions: the hub opens the pull request, not the agent. */
export const FACTORY_AGENT_NOTE = 'Software Factory opens the pull request for your pushed task branch and replies on the hub issue. ' +
  'Do not open pull requests or create issues yourself.';

// Every setting a policy may hold. Anything else is a typo or a setting from another tool, and is refused rather than ignored.
const SETTINGS: Record<string, string[] | null> = {
  schemaVersion: null, id: null, revision: null, instructions: null, launchPolicy: null,
  harness: ['name', 'version', 'model', 'apiKeySecret'],
  environment: ['provider', 'runner', 'image', 'cpu', 'memoryMiB', 'setup', 'hosting'],
  github: ['additionalRepositories'],
  limits: ['enabled', 'maxConcurrent', 'maxRunsPerIssue', 'maxRunsPerMonth', 'maxWorkflowRunNumber', 'maxWorkflowAttempts', 'timeoutMinutes',
    'maxModelRequests', 'maxInputTokensPerRequest', 'maxOutputTokensPerRequest', 'maxModelCostMicrousdPerRun', 'maxCostMicrousdPerMonth',
    'inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens', 'runnerMicrousdPerMinute'],
  artifacts: ['provider', 'retentionDays', 'maxBytes', 'runHistory'],
  imageVerification: ['signerRepository'],
};

/** Reads a policy file: notes removed, every setting known. */
export function readHubPolicy(policy: string): Record<string, any> {
  const policyDocument = JSON.parse(policy) as Record<string, any>;
  if (!policyDocument || typeof policyDocument !== 'object' || Array.isArray(policyDocument)) throw Error('Invalid hub policy');
  for (const key of Object.keys(policyDocument)) {
    if (key.startsWith('_')) delete policyDocument[key];
    else validateSetting(key, policyDocument[key]);
  }
  assertHubPlacement(policyDocument);
  return policyDocument;
}

function validateSetting(key: string, value: unknown): void {
  if (!Object.hasOwn(SETTINGS, key)) throw Error(`Unknown hub policy setting: ${key}`);
  const allowed = SETTINGS[key];
  if (!allowed) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`Hub policy setting ${key} must be an object`);
  for (const inner of Object.keys(value)) {
    if (!allowed.includes(inner)) throw Error(`Unknown hub policy setting: ${key}.${inner}`);
  }
}

function assertHubPlacement(hubPolicy: Record<string, any>): void {
  const { hosting, provider, runner } = hubPolicy.environment ?? {};
  const { provider: artifactProvider } = hubPolicy.artifacts ?? {};
  if (hosting === undefined) throw Error('environment.hosting must explicitly select a deployment target');
  // Older policies named the runner placement; the hub still runs on ubuntu-latest.
  if (provider !== undefined && !['github-actions', 'docker', 'openshell'].includes(provider)) throw Error('environment.provider must be docker, openshell, or legacy github-actions (or omitted)');
  if (runner !== undefined && runner !== 'ubuntu-latest') throw Error('environment.runner must be ubuntu-latest (or omitted)');
  if (artifactProvider !== undefined && artifactProvider !== 'github-actions') throw Error('artifacts.provider must be github-actions (or omitted)');
}

/** Hub-only settings kept in the policy file; they shape the hub workflow and are removed before compiling the agent policy. */
export interface HubImageSettings { image: string; signerRepository?: string }
export function hubImageSettings(policy: Record<string, any>): HubImageSettings {
  const signer = policy.imageVerification?.signerRepository;
  if (signer !== undefined && signer !== '' && (typeof signer !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(signer))) throw Error('imageVerification.signerRepository must be OWNER/REPOSITORY');
  return { image: String(policy.environment?.image ?? ''), ...(signer ? { signerRepository: signer } : {}) };
}

const whole = (value: unknown, [minimum, maximum]: readonly [number, number], name: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) throw Error(`${name} must be a whole number from ${minimum} to ${maximum}`);
  return value as number;
};
const flag = (value: unknown, name: string): boolean => {
  if (typeof value !== 'boolean') throw Error(`${name} must be true or false`);
  return value;
};
/**
 * How the hub workflow runs: how many issue events may start a job, and what evidence each job keeps. `runHistory` adds the
 * run's journal to that evidence, so the console can open the run after the job's machine is gone.
 */
export interface HubLaunchSettings { trigger: IssueTriggerOptions; evidence: { retentionDays: number; maxBytes: number; runHistory: boolean } }
export function hubLaunchSettings(policy: string): HubLaunchSettings {
  return launchSettings(readHubPolicy(policy));
}

function launchSettings(hubPolicy: Record<string, any>): HubLaunchSettings {
  return {
    // Hub issues are opened, or closed and reopened to retry; a label approves. Anything else is not a request.
    trigger: { startLimits: { maxRunNumber: whole(hubPolicy.limits?.maxWorkflowRunNumber, [1, 100000], 'limits.maxWorkflowRunNumber'),
      maxAttempts: whole(hubPolicy.limits?.maxWorkflowAttempts, [1, 3], 'limits.maxWorkflowAttempts') } },
    evidence: { retentionDays: whole(hubPolicy.artifacts?.retentionDays ?? 7, [1, 30], 'artifacts.retentionDays'),
      maxBytes: whole(hubPolicy.artifacts?.maxBytes ?? 1048576, [1024, 10485760], 'artifacts.maxBytes'), runHistory: flag(hubPolicy.artifacts?.runHistory ?? false, 'artifacts.runHistory') },
  };
}

/** Writes a policy file from the Factory's defaults, so users edit only what they own. */
export function hubPolicy(defaults: Record<string, unknown>): string {
  const policyDocument = { _readme: POLICY_README, ...structuredClone(defaults) } as Record<string, any>;
  policyDocument.github = { additionalRepositories: policyDocument.github?.additionalRepositories ?? [] };
  if (policyDocument.harness) delete policyDocument.harness.apiKeySecret;
  // Limits cover the whole organization, and every hub issue event counts toward the run-number cap.
  policyDocument.limits = { ...(policyDocument.limits ?? {}), maxConcurrent: Math.max(3, policyDocument.limits?.maxConcurrent ?? 1),
    maxWorkflowRunNumber: Math.max(DEFAULT_HUB_RUN_LIMIT, policyDocument.limits?.maxWorkflowRunNumber ?? 0) };
  return JSON.stringify(policyDocument, null, 2) + '\n';
}
/** Hub runs that can start before any admission check; each costs at least one billed runner minute. */
export const DEFAULT_HUB_RUN_LIMIT = 10000;

interface HubPolicyTarget { target: string; telemetry?: FactoryTelemetry }

/** Compile the organization policy for the repository named by one hub issue. */
export function compileHubPolicy(policy: string, manifest: HubManifest, { target, telemetry }: HubPolicyTarget): CompiledFactoryRuntime {
  const policyDocument = readHubPolicy(policy);
  hubImageSettings(policyDocument);
  launchSettings(policyDocument);
  const launchPolicy = requireLaunchPolicy(policyDocument);
  const { name, version, model } = policyDocument.harness ?? {};
  // Omit missing values so the runtime identifies them as missing.
  const declaration = {
    schemaVersion: 2, id: policyDocument.id, revision: policyDocument.revision, instructions: factoryInstructions(policyDocument.instructions),
    harness: { name, version, model },
    environment: runtimeEnvironment(policyDocument.environment ?? {}),
    source: { provider: 'github', repository: target, appId: manifest.app.id, installationId: manifest.app.installationId,
      permissions: { contents: 'write' }, requireAppOwner: true, additionalRepositories: [] },
    launchPolicy,
    limits: runtimeLimits(policyDocument.limits ?? {}),
  };
  return compileFactoryRuntime(JSON.parse(JSON.stringify(declaration)), telemetry);
}

function requireLaunchPolicy(hubPolicy: Record<string, any>) {
  const launch = hubPolicy.launchPolicy ?? {};
  if (!['authorized-author', 'maintainer-approval'].includes(launch.mode)
      || !['write', 'maintain', 'admin'].includes(launch.minimumPermission)) {
    throw Error('A hub policy must require write access or higher to the named repository (authorized-author or maintainer-approval)');
  }
  if ((hubPolicy.github?.additionalRepositories ?? []).length) throw Error('A hub policy cannot grant additional repositories');
  return launch;
}

function factoryInstructions(instructions: unknown): unknown {
  return typeof instructions === 'string' ? `${instructions}\n\n${FACTORY_AGENT_NOTE}` : instructions;
}

function runtimeEnvironment({ provider, image, cpu, memoryMiB, hosting, setup }: Record<string, any>) {
  return { provider: provider === 'openshell' ? 'openshell' : 'docker', image, cpu, memoryMiB, hosting,
    ...(setup === undefined ? {} : { setup }) };
}

function runtimeLimits(limits: Record<string, any>) {
  return { enabled: limits.enabled, maxConcurrent: limits.maxConcurrent, maxRunsPerSubject: limits.maxRunsPerIssue,
    maxRunsPerMonth: limits.maxRunsPerMonth, timeoutMinutes: limits.timeoutMinutes, overheadMinutes: HUB_JOB_OVERHEAD_MINUTES,
    maxModelRequests: limits.maxModelRequests, maxInputTokensPerRequest: limits.maxInputTokensPerRequest,
    maxOutputTokensPerRequest: limits.maxOutputTokensPerRequest, maxModelCostMicrousdPerRun: limits.maxModelCostMicrousdPerRun,
    maxCostMicrousdPerMonth: limits.maxCostMicrousdPerMonth, inputMicrousdPerMillionTokens: limits.inputMicrousdPerMillionTokens,
    outputMicrousdPerMillionTokens: limits.outputMicrousdPerMillionTokens, computeMicrousdPerMinute: limits.runnerMicrousdPerMinute };
}
