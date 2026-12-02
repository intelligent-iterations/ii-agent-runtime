import { RESOURCE_TYPES, type CloudLoggingQuery } from './logging/cloud-logging-query.js';
import { cloudLoggingErrors } from './logging/cloud-logging-tool.js';
import type { CloudLoggingSettings } from './cloud-logging-settings.js';
import { runCodexWorker } from './codex/codex-execution.js';
import { cloudLoggingAccess, disabledModel, startGateway, type CloudLoggingGateway, type CloudLoggingGatewayBinding } from './logging/cloud-logging-gateway.js';
import { callLoggingGateway } from './logging/logging-gateway-client.js';
import { describeLoggingGrant } from './logging/logging-grant-report.js';
import type { TerminalOutput } from './terminal-output.js';
import type { LoggingRunContext } from './logging-run-context.js';

interface LoggingRequest {
  minutes: number;
  project?: string;
  resource?: string;
  readOnly: boolean;
}

export async function runLoggingCommand(context: LoggingRunContext, request: LoggingRequest): Promise<number> {
  const { settings, terminal, signal, telemetry } = context;
  const endTime = Date.now();
  const query: CloudLoggingQuery = {
    project: request.project ?? settings.project,
    resource: request.resource ?? settings.resource,
    startTime: endTime - request.minutes * 60_000,
    endTime,
  };

  const openGateway = (worker: CloudLoggingGatewayBinding) => openLoggingGateway(context, worker);
  const reportGrant = () => {
    terminal.writeLine(describeLoggingGrant(settings));
    terminal.writeLine('Provider preflight: unknown (no Cloud Logging inspector); grant enforcement is active.');
  };

  if (!request.readOnly) {
    await runCodexWorker(settings, { query, signal, openGateway, reportGrant, telemetry, progress: line => terminal.writeLine(line) });
    return 0;
  }

  const gateway = await openGateway({ address: '127.0.0.1', model: disabledModel, deadlineMs: Date.now() + 900_000 });
  try {
    reportGrant();
    await printLogRead(gateway, { settings, query }, terminal);
    return 0;
  } finally {
    try { await gateway.close(); }
    catch (error) { throw Error('Cloud Logging gateway cleanup failed', { cause: error }); }
  }
}

async function openLoggingGateway({ settings, google, terminal, signal, telemetry }: LoggingRunContext,
  worker: CloudLoggingGatewayBinding): Promise<CloudLoggingGateway> {
  const gateway = await startGateway({
    project: settings.project,
    resourceType: settings.resourceType,
    resource: settings.resource,
    logView: settings.logView,
    ...worker,
    ...cloudLoggingAccess(google),
    signal,
    hostLog: line => terminal.writeError(line),
  });
  telemetry.observeGateway(gateway.snapshot);
  return gateway;
}

async function printLogRead(gateway: CloudLoggingGateway, { settings, query }: { settings: CloudLoggingSettings; query: CloudLoggingQuery },
  terminal: TerminalOutput): Promise<void> {
  const response = await callLoggingGateway(gateway, cloudLoggingErrors.name, query);
  if (response.status === 403) throw Error(`Request denied by the gateway grant (HTTP 403): only projects/${settings.project}, ` +
    `${RESOURCE_TYPES[settings.resourceType]}="${settings.resource}" is allowed`);
  if (response.status === 502) throw Error('Gateway HTTP 502: the upstream request failed; see the reason above');
  if (!response.ok) throw Error(`Gateway rejected the request (HTTP ${response.status})`);
  terminal.writeLine(JSON.stringify(await response.json(), null, 2));
}
