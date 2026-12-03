// node run.mjs: runs the runtime defined in runtime.mjs, with Codex as the agent.
// On Linux it runs directly. On macOS (Docker Desktop or Colima) it runs again inside a trusted Linux host container.
import { fileURLToPath } from 'node:url';
import { runInLinuxHost } from './support/linux-host.mjs';
import { createProgress, painter, styleText, terminalMode } from './support/terminal-style.mjs';

// Styling and the live progress line only in a terminal. The same decision reaches the Linux host container (support/linux-host.mjs).
const stdoutMode = terminalMode(process.env, process.stdout);
const paint = painter(stdoutMode.color);
const report = line => console.log(styleText(line, paint));

// Checked first, before Docker or any worker is started. The key stays at the gateway and is never given to the agent.
if (!process.env.OPENAI_API_KEY) {
  console.error('Set OPENAI_API_KEY to run this starter. The key stays at the gateway and is never given to the agent.');
  process.exit(1);
}

try {
  if (process.platform === 'linux') await runHere();
  else process.exitCode = await runInLinuxHost(fileURLToPath(import.meta.url));
} catch (error) {
  console.error(painter(terminalMode(process.env, process.stderr).color).boldRed(`Quickstart failed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
}

async function runHere() {
  const { runtime } = await import('./runtime.mjs');
  const { runCodexStarter } = await import('./support/worker-run.mjs');
  const { worker, tool, harness, budget } = runtime;
  report(`Starting an isolated worker: ${worker.cpu} CPU, ${worker.memoryMiB} MiB, ${timeLimit(worker.timeoutSeconds)}`);
  report(`Agent: Codex ${harness.version}, model ${harness.model}`);
  report(`Grant: read ${tool.grantedPaths.join(', ')}`);
  report(`Budget: up to ${budget.maxModelRequests} requests and $${(budget.maxModelCostMicrousdPerRun / 1e6).toFixed(2)} for this run`);
  report('');
  await runCodexStarter({ runtime, report, progress: createProgress({ stream: process.stdout, mode: stdoutMode, paint }) });
}

/** Whole minutes read as minutes, anything else as seconds. */
function timeLimit(seconds) {
  return seconds % 60 === 0 ? `${seconds / 60} minute limit` : `${seconds} second limit`;
}
