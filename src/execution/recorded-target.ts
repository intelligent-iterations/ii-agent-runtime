import { openAutomaticRun, type AutomaticRun, type RunDescription } from '../telemetry/automatic-run.js';
import { chosenRecorder, duringRun } from '../telemetry/current-run.js';
import { hasPlacement, recordExecutionPlacement, type ExecutionPlacement, type RunContextRecorder } from '../telemetry/run-context.js';
import type { ExecutionContext, ExecutionTarget, WorkerResources } from './execution-target.js';
import { recordedWorker } from './recorded-worker.js';

interface TargetRun {
  /** Left out by a target that holds another one, which knows its own placement. */
  placement?: ExecutionPlacement;
  /** What to call the run if the target has to open one. Without it, the run carries the project's name. */
  describe?: (resources: WorkerResources) => RunDescription;
  /** The runtime's configuration keeps no history, so only a recorder the application passes is used. */
  historyOff?: boolean;
}

/**
 * Puts a target's work on the record: in the run it was given or works in, otherwise in a run of its own that lasts until
 * the target closes. The gateway its worker connects to joins that run. `record: false` in the context records nothing,
 * and so does a configuration with `history: false`, for the gateway too.
 */
export function recordedTarget(target: ExecutionTarget, { placement, describe = projectRun, historyOff = false }: TargetRun): ExecutionTarget {
  let own: AutomaticRun | undefined;
  let status: 'ended' | 'failed' = 'ended';

  async function provisionIn(recorder: RunContextRecorder | false, resources: WorkerResources, context: ExecutionContext | undefined) {
    // A target can hold another one. The outer target, or the application, knows more about the selection.
    if (recorder && placement && !hasPlacement(recorder)) recordExecutionPlacement(recorder, placement);
    const worker = await duringRun(recorder, () => target.provision(resources, context));
    return recorder ? recordedWorker(worker, recorder) : worker;
  }

  return {
    async provision(resources, context) {
      const chosen = chosenRecorder(context?.record ?? (historyOff ? false : undefined));
      if (chosen) return provisionIn(chosen, resources, context);
      own ??= openAutomaticRun(describe(resources));
      if (!own) return provisionIn(false, resources, context);
      try {
        return await provisionIn(own.recorder, resources, context);
      } catch (error) {
        status = 'failed';
        throw error;
      }
    },
    async close() {
      try {
        await target.close();
      } catch (error) {
        own?.finish('failed');
        throw error;
      }
      own?.finish(status);
    },
  };
}

/** Where a target that uses this machine's own container engine runs. */
export function currentHosting(): 'github' | 'local' {
  return process.env.GITHUB_ACTIONS === 'true' ? 'github' : 'local';
}

function projectRun(resources: WorkerResources): RunDescription {
  return { metadata: { worker: resources }, configuration: resources };
}
