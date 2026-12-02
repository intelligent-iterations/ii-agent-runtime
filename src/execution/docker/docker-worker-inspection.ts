import type { WorkerResources } from '../execution-target.js';
import type { ProvisionedWorker } from './docker-worker-provisioning.js';

type Inspection = Record<string, any>;
type Mount = { Type?: string; Destination?: string; Name?: string; RW?: boolean };
interface ExpectedIsolation { config: WorkerResources; workspaceDevice?: string; namespaceProfile?: string }

/** Validate the provider's live container against the requested isolation before exposing it. */
export function verifyWorkerInspection(values: Inspection[], worker: ProvisionedWorker, expected: ExpectedIsolation): void {
  const container = values[0];
  if (values.length !== 1 || !checkedContainer(container, worker, expected.config)
      || !hostIsolation(container.HostConfig, expected) || !workerMounts(container, worker.owner, expected.workspaceDevice !== undefined))
    throw Error('Worker isolation verification failed');
}

function checkedContainer(container: Inspection | undefined, worker: ProvisionedWorker, workerResources: WorkerResources): container is Inspection {
  return container?.Id === worker.containerId && expectedLabels(container.Config?.Labels, worker.owner, workerResources.configurationDigest)
    && container.State?.Running === true && container.Config?.User === '10001:10001';
}

function expectedLabels(labels: Record<string, string> | undefined, owner: string, configurationDigest: string): boolean {
  return labels?.['agent-runtime.owner'] === owner && labels['agent-runtime.configuration'] === configurationDigest.slice(7);
}

function hostIsolation(host: Inspection | undefined, expected: ExpectedIsolation): boolean {
  return !!host && host.NetworkMode === 'none' && host.ReadonlyRootfs === true && host.Privileged === false
    && resourceLimits(host, expected.config) && dropsCapabilities(host)
    && securityOptions(host.SecurityOpt, expected.namespaceProfile);
}

function dropsCapabilities(host: Inspection): boolean {
  return host.CapDrop?.includes('ALL') === true && (host.CapAdd?.length ?? 0) === 0;
}

function resourceLimits(host: Inspection, resources: WorkerResources): boolean {
  const memory = resources.memoryMiB * 1_048_576;
  return host.Memory === memory && host.MemorySwap === memory && host.NanoCpus === resources.cpu * 1_000_000_000;
}

function securityOptions(options: string[] | undefined, namespaceProfile: string | undefined): boolean {
  const expected = ['no-new-privileges:true'];
  if (namespaceProfile !== undefined) expected.push(`apparmor=${namespaceProfile}`, 'seccomp=unconfined');
  return JSON.stringify([...(options ?? [])].sort()) === JSON.stringify(expected.sort());
}

function workerMounts(container: Inspection, owner: string, disk: boolean): boolean {
  const mounts = container.Mounts as Mount[];
  if (!Array.isArray(mounts) || !mounts.every(mount => allowedMount(mount, owner, disk))) return false;
  const tmpfs = container.HostConfig?.Tmpfs;
  const workspace = disk ? mounts.some(workspaceVolume) : mountOptions(tmpfs?.['/workspace'], ['rw', 'exec', 'nosuid', 'nodev']);
  return workspace && mountOptions(tmpfs?.['/tmp'], ['rw', 'noexec', 'nosuid', 'nodev']);
}

function allowedMount(mount: Mount, owner: string, disk: boolean): boolean {
  return mount.Type === 'tmpfs' || (disk && workspaceVolume(mount) && mount.Name === `agent-runtime-workspace-${owner}` && mount.RW === true);
}

function workspaceVolume({ Type, Destination }: Mount): boolean {
  return Type === 'volume' && Destination === '/workspace';
}

function mountOptions(mount: unknown, required: string[]): boolean {
  return typeof mount === 'string' && required.every(option => mount.split(',').includes(option));
}
