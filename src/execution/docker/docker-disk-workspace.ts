import { attestRetainedResources, readOwnedJson, verifyRetainedModule } from './docker-retained-state.js';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessRequest } from '../host-process/trusted-process.js';

const helperProgram = `set -eu
operation="$1"; owner="$2"; size="$3"
file=/storage/workspace.ext4
for index in $(seq 0 255); do
  test -e "/dev/loop$index" || mknod "/dev/loop$index" b 7 "$index"
done
associated() { losetup --associated "$file" --noheadings --output NAME; }
case "$operation" in
 create)
  test ! -e /storage/.owner
  (set -C; printf '%s' "$owner" > /storage/.owner)
  test ! -e "$file"
  truncate -s "$size" "$file"
  mkfs.ext4 -q -F -m 0 "$file" >&2
  device=$(losetup --find --show --nooverlap "$file")
  test "$(blockdev --getsize64 "$device")" = "$size"
  mkdir /tmp/workspace
  mounted=0
  trap 'if [ "$mounted" = 1 ]; then umount /tmp/workspace; fi' EXIT
  mount -t ext4 -o nosuid,nodev "$device" /tmp/workspace
  mounted=1
  chmod 0700 /tmp/workspace
  chown 10001:10001 /tmp/workspace
  umount /tmp/workspace
  mounted=0
  printf '{"device":"%s","sizeBytes":%s}\\n' "$device" "$size"
  ;;
 remove)
  if test -e /storage/.owner; then
   test "$(cat /storage/.owner)" = "$owner"
   if test -e "$file"; then
    for device in $(associated); do
     case "$device" in /dev/loop[0-9]*) ;; *) exit 1 ;; esac
     losetup --detach "$device"
    done
    test -z "$(associated)"
   fi
  else
   test -z "$(ls -A /storage)"
  fi
  ;;
 *) exit 2 ;;
esac
`;

interface DiskWorkspaceOptions {
  owner: string;
  directory: string;
  image: string;
  resume?: boolean;
  diskGiB: number;
  environment: Record<string, string>;
  execute(request: ProcessRequest, cleanup: boolean): Promise<string>;
}

type DiskOperation = 'create' | 'remove';
interface WorkspaceDevice { device: string; sizeBytes: number }
interface HelperContainer { id: string; running: boolean }

const initVolume = ['init', '-backend=false', '-input=false', '-lockfile=readonly', '-no-color'];

/** A bounded ext4 filesystem with an IaC-owned backing volume. */
export function dockerDiskWorkspace(workspaceOptions: DiskWorkspaceOptions) {
  if (!validDiskBinding(workspaceOptions)) throw Error('Invalid disk workspace binding');
  const disk = new DiskWorkspace(workspaceOptions);
  return { create: () => disk.create(), close: () => disk.close() };
}

function validDiskBinding({ owner, image, diskGiB }: DiskWorkspaceOptions): boolean {
  return /^[a-f0-9]{32}$/.test(owner) && /^[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image)
    && Number.isInteger(diskGiB) && diskGiB >= 1 && diskGiB <= 80;
}

class DiskWorkspace {
  private readonly directory: string;
  private readonly sizeBytes: number;
  private created = false;
  private initialized = false;
  private applied = false;
  private closed = false;
  private volume: string | undefined;

  constructor(private readonly options: DiskWorkspaceOptions) {
    this.directory = join(options.directory, 'disk');
    this.sizeBytes = options.diskGiB * 1_073_741_824;
    if (options.resume) this.restore();
  }

