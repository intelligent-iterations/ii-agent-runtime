import type { CloudLoggingQuery, summarize } from './logging/cloud-logging-query.js';
import { cloudLoggingErrors } from './logging/cloud-logging-tool.js';
import { cloudLoggingAccess, disabledModel, startGateway, type CloudLoggingGateway } from './logging/cloud-logging-gateway.js';
import { callLoggingGateway } from './logging/logging-gateway-client.js';
import { describeLoggingGrant } from './logging/logging-grant-report.js';
import type { TerminalOutput } from './terminal-output.js';
import type { LoggingRunContext } from './logging-run-context.js';

type CloudLoggingSummary = ReturnType<typeof summarize>;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * npm run demo: the boundary, checked on your own service with your own credentials. It makes the read Codex
 * makes, then asks for another service and for a mutation, and shows that both are denied before Google is called.
 */
export async function checkLoggingBoundary(context: LoggingRunContext, minutes: number): Promise<number> {
  const { settings, terminal, telemetry } = context;
  const google = countProviderCalls(context.google);
  const gateway = await startGateway({
    project: settings.project, resourceType: settings.resourceType, resource: settings.resource,
    ...(settings.logView ? { logView: settings.logView } : {}),
    address: '127.0.0.1', signal: context.signal, deadlineMs: Date.now() + 120_000, model: disabledModel,
    ...google.access, hostLog: line => terminal.writeError(line),
  });
  telemetry.observeGateway(gateway.snapshot);
  try {
    terminal.writeLine('Cloud Logging errors for Codex: boundary check on your service (no model)\n');
    terminal.writeLine(describeLoggingGrant(settings));
    const endTime = Date.now();
    const query = { project: settings.project, resource: settings.resource, startTime: endTime - minutes * 60_000, endTime };
    const readOk = await readGrantedLogs(gateway, { query, minutes }, terminal);
    const before = google.requests();
    const outsideGrant = await checkDeniedCalls(gateway, query, terminal);
    if (!outsideGrant || google.requests() !== before) {
      terminal.writeError('The boundary check failed: a call outside the grant was not denied before reaching Google.');
      return 1;
    }
    if (google.credentials() > 1) {
      terminal.writeError('The boundary check failed: the Google credential was resolved for a denied call.');
      return 1;
    }
    terminal.writeLine(`\nGoogle received ${plural(google.requests(), 'request')}, all for the granted read; the two denied calls never left this host.`);
    if (!readOk) return 1;
    terminal.writeLine('Next, let Codex read the same errors: npm start -- --minutes 1440 (Linux) or npm run start:linux -- --minutes 1440 (macOS).');
    return 0;
  } finally {
    await gateway.close();
  }
}

function countProviderCalls(google: LoggingRunContext['google']) {
  const access = cloudLoggingAccess(google);
  let requests = 0;
  let credentials = 0;
  const counted: typeof access = {
    fetch(input, init) { requests++; return access.fetch(input, init); },
    resolveCredential() { credentials++; return access.resolveCredential(); },
  };
  return { access: counted, requests: () => requests, credentials: () => credentials };
}

async function readGrantedLogs(gateway: CloudLoggingGateway, { query, minutes }: { query: CloudLoggingQuery; minutes: number },
  terminal: TerminalOutput): Promise<boolean> {
  terminal.writeLine(`\n1. Read ${query.resource}'s errors from the last ${minutes} minutes, the call Codex makes:`);
  const read = await callLoggingGateway(gateway, cloudLoggingErrors.name, query);
  if (!read.ok) {
    terminal.writeLine(`   Failed: gateway HTTP ${read.status}${read.status === 502 ? '; the reason is printed above' : ''}.`);
    return false;
  }
  printSummary(await read.json() as CloudLoggingSummary, terminal);
  return true;
}

function printSummary(summary: CloudLoggingSummary, terminal: TerminalOutput): void {
  terminal.writeLine(`   ${plural(summary.matchedEntries, 'ERROR-or-higher entry', 'ERROR-or-higher entries')} in ${plural(summary.errors.length, 'group')}` +
    `${summary.truncated ? ' (truncated)' : ''}.`);
  for (const group of summary.errors.slice(0, 5)) {
    const message = group.message.length > 96 ? `${group.message.slice(0, 93)}...` : group.message;
    terminal.writeLine(`   ${String(group.count).padStart(3)} x ${group.severity.padEnd(8)} ${message}`);
    terminal.writeLine(`         last ${group.lastSeen}, insertId ${group.references[0]?.insertId ?? '-'}`);
  }
  if (summary.errors.length > 5)
    terminal.writeLine(`   ... and ${summary.errors.length - 5} more groups (npm start -- --read prints them all as JSON).`);
  if (!summary.matchedEntries) terminal.writeLine('   None in this window. Try a longer one: npm run demo -- --minutes 10080');
}

async function checkDeniedCalls(gateway: CloudLoggingGateway, query: CloudLoggingQuery, terminal: TerminalOutput): Promise<boolean> {
  const other = query.resource === 'payments' ? 'billing' : 'payments';
  terminal.writeLine(`\n2. Read another service, "${other}":`);
  const denied = await callLoggingGateway(gateway, cloudLoggingErrors.name, { ...query, resource: other });
  terminal.writeLine(`   ${denied.status === 403 ? 'Denied by the gateway grant (HTTP 403).' : `Unexpected HTTP ${denied.status}.`}`);
  terminal.writeLine('\n3. Delete a log:');
  const mutation = await callLoggingGateway(gateway, 'deleteLog', { project: query.project, logName: 'run.googleapis.com%2Fstderr' });
  terminal.writeLine(`   ${mutation.status === 403 ? 'Denied (HTTP 403): the gateway exposes no write operation.' : `Unexpected HTTP ${mutation.status}.`}`);
  return denied.status === 403 && mutation.status === 403;
}
