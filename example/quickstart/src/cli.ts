import { quickstartRuntime } from './runtime.js';
import { runQuickstart } from './worker-run.js';

const { worker, tool } = quickstartRuntime;
const shortImage = worker.image.replace(/(@sha256:[a-f0-9]{12})[a-f0-9]*$/, '$1');
console.log(`Worker  ${shortImage}, ${worker.cpu} CPU, ${worker.memoryMiB} MiB, ${worker.timeoutSeconds} second limit`);
console.log(`Grant   readHostFile on ${tool.grantedPaths.join(', ')}`);
console.log('Agent   a scripted stand-in, not a model');
console.log('');
try {
  await runQuickstart({ runtime: quickstartRuntime, report: line => console.log(line) });
} catch (error) {
  console.error(`Quickstart failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
