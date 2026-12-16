import { localRunHistory, runTelemetry, withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { packageRoot, quickstartRuntime } from './runtime.js';
import { createProgress, painter, styleText, terminalMode } from './terminal-style.js';
import { runQuickstart } from './worker-run.js';

// Styling and the live progress line only in a terminal. The same decision reaches the Linux host container (scripts/linux-host.mjs).
const stdoutMode = terminalMode(process.env, process.stdout);
const paint = painter(stdoutMode.color);
const report = (line: string) => console.log(styleText(line, paint));

const { worker, tool } = quickstartRuntime;
report(`Starting an isolated worker: ${worker.cpu} CPU, ${worker.memoryMiB} MiB, ${timeLimit(worker.timeoutSeconds)}`);
report('Agent: a script standing in for your agent. No model, no key.');
report(`Grant: read ${tool.grantedPaths.join(', ')}`);
report('');
try {
  // Each run gets a journal in this project's run history, which the console reads, unless src/runtime.ts turns it off.
  const history = quickstartRuntime.history && localRunHistory(packageRoot);
  const telemetry = runTelemetry({ history });
  await withRunTelemetry(telemetry, { runtime: quickstartRuntime.name, worker, configuration: quickstartRuntime },
    observation => runQuickstart({ runtime: quickstartRuntime, report, progress: createProgress({ stream: process.stdout, mode: stdoutMode, paint }), observation }));
  if (history) report('See this run: npx ii-agent-runtime console');
} catch (error) {
  console.error(painter(terminalMode(process.env, process.stderr).color).boldRed(`Quickstart failed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
}

/** Whole minutes read as minutes, anything else as seconds. */
function timeLimit(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} minute limit` : `${seconds} second limit`;
}
