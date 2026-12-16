import type { RunJournalEvent, RunJournalRecord } from '../telemetry/run-journal.js';

/**
 * One step of getting the worker running and taking it down again, read from the `deployment.*` events an execution
 * target records under the `runtime` source. A run whose target recorded none has no steps.
 */
export interface DeploymentStep {
  stage: string;
  /** `interrupted` is a step that started and never reported an end in a run that is over. */
  state: 'done' | 'failed' | 'active' | 'interrupted';
  startMs: number;
  durationMs?: number;
  details: Record<string, string>;
}

const instantStages = new Set(['validated', 'compiled', 'isolated']);
const stageEvent = /^deployment\.([a-z][a-z-]*)(?:\.(started|completed|failed))?$/;
const maxDetail = 512;

/** Steps in the order they began. A run that starts several workers, as a render and its validation do, has a step for each. */
export function deploymentSteps({ run, events }: RunJournalRecord): DeploymentStep[] {
  const startedAt = Date.parse(run.startedAt);
  const steps: DeploymentStep[] = [];
  for (const event of events) {
    const [, stage, phase] = event.source === 'runtime' && stageEvent.exec(event.type) || [];
    if (!stage || !phase && !instantStages.has(stage)) continue;
    const offsetMs = Math.max(0, Date.parse(event.timestamp) - startedAt);
    if (!phase) steps.push({ stage, state: 'done', startMs: offsetMs, details: stepDetails(event) });
    else if (phase === 'started') steps.push({ stage, state: run.status === 'started' ? 'active' : 'interrupted', startMs: offsetMs, details: stepDetails(event) });
    else endStep(steps, stage, { event, failed: phase === 'failed', offsetMs });
  }
  return steps;
}

function endStep(steps: DeploymentStep[], stage: string, { event, failed, offsetMs }: { event: RunJournalEvent; failed: boolean; offsetMs: number }): void {
  const step = steps.find(candidate => candidate.stage === stage && (candidate.state === 'active' || candidate.state === 'interrupted'));
  if (!step) return;
  step.state = failed ? 'failed' : 'done';
  step.durationMs = Math.max(0, offsetMs - step.startMs);
  Object.assign(step.details, stepDetails(event));
}

function stepDetails({ data }: RunJournalEvent): Record<string, string> {
  return Object.fromEntries(Object.entries(data).filter(([key, value]) => key !== 'durationMs' &&
    (typeof value === 'string' && value.length > 0 && value.length <= maxDetail || typeof value === 'number')).map(([key, value]) => [key, String(value)]));
}
