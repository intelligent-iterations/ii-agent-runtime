import { existsSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, digest } from '../../configuration/runtime-configuration.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';
import { openTofuWorker } from './docker-worker-provisioning.js';
import { dockerDaemonIdentity, privateDirectory, readOwnedJson, retainOwnedJson, validateDockerReference,
  type DockerTargetCheckpoint, type DockerTargetReference } from './docker-retained-state.js';

interface RecoveryOptions {
  /** Host directory originally passed to the Docker target that produced this checkpoint. */
  parent: string;
  state: DockerTargetCheckpoint;
  expected: { configurationDigest: string; namespacePolicyImage?: string; workspaceHelperImage?: string };
  executablePath: string;
  process?: ProcessRunner;
  checkpoint?(value: DockerTargetCheckpoint): Promise<void>;
}
interface RetainedRun {
  phase: DockerTargetCheckpoint['phase'];
  reference: DockerTargetReference;
  work: string;
  execute: ProcessRunner;
}

const PROOF_FILE = '.cleanup-proof.json';

/** Reconcile teardown of one retained run. This never provisions or resumes an agent. */
export async function recoverDockerTarget(recoveryOptions: RecoveryOptions): Promise<void> {
  const run = await trustedRetainedRun(recoveryOptions);
  if (!existsSync(run.work)) {
    if (run.phase === 'provisioning') throw Error('Retained worker state is missing; cleanup is unconfirmed');
    await assertWorkerAbsent(run, recoveryOptions);
    await recoveryOptions.checkpoint?.({ phase: 'cleaned', reference: run.reference });
    return;
  }
  privateDirectory(run.work, run.reference.owner);
  await reconcileRetainedWorker(run, recoveryOptions.executablePath);
  await assertWorkerAbsent(run, recoveryOptions);
  await confirmCleanup(run, recoveryOptions.checkpoint);
}

async function trustedRetainedRun(recoveryOptions: RecoveryOptions): Promise<RetainedRun> {
  const state = JSON.parse(canonicalJson(recoveryOptions.state)) as DockerTargetCheckpoint;
  if (Object.keys(state).sort().join(',') !== 'phase,reference' || !['preparing', 'provisioning', 'cleaned'].includes(state.phase))
    throw Error('Invalid retained cleanup phase');
  const reference = validateDockerReference(state.reference, recoveryOptions.expected);
  privateDirectory(recoveryOptions.parent);
  const execute = recoveryOptions.process ?? runTrustedProcess;
  const deadlineMs = Date.now() + 360_000;
  const daemonId = await dockerDaemonIdentity(execute, { directory: recoveryOptions.parent, executablePath: recoveryOptions.executablePath });
  if (daemonId !== reference.daemonId) throw Error('Cleanup is bound to another Docker daemon');
  return { phase: state.phase, reference, work: join(recoveryOptions.parent, `agent-runtime-${reference.owner}`),
    execute: cleanupProcess(execute, deadlineMs) };
}

function cleanupProcess(execute: ProcessRunner, deadlineMs: number): ProcessRunner {
  // One fixed budget for cleanup, independent of the failed run's signal.
  return request => {
    const timeoutMs = Math.min(request.timeoutMs, deadlineMs - Date.now());
    if (timeoutMs < 1) throw Error('Retained cleanup deadline expired');
    return execute({ ...request, timeoutMs });
  };
}

async function assertWorkerAbsent({ reference, execute }: RetainedRun, { parent: parentDirectory, executablePath }: RecoveryOptions): Promise<void> {
  for (const args of [['ps', '--all', '--quiet'], ['network', 'ls', '--quiet'], ['volume', 'ls', '--quiet']]) {
    const output = await execute({ command: 'docker', args: [...args, '--filter', `label=agent-runtime.owner=${reference.owner}`],
      cwd: parentDirectory, env: { PATH: executablePath, HOME: parentDirectory }, timeoutMs: 30_000, maxOutputBytes: 1_048_576 });
    if (output.trim()) throw Error('Retained worker absence unconfirmed');
  }
}

async function reconcileRetainedWorker({ work, reference, phase, execute }: RetainedRun, executablePath: string): Promise<void> {
  if (existsSync(join(work, PROOF_FILE))) {
    verifyCleanupProof(work, reference);
    return;
  }
  if (existsSync(join(work, `worker-${reference.owner}`))) {
    // The provisioner checks the saved module, state and live ownership before teardown.
    const provisioner = openTofuWorker({ parent: work, owner: reference.owner, resume: reference.resources,
      executablePath, process: execute,
      ...(reference.namespacePolicyImage ? { namespacePolicyImage: reference.namespacePolicyImage } : {}),
      ...(reference.workspaceHelperImage ? { workspaceHelperImage: reference.workspaceHelperImage } : {}) });
    await provisioner.close();
  } else if (phase !== 'preparing') {
    throw Error('Retained worker state is incomplete; cleanup is unconfirmed');
  }
}

function verifyCleanupProof(work: string, reference: DockerTargetReference): void {
  const proof = readOwnedJson(work, PROOF_FILE);
  if (proof.schemaVersion !== 1 || proof.owner !== reference.owner || proof.referenceDigest !== digest(canonicalJson(reference)))
    throw Error('Retained cleanup proof changed');
}

async function confirmCleanup({ work, reference }: RetainedRun, checkpoint: RecoveryOptions['checkpoint']): Promise<void> {
  retainOwnedJson(work, PROOF_FILE, { schemaVersion: 1, owner: reference.owner, referenceDigest: digest(canonicalJson(reference)) });
  await checkpoint?.({ phase: 'cleaned', reference });
  privateDirectory(work, reference.owner);
  if (readdirSync(work).some(name => !['.owner', PROOF_FILE].includes(name))) throw Error('Retained directory cleanup unconfirmed');
  unlinkSync(join(work, PROOF_FILE));
  unlinkSync(join(work, '.owner'));
  rmdirSync(work);
}
