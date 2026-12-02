import type { RunTelemetryObservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { CloudLoggingSettings } from './cloud-logging-settings.js';
import type { CloudLoggingAccess } from './logging/cloud-logging-gateway.js';
import type { TerminalOutput } from './terminal-output.js';

export interface LoggingRunContext {
  settings: CloudLoggingSettings;
  google: CloudLoggingAccess;
  terminal: TerminalOutput;
  signal: AbortSignal;
  telemetry: RunTelemetryObservation;
}
