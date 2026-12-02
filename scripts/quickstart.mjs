import { compileConfigurationFile, ConfigurationError } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { workerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { fileURLToPath } from 'node:url';

const sample = new URL('../example/runtime-configuration.json', import.meta.url);
try {
  const compiled = compileConfigurationFile(process.argv[2] ?? fileURLToPath(sample));
  const resources = workerResources(compiled);
  console.log(`Worker request: ${resources.cpu} CPU, ${resources.memoryMiB} MiB, ${resources.timeoutSeconds} seconds`);
} catch (error) {
  if (!(error instanceof ConfigurationError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