  async create(): Promise<WorkspaceDevice> {
    if (this.created || this.closed) throw Error('Disk workspace already used');
    this.stageModule();
    await this.run('tofu', [...initVolume]);
    this.initialized = true;
    this.applied = true;
    await this.run('tofu', ['apply', '-auto-approve', '-input=false', '-no-color']);
    const output = JSON.parse(await this.run('tofu', ['output', '-json']));
    this.volume = output.volume_name?.value;
    if (this.volume !== this.expectedVolume()) throw Error('Disk volume output mismatch');
    await this.inspectVolume(false);
    const workspaceDevice = JSON.parse(await this.helper('create', false));
    if (!/^\/dev\/loop[0-9]+$/.test(workspaceDevice.device) || workspaceDevice.sizeBytes !== this.sizeBytes) throw Error('Disk workspace output mismatch');
    writeFileSync(join(this.directory, 'workspace.json'), JSON.stringify(workspaceDevice), { mode: 0o600, flag: 'wx' });
    return workspaceDevice;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.created) {
      this.closed = true;
      return;
    }
    this.assertOwned();
    if (this.options.resume) await this.attestRecovery();
    if (this.applied) await this.releaseBackingDevice();
    if (this.initialized) await this.run('tofu', ['destroy', '-auto-approve', '-input=false', '-no-color'], true);
    await this.assertVolumeAbsent();
    this.assertOwned();
    rmSync(this.directory, { recursive: true });
    this.closed = true;
  }

  private restore(): void {
    verifyRetainedModule(this.directory, 'docker-workspace', this.options.owner);
    const variables = readOwnedJson(this.directory, 'runtime.auto.tfvars.json');
    if (Object.keys(variables).join(',') !== 'owner' || variables.owner !== this.options.owner)
      throw Error('Retained disk binding changed');
    this.created = true;
    this.initialized = true;
    this.applied = true;
  }

  private stageModule(): void {
    mkdirSync(this.directory, { mode: 0o700 });
    this.created = true;
    writeFileSync(join(this.directory, '.owner'), this.options.owner, { mode: 0o600, flag: 'wx' });
    const module = fileURLToPath(new URL('../../../modules/docker-workspace/', import.meta.url));
    for (const file of ['main.tf', '.terraform.lock.hcl']) {
      const path = join(this.directory, file);
      copyFileSync(join(module, file), path);
      chmodSync(path, 0o600);
    }
    writeFileSync(join(this.directory, 'runtime.auto.tfvars.json'), JSON.stringify({ owner: this.options.owner }),
      { mode: 0o600, flag: 'wx' });
  }

  private run(command: string, args: string[], cleanup = false): Promise<string> {
    return this.options.execute({ command, args, cwd: this.directory, env: this.options.environment,
      timeoutMs: 120_000, maxOutputBytes: 1_048_576 }, cleanup);
  }

  private assertOwned(): void {
    if (realpathSync(this.directory) !== this.directory || readFileSync(join(this.directory, '.owner'), 'utf8') !== this.options.owner)
      throw Error('Disk workspace ownership changed');
  }

  private expectedVolume(): string {
    return `agent-runtime-disk-${this.options.owner}`;
  }

  private async inspectVolume(cleanup: boolean): Promise<void> {
    const volumes = JSON.parse(await this.run('docker', ['volume', 'inspect', this.volume!], cleanup));
    const value = volumes[0];
    if (volumes.length !== 1 || value.Name !== this.volume || value.Labels?.['agent-runtime.owner'] !== this.options.owner || value.Driver !== 'local')
      throw Error('Disk volume ownership changed');
  }

  private helperName(operation: DiskOperation): string {
    const name = `ii-disk-${this.options.owner}`;
    return operation === 'create' ? name : name + '-cleanup';
  }

  private helperArguments(operation: DiskOperation): string[] {
    return ['-c', helperProgram, 'disk', operation, this.options.owner, String(this.sizeBytes)];
  }

  private async inspectHelper(operation: DiskOperation): Promise<HelperContainer | undefined> {
    const ids = (await this.run('docker', ['ps', '--all', '--quiet', '--filter', `name=^/${this.helperName(operation)}$`], true)).trim();
    if (!ids) return;
    if (!/^[a-f0-9]{12,64}$/.test(ids)) throw Error('Disk helper identity unconfirmed');
    const values = JSON.parse(await this.run('docker', ['inspect', ids], true));
    const helper = values[0];
    if (values.length !== 1 || !this.matchesHelper(helper.Config, operation) || !hasStorageMount(helper.Mounts, this.volume))
      throw Error('Disk helper ownership changed');
    return { id: ids, running: helper.State?.Running === true };
  }

  private matchesHelper(containerConfig: any, operation: DiskOperation): boolean {
    return containerConfig?.Labels?.['agent-runtime.owner'] === this.options.owner && containerConfig.Image === this.options.image
      && JSON.stringify(containerConfig.Cmd) === JSON.stringify(this.helperArguments(operation))
      && JSON.stringify(containerConfig.Entrypoint) === JSON.stringify(['/bin/sh']);
  }

  private async helper(operation: DiskOperation, cleanup: boolean): Promise<string> {
    if (operation === 'remove') {
      const existing = await this.inspectHelper(operation);
      if (existing) {
        await this.stopHelper(existing);
        return this.run('docker', ['start', '--attach', existing.id], true);
      }
    }
    return this.run('docker', [
      'run', '--name', this.helperName(operation), '--label', `agent-runtime.owner=${this.options.owner}`,
      '--cpus', '0.25', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '32',
      '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'SYS_ADMIN', '--cap-add', 'MKNOD', '--cap-add', 'CHOWN',
      '--security-opt', 'apparmor=unconfined', '--security-opt', 'no-new-privileges:true',
      '--device', '/dev/loop-control:/dev/loop-control', '--device-cgroup-rule', 'b 7:* rwm',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m', '--mount', `type=volume,source=${this.volume},target=/storage`,
      '--entrypoint', '/bin/sh', this.options.image, ...this.helperArguments(operation),
    ], cleanup);
  }

  private async attestRecovery(): Promise<void> {
    await attestRetainedResources({ directory: this.directory, owner: this.options.owner, module: 'docker-workspace',
      run: args => this.run('docker', args, true) });
    await this.run('tofu', [...initVolume], true);
  }

  private async releaseBackingDevice(): Promise<void> {
    // A lost apply reply can still have created the uniquely named volume.
    const volume = this.volume ??= this.expectedVolume();
    const actual = (await this.run('docker', ['volume', 'ls', '--quiet', '--filter', `name=^${volume}$`], true)).trim();
    if (!actual) return;
    if (actual !== volume) throw Error('Disk volume identity unconfirmed');
    await this.inspectVolume(true);
    await this.stopHelper(await this.inspectHelper('create'));
    // Keep references to storage until the cleanup helper confirms loop detachment.
    await this.helper('remove', true);
    for (const operation of ['create', 'remove'] as const) await this.removeHelper(operation);
  }

  private async stopHelper(container: HelperContainer | undefined): Promise<void> {
    if (container?.running) await this.run('docker', ['stop', '--time', '0', container.id], true);
  }

  private async removeHelper(operation: DiskOperation): Promise<void> {
    const container = await this.inspectHelper(operation);
    if (container?.running) throw Error('Disk helper cleanup unconfirmed');
    if (container) await this.run('docker', ['rm', container.id], true);
  }

  private async assertVolumeAbsent(): Promise<void> {
    const volumes = await this.run('docker', ['volume', 'ls', '--quiet', '--filter', `label=agent-runtime.owner=${this.options.owner}`], true);
    if (volumes.trim()) throw Error('Disk workspace cleanup unconfirmed');
  }
}

function hasStorageMount(mounts: { Type?: string; Name?: string; Destination?: string }[] | undefined, volume: string | undefined): boolean {
  return !!mounts?.some(mount => mount.Type === 'volume' && mount.Name === volume && mount.Destination === '/storage');
}
