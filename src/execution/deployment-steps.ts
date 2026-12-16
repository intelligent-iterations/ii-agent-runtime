import { recordEvent } from '../telemetry/current-run.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';
import type { WorkerResources } from './execution-target.js';

type Stage = 'plan' | 'host' | 'worker' | 'teardown';
type Details = Record<string, string | number | boolean | undefined>;

const source = 'runtime';

/**
 * Records how a target got the worker running and took it down again: `deployment.validated`, `deployment.compiled`, then a
 * `.started` and a `.completed` or `.failed` event for each stage. Digests, sizes and declared locations only. A failure is
 * recorded without its message, which can quote provider output; the target still throws it to the caller.
 */
export class DeploymentSteps {
  constructor(private readonly recorder?: RunContextRecorder) {}

  /** The worker's resources passed validation. They come from the compiled configuration this digest names. */
  validated({ configurationDigest }: WorkerResources): void {
    this.record('validated', { configurationDigest });
  }

  /** The host infrastructure was compiled to files. */
  compiled(details: { provider: string; configurationDigest: string; files: readonly string[] }): void {
    this.record('compiled', { ...details, files: details.files.join(', ') });
  }

  /** Runs one stage. `outcome` adds what only the result can tell, such as a plan's digest. */
  async run<Result>(stage: Stage, details: Details, operation: () => Promise<Result>, outcome?: (result: Result) => Details): Promise<Result> {
    const startedAtMs = performance.now();
    const elapsed = () => ({ durationMs: Math.round(performance.now() - startedAtMs) });
    this.record(`${stage}.started`, details);
    let result: Result;
    try {
      result = await operation();
    } catch (error) {
      this.record(`${stage}.failed`, { ...details, ...elapsed() });
      throw error;
    }
    this.record(`${stage}.completed`, { ...details, ...outcome?.(result), ...elapsed() });
    return result;
  }

  private record(step: string, details: Details): void {
    if (this.recorder) recordEvent(this.recorder, source, `deployment.${step}`, details);
  }
}

/** What the worker was given, for its `deployment.worker` events. */
export function workerDetails(isolation: 'docker' | 'openshell', { cpu, memoryMiB, timeoutSeconds }: WorkerResources): Details {
  return { isolation, cpu, memoryMiB, timeoutSeconds };
}
