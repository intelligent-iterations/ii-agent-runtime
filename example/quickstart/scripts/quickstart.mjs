// npm run quickstart: builds the example, then runs it where Docker, OpenTofu and iptables are available.
// On Linux it runs directly. On macOS (Docker Desktop or Colima) it runs inside a trusted Linux host container.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = 'dist/src/cli.js';
const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
// Resolve paths from the example folder so the command works from any current directory.
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
try {
  run('npm', ['run', '--silent', 'build']);
  if (process.platform === 'linux') run('node', [entry]);
  else run('node', ['scripts/linux-host.mjs', entry]);
} catch (error) {
  process.exitCode = typeof error.status === 'number' ? error.status : 1;
}
