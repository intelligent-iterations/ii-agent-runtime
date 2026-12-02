import { parseArgs } from 'node:util';
import { withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { readCloudLoggingSettings } from './cloud-logging-settings.js';
import { cloudLoggingRuntime } from './runtime.js';
import { checkLoggingBoundary } from './logging-boundary-demo.js';
import type { CloudLoggingAccess } from './logging/cloud-logging-gateway.js';
import { runLoggingCommand } from './run-logging-command.js';
import { processTerminal, type TerminalOutput } from './terminal-output.js';

const HELP = `Cloud Logging errors for Codex

  npm run demo                       check the boundary on your service: a real read, then two denials (no model)
  npm start -- --read --minutes 60   one read through the gateway, printed as JSON (no model)
  npm start -- --minutes 60          Codex reads the errors and summarizes them (Linux; see below)

Trusted config: --config config.json (copy config.example.json and set project, resourceType, resource)
Request: --minutes, --project, --resource (they change the request, never the trusted grant)
Google credentials come from Application Default Credentials on the trusted host.
Codex mode requires Linux, Docker, OpenTofu, sudo firewall access, and OPENAI_API_KEY.
On macOS: npm run start:linux -- --minutes 60 (runs this CLI in a Linux container on Docker).`;

/** The CLI. Returns the exit code. */
export async function main(
  argv: string[],
  { google = {}, terminal = processTerminal, telemetryFile = process.env.II_TELEMETRY_FILE }:
    { google?: CloudLoggingAccess; terminal?: TerminalOutput; telemetryFile?: string } = {},
): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { config: { type: 'string', default: 'config.json' },
    minutes: { type: 'string' }, project: { type: 'string' }, resource: { type: 'string' },
    read: { type: 'boolean' }, demo: { type: 'boolean' }, help: { type: 'boolean' } }, strict: true });
  if (values.help) { terminal.writeLine(HELP); return 0; }
  const settings = readCloudLoggingSettings(values.config);
  const minutes = readMinutes(values.minutes, values.demo);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const runtime = cloudLoggingRuntime({ ...settings, telemetryFile });
    return await withRunTelemetry(runtime.telemetry, { runtime: runtime.name, signal: controller.signal }, async telemetry => {
      const context = { settings, google, terminal, signal: controller.signal, telemetry };
      const code = values.demo
        ? await checkLoggingBoundary(context, minutes)
        : await runLoggingCommand(context, { minutes, project: values.project, resource: values.resource, readOnly: !!values.read });
      if (code !== 0) telemetry.setStatus(controller.signal.aborted ? 'cancelled' : 'failed');
      return code;
    });
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}

function readMinutes(minutesArgument: string | undefined, demo: boolean | undefined): number {
  const minutes = Number(minutesArgument ?? (demo ? '1440' : '60'));
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw Error('minutes must be 1-10080 (7 days)');
  return minutes;
}
