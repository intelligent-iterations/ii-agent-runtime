// Runs a compiled entry point inside the trusted Linux host container (linux-host/Dockerfile),
// for Docker Desktop or Colima on macOS. The runtime then provisions the worker with the
// same Docker daemon, exactly as on a Linux host. Usage: node scripts/linux-host.mjs <entry.js> [args]
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { ensureRunJournalDirectory, localRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
// Built by npm run quickstart before this script runs, like the entry point it starts.
import { containerEnvironment, createProgress, painter, terminalMode } from '../dist/src/terminal-style.js';

const [entryPoint, ...args] = process.argv.slice(2);
if (!entryPoint) throw Error('Usage: node scripts/linux-host.mjs <entry.js> [args]');
// Docker resolves bind mounts on its own VM, so the project uses the same path inside and out.
// Docker Desktop and Colima share only your home directory by default; anything else would mount as an empty
// directory created in the VM. Check real paths (for example /tmp is /private/tmp on macOS) before running Docker.
// DOCKER_SHARED_DIRS (colon-separated) lists directories you added to Docker's file sharing yourself.
const home = realpathSync(homedir());
const roots = [home, ...(process.env.DOCKER_SHARED_DIRS ?? '').split(':').filter(path => isAbsolute(path) && existsSync(path)).map(path => realpathSync(path))];
const isShared = real => roots.some(root => real === root || real.startsWith(root + sep));
const shared = (path, what) => {
  const real = realpathSync(path);
  if (isShared(real)) return real;
  console.error(`${what} ${real} is outside your home directory. Docker Desktop and Colima share only your home directory with their VM ` +
    `by default: move it under ${home}, or add its directory to Docker's file sharing and to DOCKER_SHARED_DIRS.`);
  process.exit(1);
};
const projectDirectory = shared(process.cwd(), 'The project directory');
// A dependency installed as a link (the runtime is "file:../.." inside its own repository) resolves outside the
// project directory. Mount each linked package's real path read-only at the same path so Node resolves it there too.
const modules = join(projectDirectory, 'node_modules');
const packages = existsSync(modules) ? readdirSync(modules).filter(name => !name.startsWith('.'))
  .flatMap(name => name.startsWith('@') ? readdirSync(join(modules, name)).map(child => join(name, child)) : [name]) : [];
const within = (path, root) => path === root || path.startsWith(root + sep);
const linked = [...new Set(packages.filter(name => lstatSync(join(modules, name)).isSymbolicLink())
  .map(name => shared(join(modules, name), `The linked dependency ${name} at`)))]
  .filter((path, _, all) => !within(path, projectDirectory) && !all.some(other => other !== path && within(path, other)));
const dockerfile = join(projectDirectory, 'linux-host', 'Dockerfile');
const image = `quickstart-linux-host:${createHash('sha256').update(readFileSync(dockerfile)).digest('hex').slice(0, 12)}`;
const run = (command, argv, options = {}) => execFileSync(command, argv, { stdio: 'inherit', ...options });

try { execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }); }
catch {
  console.log(`Building the Linux host image ${image}. This happens on the first run only.`);
  const mode = terminalMode(process.env, process.stdout);
  const progress = createProgress({ stream: process.stdout, mode, paint: painter(mode.color) });
  // With a live progress line the image id that --quiet prints would land in it, so only then is that output dropped.
  const stdio = mode.live ? ['ignore', 'ignore', 'inherit'] : 'inherit';
  const status = await progress.during('Building the image', () => new Promise(resolve => {
    const build = spawn('docker', ['build', '--quiet', '--tag', image, join(projectDirectory, 'linux-host')], { stdio });
    build.on('error', () => resolve(1));
    build.on('close', code => resolve(code ?? 1));
  }));
  if (status !== 0) { console.error('Building the Linux host image failed.'); process.exit(1); }
}

// --mount fails on a missing source instead of creating an empty directory in Docker's VM. Fields are CSV-quoted.
const bind = (source, target) => `type=bind,"source=${source.replaceAll('"', '""')}","target=${target.replaceAll('"', '""')}"`;
removeAbandonedDirectories();
// A fresh directory per run: Docker's VM can still see one of the same name as deleted right after the last run removed it.
const tmp = mkdtempSync(join(projectDirectory, '.linux-host-tmp-'));
const docker = ['run', '--rm', '--network', 'host', '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW',
  '--volume', '/var/run/docker.sock:/var/run/docker.sock',
  // The container has no terminal: it learns from here whether to style its output and show progress.
  ...containerEnvironment(process.env, { stdout: process.stdout, stderr: process.stderr }), '--mount', bind(projectDirectory, projectDirectory), '--workdir', projectDirectory, '--env', `TMPDIR=${tmp}`];
// Docker mounts parents before children, so a linked package that contains the project stays read-only around it.
for (const path of linked) docker.push('--mount', `${bind(path, path)},readonly`);
docker.push(...historyArguments());
try { run('docker', [...docker, image, 'node', entryPoint, ...args]); }
catch (error) { process.exitCode = typeof error.status === 'number' ? error.status : 1; }
finally { rmSync(tmp, { recursive: true, force: true }); }

// The run history stays on this machine, where the console reads it: the container writes to it at the same path.
// II_RUNTIME_HISTORY_DISABLED=1 or a history directory Docker cannot share means the run keeps none.
function historyArguments() {
  const disabled = ['--env', 'II_RUNTIME_HISTORY_DISABLED=1'];
  try {
    const directory = localRunHistory(projectDirectory);
    if (!directory) return disabled;
    ensureRunJournalDirectory(directory);
    const real = realpathSync(directory);
    if (!isShared(real)) throw Error('The run history directory is not shared with Docker');
    return ['--mount', bind(real, real), '--env', `II_RUNTIME_HISTORY_DIR=${real}`];
  } catch {
    process.emitWarning('Could not mount local run history.', { code: 'RUN_HISTORY_WRITE_FAILED' });
    return disabled;
  }
}

/** A run stopped with Ctrl-C leaves its temporary directory behind. One a day old belongs to no run still going. */
function removeAbandonedDirectories() {
  for (const name of readdirSync(projectDirectory).filter(entry => entry.startsWith('.linux-host-tmp-'))) {
    const directory = join(projectDirectory, name);
    if (Date.now() - lstatSync(directory, { throwIfNoEntry: false })?.mtimeMs > 86_400_000) rmSync(directory, { recursive: true, force: true });
  }
}
