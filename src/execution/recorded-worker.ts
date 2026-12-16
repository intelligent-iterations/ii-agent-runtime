import { connectGateway } from '../telemetry/automatic-run.js';
import { hasRecorded, recordEvent } from '../telemetry/current-run.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';
import type { Isolation, Worker } from './execution-target.js';

const source = 'runtime';
// A target can hold another one, which has then recorded its worker already.
const recordedWorkers = new WeakSet<Worker>();

/**
 * The same worker, recording when it is isolated and when the agent runs. A command in an isolated worker is the agent:
 * preparation happens before isolation. An application that records its own `agent.started` is left to name its agents.
 * Commands, input and output are never recorded.
 */
export function recordedWorker(worker: Worker, recorder: RunContextRecorder): Worker {
  if (recordedWorkers.has(worker)) return worker;
  let isolated = false;
  let agents = 0;

  function startAgent(): (outcome: 'completed' | 'failed') => void {
    const named = !agents && hasRecorded(recorder, 'agent.started');
    if (!isolated || named) return () => {};
    const agent = { id: `agent-${++agents}` };
    recordEvent(recorder, source, 'agent.started', agent);
    return outcome => recordEvent(recorder, source, `agent.${outcome}`, agent);
  }

  const recorded: Worker = {
    workspace: worker.workspace,
    async run(command) {
      const finish = startAgent();
      try {
        const output = await worker.run(command);
        finish('completed');
        return output;
      } catch (error) {
        finish('failed');
        throw error;
      }
    },
    ...(worker.open ? { async open(command) {
      const finish = startAgent();
      try {
        const session = await worker.open!(command);
        session.completion.then(({ exitCode }) => finish(exitCode === 0 ? 'completed' : 'failed'), () => finish('failed'));
        return session;
      } catch (error) {
        finish('failed');
        throw error;
      }
    } } satisfies Pick<Worker, 'open'> : {}),
    load: directory => worker.load(directory),
    setup: (commands, options) => worker.setup(commands, options),
    async isolate() {
      const isolation = await worker.isolate();
      isolated = true;
      recordEvent(recorder, source, 'deployment.isolated', {});
      return connectedIsolation(isolation, recorder);
    },
  };
  recordedWorkers.add(recorded);
  return recorded;
}

/** The same isolation, whose connection to a gateway also puts that gateway in the worker's run. */
function connectedIsolation(isolation: Isolation, recorder: RunContextRecorder): Isolation {
  return {
    address: isolation.address,
    connect(port) {
      connectGateway(`${isolation.address}:${port}`, recorder);
      return isolation.connect(port);
    },
    close: () => isolation.close(),
  };
}
