// Runs an entry point inside the trusted Linux host container (linux-host/Dockerfile), for Docker Desktop or
// Colima on macOS. The runtime then provisions the worker with the same Docker daemon, exactly as on a Linux host.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { ensureRunJournalDirectory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { containerEnvironment, createProgress, painter, terminalMode } from './terminal-style.mjs';
import { starterRunDirectory } from './starter-telemetry.mjs';

const RUNTIME_PACKAGE = '@intelligent-iterations/ii-agent-runtime';
const starterDirectory = realpathSync(join(import.meta.dirname, '..'));

/** Runs `entryPoint` in the container and returns its exit status. */
export async function runInLinuxHost(entryPoint, runId) {
  const installDirectory = checkedSharedDirectory(findInstallDirectory(), 'The directory holding node_modules');
  const image = await ensureImage();
  removeAbandonedDirectories();
  const temporaryDirectory = mkdtempSync(join(starterDirectory, '.linux-host-tmp-'));
  // Docker mounts parents before children: the install directory stays read-only around the temporary directory.
  const dockerArguments = ['run', '--rm', '--network', 'host', '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW',
    '--volume', '/var/run/docker.sock:/var/run/docker.sock',
    // The container has no terminal: it learns from here whether to style its output and show progress.
    ...containerEnvironment(process.env, { stdout: process.stdout, stderr: process.stderr }),
    '--mount', `${bind(installDirectory)},readonly`, '--mount', bind(temporaryDirectory),
    ...historyMountArguments(),
    '--env', `II_RUNTIME_HOST_RUN_ID=${runId}`,
    '--workdir', starterDirectory, '--env', `TMPDIR=${temporaryDirectory}`,
    // The key is passed by name only, so its value never appears in a command line. It reaches this trusted container
    // and its gateway; the worker is started with an explicit environment that does not include it.
    '--env', 'OPENAI_API_KEY', image, 'node', entryPoint];
  try {
    return spawnSync('docker', dockerArguments, { stdio: 'inherit' }).status ?? 1;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function historyMountArguments() {
  const disabled = ['--env', 'II_RUNTIME_HISTORY_DISABLED=1'];
  if (['1', 'true'].includes(process.env.II_RUNTIME_HISTORY_DISABLED)) return disabled;
  try {
    const directory = starterRunDirectory();
    ensureRunJournalDirectory(directory);
    const shared = checkedSharedDirectory(directory, 'The local run history directory');
    return ['--mount', bind(shared), '--env', `II_RUNTIME_HISTORY_DIR=${shared}`];
  } catch {
    process.emitWarning('Could not mount local run history.', { code: 'RUN_HISTORY_WRITE_FAILED' });
    return disabled;
  }
}

/** The nearest parent of the starter with the runtime installed in node_modules; a link would resolve outside it. */
function findInstallDirectory() {
  for (let directory = starterDirectory; ; directory = dirname(directory)) {
    const installed = join(directory, 'node_modules', RUNTIME_PACKAGE);
    if (existsSync(installed)) {
      if (lstatSync(installed).isSymbolicLink()) throw Error(`${RUNTIME_PACKAGE} is a link to ${realpathSync(installed)}. Install it with npm install so the Linux host can read it.`);
      return directory;
    }
    if (directory === dirname(directory)) throw Error(`${RUNTIME_PACKAGE} is not installed in any parent of ${starterDirectory}. Run npm install first.`);
  }
}

// Docker resolves bind mounts on its own VM, so each directory uses the same path inside and out.
// Docker Desktop and Colima share only your home directory by default; anything else would mount as an empty
// directory created in the VM. Check real paths (for example /tmp is /private/tmp on macOS) before running Docker.
// DOCKER_SHARED_DIRS (colon-separated) lists directories you added to Docker's file sharing yourself.
function checkedSharedDirectory(path, what) {
  const home = realpathSync(homedir());
  const sharedDirectories = (process.env.DOCKER_SHARED_DIRS ?? '').split(':')
    .filter(shared => isAbsolute(shared) && existsSync(shared)).map(shared => realpathSync(shared));
  const real = realpathSync(path);
  if ([home, ...sharedDirectories].some(root => real === root || real.startsWith(root + sep))) return real;
  throw Error(`${what} ${real} is outside your home directory. Docker Desktop and Colima share only your home directory with their VM ` +
    `by default: move it under ${home}, or add its directory to Docker's file sharing and to DOCKER_SHARED_DIRS.`);
}

async function ensureImage() {
  const dockerfileDirectory = join(starterDirectory, 'linux-host');
  const image = `quickstart-linux-host:${createHash('sha256').update(readFileSync(join(dockerfileDirectory, 'Dockerfile'))).digest('hex').slice(0, 12)}`;
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) return image;
  console.log(`Building the Linux host image ${image}. This happens on the first run only.`);
  const mode = terminalMode(process.env, process.stdout);
  const progress = createProgress({ stream: process.stdout, mode, paint: painter(mode.color) });
  // With a live progress line the image id that --quiet prints would land in it, so only then is that output dropped.
  const stdio = mode.live ? ['ignore', 'ignore', 'inherit'] : 'inherit';
  const status = await progress.during('Building the image', () => new Promise(resolve => {
    const build = spawn('docker', ['build', '--quiet', '--tag', image, dockerfileDirectory], { stdio });
    build.on('error', () => resolve(1));
    build.on('close', code => resolve(code ?? 1));
  }));
  if (status !== 0) throw Error('Building the Linux host image failed.');
  return image;
}

// --mount fails on a missing source instead of creating an empty directory in Docker's VM. Fields are CSV-quoted.
function bind(path) {
  const quoted = path.replaceAll('"', '""');
  return `type=bind,"source=${quoted}","target=${quoted}"`;
}

/** A run stopped with Ctrl-C leaves its temporary directory behind. One a day old belongs to no run still going. */
function removeAbandonedDirectories() {
  for (const name of readdirSync(starterDirectory).filter(entry => entry.startsWith('.linux-host-tmp-'))) {
    const directory = join(starterDirectory, name);
    if (Date.now() - lstatSync(directory, { throwIfNoEntry: false })?.mtimeMs > 86_400_000) rmSync(directory, { recursive: true, force: true });
  }
}
