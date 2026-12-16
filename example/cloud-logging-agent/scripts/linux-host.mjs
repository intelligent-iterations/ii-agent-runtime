// Runs a compiled entry point inside the trusted Linux host container (linux-host/Dockerfile),
// for Docker Desktop or Colima on macOS. The runtime then provisions the Codex worker with the
// same Docker daemon, exactly as on a Linux host. Usage: node scripts/linux-host.mjs <entry.js> [args]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { ensureRunJournalDirectory, localRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';

const [entryPoint, ...args] = process.argv.slice(2);
if (!entryPoint) throw Error('Usage: node scripts/linux-host.mjs <entry.js> [args]');
// Docker resolves bind mounts on its own VM, so the project and credential file use the same path inside and out.
// Docker Desktop and Colima share only your home directory by default; anything else would mount as an empty
// directory created in the VM. Check real paths (for example /tmp is /private/tmp on macOS) before running Docker.
// DOCKER_SHARED_DIRS (colon-separated) lists directories you added to Docker's file sharing yourself.
const home = realpathSync(homedir());
const roots = [home, ...(process.env.DOCKER_SHARED_DIRS ?? '').split(':').filter(path => isAbsolute(path) && existsSync(path)).map(path => realpathSync(path))];
const shared = (path, what) => {
  const real = realpathSync(path);
  if (roots.some(root => real === root || real.startsWith(root + sep))) return real;
  console.error(`${what} ${real} is outside your home directory. Docker Desktop and Colima share only your home directory with their VM ` +
    `by default: move it under ${home}, or add its directory to Docker's file sharing and to DOCKER_SHARED_DIRS.`);
  process.exit(1);
};
const projectDirectory = shared(process.cwd(), 'The project directory');
const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (adc && (!isAbsolute(adc) || !existsSync(adc))) {
  console.error('GOOGLE_APPLICATION_CREDENTIALS must be an absolute path to an existing file');
  process.exit(1);
}
const adcSource = adc && shared(adc, 'GOOGLE_APPLICATION_CREDENTIALS');
const telemetryPath = process.env.II_TELEMETRY_FILE;
const telemetryDestination = telemetryPath?.trim() ? resolve(projectDirectory, telemetryPath) : undefined;
const telemetryDirectory = telemetryDestination && shared(dirname(telemetryDestination), 'The telemetry directory');
// The run history the console reads is resolved here, on the Mac: inside the container the home directory differs.
// It is mounted at the same path and named with II_RUNTIME_HISTORY_DIR, so the CLI records each run's journal there.
const historyPath = localRunHistory(join(import.meta.dirname, '..'));
if (historyPath) ensureRunJournalDirectory(historyPath);
const historyDirectory = historyPath && shared(historyPath, 'The run history directory');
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
const image = `cloud-logging-linux-host:${createHash('sha256').update(readFileSync(dockerfile)).digest('hex').slice(0, 12)}`;
const run = (command, argv, options = {}) => execFileSync(command, argv, { stdio: 'inherit', ...options });

run('npm', ['run', 'build']);
try { execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }); }
catch { console.log(`Building ${image} (first run only)...`); run('docker', ['build', '--quiet', '--tag', image, join(projectDirectory, 'linux-host')]); }

// --mount fails on a missing source instead of creating an empty directory in Docker's VM. Fields are CSV-quoted.
const bind = (source, target) => `type=bind,"source=${source.replaceAll('"', '""')}","target=${target.replaceAll('"', '""')}"`;
removeAbandonedDirectories();
// A fresh directory per run: Docker's VM can still see one of the same name as deleted right after the last run removed it.
const tmp = mkdtempSync(join(projectDirectory, '.linux-host-tmp-'));
const docker = ['run', '--rm', '--network', 'host', '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW',
  '--volume', '/var/run/docker.sock:/var/run/docker.sock', '--mount', bind(projectDirectory, projectDirectory), '--workdir', projectDirectory, '--env', `TMPDIR=${tmp}`];
// Docker mounts parents before children, so a linked package that contains the project stays read-only around it.
for (const path of linked) docker.push('--mount', `${bind(path, path)},readonly`);
// Pass secrets by name only, so their values never appear in a command line.
for (const name of ['OPENAI_API_KEY']) if (process.env[name]) docker.push('--env', name);
if (adc) docker.push('--mount', `${bind(adcSource, adc)},readonly`, '--env', 'GOOGLE_APPLICATION_CREDENTIALS');
if (telemetryDirectory) {
  if (!within(telemetryDirectory, projectDirectory) || linked.some(path => within(telemetryDirectory, path)))
    docker.push('--mount', bind(telemetryDirectory, telemetryDirectory));
  docker.push('--env', `II_TELEMETRY_FILE=${join(telemetryDirectory, basename(telemetryDestination))}`);
} else if (telemetryPath !== undefined) docker.push('--env', 'II_TELEMETRY_FILE');
if (historyDirectory) docker.push('--mount', bind(historyDirectory, historyDirectory), '--env', `II_RUNTIME_HISTORY_DIR=${historyDirectory}`);
else docker.push('--env', 'II_RUNTIME_HISTORY_DISABLED=1');
try { run('docker', [...docker, image, 'node', entryPoint, ...args]); }
catch (error) { process.exitCode = typeof error.status === 'number' ? error.status : 1; }
finally { rmSync(tmp, { recursive: true, force: true }); }

/** A run stopped with Ctrl-C leaves its temporary directory behind. One a day old belongs to no run still going. */
function removeAbandonedDirectories() {
  for (const name of readdirSync(projectDirectory).filter(entry => entry.startsWith('.linux-host-tmp-'))) {
    const directory = join(projectDirectory, name);
    if (Date.now() - lstatSync(directory, { throwIfNoEntry: false })?.mtimeMs > 86_400_000) rmSync(directory, { recursive: true, force: true });
  }
}
