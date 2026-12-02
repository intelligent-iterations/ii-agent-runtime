import { type Stats, constants, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * Where this machine keeps an organization's onboarding records: `~/.config/software-factory/<org>`. A machine that
 * onboarded under the product's earlier name keeps using `~/.config/agent-factory/<org>` in place, so an existing hub
 * resumes from its own records. Nothing there is moved, rewritten or deleted.
 */
export function connectionDirectory(home: string, organization: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(organization)) throw Error('Invalid organization');
  const current = join(home, '.config', 'software-factory', organization);
  const earlier = join(home, '.config', 'agent-factory', organization);
  return !existsSync(current) && existsSync(earlier) ? earlier : current;
}

export function recoverConnectionLock(directory: string): void {
  const root = resolve(directory);
  requirePrivateDirectory(root, 'Unsafe connection directory');
  const path = join(root, 'onboarding.lock');
  const stat = readLockStat(path);
  if (!stat) return;
  const bytes = readFileSync(path, 'utf8');
  const pid = verifiedLockPid(bytes);
  if (!processIsGone(pid)) throw Error(`Onboarding lock owner (process ${pid}) may still be alive; recovery refused`);
  const current = lstatSync(path);
  if (current.ino !== stat.ino || current.dev !== stat.dev || readFileSync(path, 'utf8') !== bytes) {
    throw Error('Connection lock changed during recovery');
  }
  unlinkSync(path);
}

function requirePrivateDirectory(root: string, message: string): void {
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || realpathSync(root) !== root) {
    throw Error(message);
  }
}

function readLockStat(path: string) {
  try {
    const stat = lstatSync(path);
    if (!isPrivateFile(stat, 4096)) throw Error('Unsafe connection lock');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function isPrivateFile(stat: Stats, limit: number): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() &&
    stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= limit;
}

function verifiedLockPid(bytes: string): number {
  let record: { schemaVersion?: number; owner?: string; pid?: number; host?: string };
  try {
    record = JSON.parse(bytes);
  } catch {
    throw Error('Legacy or incomplete lock requires operator reconciliation');
  }
  if (record.schemaVersion !== 1 || record.host !== hostname() || !Number.isSafeInteger(record.pid) || record.pid! < 1 ||
    !/^[a-f0-9-]{36}$/.test(record.owner ?? '')) throw Error('Unverified lock identity');
  return record.pid!;
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export interface FactoryConnection {
  schemaVersion: 1;
  organization: string;
  repositories: Array<{ name: string; id: number }>;
  /** Chosen after installation, when the destination repositories are known. */
  secretScope?: 'organization' | 'repository';
  phase: 'preflight' | 'creation-started' | 'app-created' | 'credentials-stored' | 'connected';
  appId?: number;
  appSlug?: string;
  privateKeySecret?: string;
  installationId?: number;
}
function data(connection: FactoryConnection): FactoryConnection {
  validateDestinations(connection);
  validateAppRecord(connection);
  // Copy only fields in the durable record.
  const { schemaVersion, organization, repositories, secretScope, phase, appId, appSlug, privateKeySecret, installationId } = connection;
  return {
    schemaVersion, organization, repositories: repositories.map(repo => ({ name: repo.name, id: repo.id })),
    ...(secretScope === undefined ? {} : { secretScope }), phase,
    ...(appId === undefined ? {} : { appId }), ...(appSlug === undefined ? {} : { appSlug }),
    ...(privateKeySecret === undefined ? {} : { privateKeySecret }),
    ...(installationId === undefined ? {} : { installationId }),
  };
}

function validateDestinations(connection: FactoryConnection): void {
  const { schemaVersion, organization, phase, secretScope } = connection;
  if (schemaVersion !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(organization) ||
    !['preflight', 'creation-started', 'app-created', 'credentials-stored', 'connected'].includes(phase) ||
    (secretScope !== undefined && !['organization', 'repository'].includes(secretScope))
  ) throw Error('Invalid connection record');
  validateDestinationRepositories(connection);
}

function validateDestinationRepositories({ organization, phase, secretScope, repositories }: FactoryConnection): void {
  if (!Array.isArray(repositories) || repositories.length > 100) throw Error('Invalid connection record');
  // Destinations come from the App installation and are required once credentials are stored.
  if (['credentials-stored', 'connected'].includes(phase) && (secretScope === undefined || !repositories.length)) {
    throw Error('Invalid connection record');
  }
  const wrongOwner = (name: string) => name.split('/')[0]!.toLowerCase() !== organization.toLowerCase();
  if (repositories.some(repo => !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repo.name) ||
    wrongOwner(repo.name) || !Number.isSafeInteger(repo.id) || repo.id < 1)) throw Error('Invalid connection record');
}

function validateAppRecord({ phase, appId, appSlug, privateKeySecret, installationId }: FactoryConnection): void {
  if (!['preflight', 'creation-started'].includes(phase) && (!isPositiveId(appId) ||
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(appSlug ?? '') || !/^[A-Z_][A-Z0-9_]{0,99}$/.test(privateKeySecret ?? ''))) {
    throw Error('Incomplete App record');
  }
  if (phase === 'connected' && !isPositiveId(installationId)) {
    throw Error('Incomplete installation record');
  }
}

function isPositiveId(id: unknown): boolean {
  return Number.isSafeInteger(id) && (id as number) >= 1;
}

function createPrivateFile(path: string): number {
  return openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}

function writeAndClose(descriptor: number, content: string): void {
  try {
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function acquireLock(root: string, path: string): number {
  try {
    return createPrivateFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  try {
    recoverConnectionLock(root);
  } catch (reason) {
    const message = (reason as Error).message;
    const pid = /process (\d+)/.exec(message)?.[1];
    throw Error(pid
      ? `Another Software Factory onboarding for this organization is still running (process ${pid}). Finish it or stop it with Ctrl+C in its terminal; a run paused with Ctrl+Z still counts, so resume it with fg first. Then rerun.`
      : `An earlier onboarding left ${path} and it cannot be verified (${message}). Make sure no onboarding is running, delete that file, then rerun.`);
  }
  return createPrivateFile(path);
}

export function openConnectionStore(directory: string) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  requirePrivateDirectory(root, 'Connection directory must be private, owned, and canonical');
  const lockPath = join(root, 'onboarding.lock');
  const owner = randomUUID();
  const lockRecord = JSON.stringify({ schemaVersion: 1, owner, pid: process.pid, host: hostname() });
  writeAndClose(acquireLock(root, lockPath), lockRecord);
  const path = join(root, 'connection.json');
  return {
    /** The locked, private directory; other records for this organization live beside connection.json. */
    directory: root,
    load(): FactoryConnection | undefined {
      if (!existsSync(path)) return undefined;
      const stat = lstatSync(path);
      if (!isPrivateFile(stat, 32768)) throw Error('Unsafe connection record');
      return data(JSON.parse(readFileSync(path, 'utf8')));
    },
    save(connection: FactoryConnection): void {
      const serialized = JSON.stringify(data(connection), null, 2) + '\n';
      const temporary = join(root, `connection-${owner}.pending`);
      const descriptor = createPrivateFile(temporary);
      writeAndClose(descriptor, serialized);
      renameSync(temporary, path);
    },
    /** Forget an interrupted connection after the caller has resolved its GitHub side. */
    reset(): void {
      if (existsSync(path)) unlinkSync(path);
    },
    close(): void {
      if (readFileSync(lockPath, 'utf8') !== lockRecord) throw Error('Connection lock ownership changed');
      unlinkSync(lockPath);
    },
  };
}
