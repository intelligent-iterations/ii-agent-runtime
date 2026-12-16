// node run.mjs: runs the runtime defined in runtime.mjs.
// On Linux it runs directly. On macOS (Docker Desktop or Colima) it runs again inside a trusted Linux host container.
import { fileURLToPath } from 'node:url';
import { runInLinuxHost } from './support/linux-host.mjs';
import { createProgress, painter, styleText, terminalMode } from './support/terminal-style.mjs';

// Styling and the live progress line only in a terminal. The same decision reaches the Linux host container (support/linux-host.mjs).
const stdoutMode = terminalMode(process.env, process.stdout);
const paint = painter(stdoutMode.color);
const report = line => console.log(styleText(line, paint));

try {
  if (process.platform === 'linux') await runHere();
  else process.exitCode = await runInLinuxHost(fileURLToPath(import.meta.url));
} catch (error) {
  console.error(painter(terminalMode(process.env, process.stderr).color).boldRed(`Quickstart failed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
}

async function runHere() {
  const { localRunHistory, runTelemetry, withRunTelemetry } = await import('@intelligent-iterations/ii-agent-runtime/runtime');
  const { runtime } = await import('./runtime.mjs');
  const { runQuickstart } = await import('./support/worker-run.mjs');
  const { worker, tool } = runtime;
  report(`Starting an isolated worker: ${worker.cpu} CPU, ${worker.memoryMiB} MiB, ${timeLimit(worker.timeoutSeconds)}`);
  report('Agent: a script standing in for your agent. No model, no key.');
  report(`Grant: read ${tool.grantedPaths.join(', ')}`);
  report('');
  // Each run gets a journal in this starter's run history, which the console reads, unless runtime.mjs turns it off.
  // II_RUNTIME_HISTORY_DISABLED=1 also keeps none; II_RUNTIME_HISTORY_DIR records it elsewhere.
  const history = runtime.history !== false && localRunHistory(import.meta.dirname);
  const telemetry = runTelemetry({ history });
  await withRunTelemetry(telemetry, { runtime: runtime.name, worker, configuration: runtime },
    observation => runQuickstart({ runtime, report, progress: createProgress({ stream: process.stdout, mode: stdoutMode, paint }), observation }));
  if (history) report('See this run: npx ii-agent-runtime console');
}

/** Whole minutes read as minutes, anything else as seconds. */
function timeLimit(seconds) {
  return seconds % 60 === 0 ? `${seconds / 60} minute limit` : `${seconds} second limit`;
}
