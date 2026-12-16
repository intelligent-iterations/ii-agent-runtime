import { admissionRecorder, recordAdmission } from '../permissions/tool-preflight.js';
import type { ToolSession } from '../permissions/tool-session.js';
import { awaitWorker, openAutomaticRun, stopAwaitingWorker, type AutomaticRun } from '../telemetry/automatic-run.js';
import { chosenRecorder, hasEnded, recordsNothing, reportUsage, type GatewayUsageSource, type RecordOption } from '../telemetry/current-run.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';

interface GatewayRunOptions {
  record: RecordOption;
  endpoint: string;
  tools: ToolSession | undefined;
  repositories: readonly string[];
  usage: GatewayUsageSource;
}

/**
 * The run a gateway's requests belong to. In order: the recorder it was given, the run it was opened in, the run that
 * recorded its tool session's admission, and the run of the worker that connects to it. A gateway with none of these opens
 * a run of its own at its first request. Only the recorder it was given is kept once its run is over.
 */
export class GatewayRun {
  private joined: RunContextRecorder | undefined;
  private own: AutomaticRun | undefined;
  /** One attempt: a history that cannot be written is reported once, not at every request. */
  private attempted = false;

  constructor(private readonly options: GatewayRunOptions) {
    const { record, tools, endpoint } = options;
    const admitting = tools && admissionRecorder(tools);
    const known = chosenRecorder(record) ?? (admitting && !hasEnded(admitting) ? admitting : undefined);
    if (known) this.join(known);
    if (!record) awaitWorker(endpoint, recorder => this.join(recorder));
  }

  /** Where to record a request. */
  recorder(): RunContextRecorder | false {
    if (this.joined && this.isOpen(this.joined)) return this.joined;
    if (this.attempted) return false;
    this.attempted = true;
    const { tools, repositories } = this.options;
    this.own = openAutomaticRun({ metadata: { runtime: tools?.subject }, configuration: tools
      ? { subject: tools.subject, tools: tools.tools, grants: tools.grants } : { repositories } });
    if (!this.own) return false;
    this.join(this.own.recorder);
    return this.own.recorder;
  }

  close(): void {
    stopAwaitingWorker(this.options.endpoint);
    this.own?.finish('ended');
  }

  private join(recorder: RunContextRecorder): void {
    if (this.joined && this.isOpen(this.joined)) return;
    this.joined = recorder;
    reportUsage(recorder, this.options.usage);
    if (this.options.tools && !recordsNothing(recorder)) recordAdmission(this.options.tools, recorder);
  }

  private isOpen(recorder: RunContextRecorder): boolean {
    return recorder === this.options.record || !hasEnded(recorder);
  }
}
