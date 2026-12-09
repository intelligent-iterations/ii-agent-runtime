import { listRunHistory, otlpSignals, readRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { codexOtlpContext, starterRunDirectory } from './support/starter-telemetry.mjs';

const [command, runId, signal, extra] = process.argv.slice(2);

try {
  if (command === 'list' && signal === undefined) show(listRunHistory(starterRunDirectory(), runId));
  else if (command === 'show' && runId && signal === undefined) show(load());
  else if (command === 'otlp' && runId && Object.hasOwn(otlpSignals, signal) && extra === undefined) {
    const record = load();
    if (!record.run.finishedAt) throw Error('The run has no completion record yet.');
    show(otlpSignals[signal](record, codexOtlpContext));
  } else throw Error('Usage: node telemetry.mjs list [before-run-id] | show <run-id> | otlp <run-id> <traces|metrics|logs>');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

function load() {
  const record = readRunHistory(runId, starterRunDirectory());
  if (!record) throw Error('Run unavailable.');
  return record;
}

function show(value) {
  console.log(JSON.stringify(value, null, 2));
}
