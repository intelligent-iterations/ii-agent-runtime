import type { GitHubApi } from '../github/github-api.js';
import { record } from '../github/github-api.js';
import { validateHubManifest } from '../hub/hub-files.js';
import { compileHubPolicy, hubPolicy } from '../hub/hub-policy.js';
import { hubLayout } from '../hub/hub-layout.js';
import type { HubConnection } from './hub-connection.js';
import { checkLimits, editLimits } from './limits-editor.js';
import { ask, confirm, say } from './onboarding-terminal.js';

type Policy = Record<string, any>;
interface PolicySelection {
  policy: Policy;
  write: boolean;
  newPolicy: boolean;
}
interface PolicyInput {
  connection: HubConnection;
  runtime: Policy;
  interactive: boolean;
  workerImage?: string;
  workerImageSigner?: string;
}

const sampleManifest = (connection: HubConnection) => validateHubManifest({ schemaVersion: 2, kind: hubLayout(connection.layout).manifestKind,
  organization: connection.organization, hub: connection.hub, app: { id: connection.app!.id, installationId: connection.app!.installationId } }, hubLayout(connection.layout));
function limitsText(policy: Record<string, any>): string {
  const limits = policy.limits, launch = policy.launchPolicy, dollars = (micro: number) => `$${(micro / 1e6).toFixed(2)}`;
  const who = launch.mode === 'maintainer-approval' ? `issues labeled \`${launch.label}\` by someone with ${launch.minimumPermission} access to the named repository`
    : `the issue author, who needs ${launch.minimumPermission} access to the named repository`;
  return [`- Starts for ${who}.`,
    `- Runs Codex ${policy.harness.version} with ${policy.harness.model} for up to ${limits.timeoutMinutes} minutes on a GitHub-hosted runner, on a task branch; it never pushes a default branch.`,
    `- For the whole organization: at most ${limits.maxConcurrent} at once, ${limits.maxRunsPerMonth} runs and ${dollars(limits.maxCostMicrousdPerMonth)} a month (${dollars(limits.maxModelCostMicrousdPerRun)} of model use per run, ${limits.maxRunsPerIssue} ${limits.maxRunsPerIssue === 1 ? 'run' : 'runs'} per issue).`].join('\n');
}

/** Preserve an existing valid hub policy until onboarding is asked to edit it. */
export async function selectHubPolicy(api: GitHubApi, policySettings: PolicyInput): Promise<PolicySelection> {
  const selected = await loadHubPolicy(api, policySettings);
  if (policySettings.interactive) await chooseLimits(policySettings.connection, selected);
  applyImageSettings(selected, policySettings);
  return selected;
}

async function loadHubPolicy(api: GitHubApi, { connection, runtime, interactive }: PolicyInput): Promise<PolicySelection> {
  const hub = connection.hub!;
  const { policyPath } = hubLayout(connection.layout);
  const existing = await api.request('GET', `/repos/${hub.repository}/contents/${policyPath}?ref=${encodeURIComponent(hub.branch)}`);
  if (existing.status === 404) return { policy: defaultHubPolicy(runtime), write: true, newPolicy: true };
  if (existing.status !== 200) throw Error(`Could not read ${policyPath} from ${hub.repository} (HTTP ${existing.status}).`);

  try {
    const policy = JSON.parse(Buffer.from(String(record(existing.body).content), 'base64').toString('utf8')) as Policy;
    compileHubPolicy(JSON.stringify(policy), sampleManifest(connection), { target: `${connection.organization}/example` });
    checkLimits(policy);
    return { policy, write: false, newPolicy: false };
  } catch (error) {
    const detail = error instanceof Error ? error.message : error;
    if (!interactive) throw Error(`${hub.repository}/${policyPath} is not a valid hub policy: ${detail}`);
    say(`! ${hub.repository}/${policyPath} is not a valid hub policy (${detail}). Set the limits again:`);
    const policy = await editLimits(defaultHubPolicy(runtime), ask, message => say(message));
    return { policy, write: true, newPolicy: false };
  }
}

function defaultHubPolicy(runtime: Policy): Policy {
  return JSON.parse(hubPolicy(runtime)) as Policy;
}

async function chooseLimits(connection: HubConnection, selected: PolicySelection): Promise<void> {
  const { policyPath } = hubLayout(connection.layout);
  const current = selected.write ? '' : ` (current settings in ${connection.hub!.repository}/${policyPath})`;
  say(`\nAgents${current}:\n${limitsText(selected.policy)}`);
  const edit = selected.newPolicy ? !await confirm('Use these limits?', true) : await confirm('Change these limits?', false);
  if (!edit) return;
  selected.policy = await editLimits(selected.policy, ask, message => say(message));
  selected.write = true;
  say(`\nAgents:\n${limitsText(selected.policy)}`);
}

function applyImageSettings(selected: PolicySelection, { workerImage, workerImageSigner }: PolicyInput): void {
  const { policy } = selected;
  if (workerImage) {
    policy.environment = { ...policy.environment, image: workerImage };
    selected.write = true;
  }
  if (workerImageSigner !== undefined) {
    if (workerImageSigner) policy.imageVerification = { signerRepository: workerImageSigner };
    else delete policy.imageVerification;
    selected.write = true;
  }
  if (!policy.environment?.image)
    throw Error('Pass your worker image with --worker-image <image@sha256:digest>. Build it from example/software-factory/worker-image/Dockerfile; see example/software-factory/README.md.');
  const signer = policy.imageVerification?.signerRepository;
  if (signer) say(`✓ The hub will verify that ${String(policy.environment.image).split('@')[0]} was built and signed by ${signer} before using it`);
}
