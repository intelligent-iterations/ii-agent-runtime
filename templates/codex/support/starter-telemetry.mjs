import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { beginRunJournal, exportRunOtlp, readRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';

export const codexOtlpContext = { harnessName: 'codex', modelProvider: 'openai' };

export function starterRunDirectory() {
  const override = process.env.II_RUNTIME_HISTORY_DIR;
  if (override) return resolve(override);
  const starter = realpathSync(join(import.meta.dirname, '..'));
  const project = createHash('sha256').update(starter).digest('hex').slice(0, 20);
  return join(homedir(), '.local', 'state', 'ii-agent-runtime', project);
}

export function beginStarterRunJournal(runtime, { directory = starterRunDirectory(), runId } = {}) {
  if (runtime.history === false || ['1', 'true'].includes(process.env.II_RUNTIME_HISTORY_DISABLED)) return undefined;
  const metadata = { runtime: runtime.name, harness: runtime.harness, worker: runtime.worker, limits: runtime.budget };
  return beginRunJournal({ directory, metadata, configuration: runtime, runId });
}

export async function exportStarterRun(runId) {
  try { await exportRunOtlp(readRunHistory(runId, starterRunDirectory()), codexOtlpContext); }
  catch { process.emitWarning('Could not read the run journal for OpenTelemetry export.', { code: 'RUN_OTLP_EXPORT_FAILED' }); }
}
