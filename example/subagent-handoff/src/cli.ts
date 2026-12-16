import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeInvocations, localRunHistory } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { exampleRoot, loadConfig, loadModelSettings, type HandoffConfig } from './handoff-settings.js';
import { demoCostLine, runDemo } from './handoff-demo.js';
import { liveModel, usageSummary, type LiveModelConfig, type LiveModelSession, type ModelObserver } from './agents/handoff-model-session.js';
import { printExposure, printRun, summarizeHandoffExposure } from './handoff-report.js';
import { defineHandoffRuntime } from './runtime.js';
import { projectName, workspaceTools } from './workspace/workspace-tools.js';
import { runHandoff } from './handoff/handoff-workflow.js';

const HELP = `Subagent handoff: a read-only planner hands a fix to a narrowly scoped coder.

  npm run demo                                  both agents on the OpenAI API, on temporary copies of the bundled sample:
                                                a broad and a restricted coder. Needs OPENAI_API_KEY; at most $4 at the
                                                example rates. Model and prices come from config.example.json.
  npm run demo -- --config config.json          the same demo with the model and prices from your config
  npm start -- --config config.json --analyze   cross-agent analysis only; starts no agent and needs no key
  npm start -- --config config.json             run on your project (edits it in place); needs OPENAI_API_KEY
  npm run test:demo                             the same demo with its OpenAI calls answered by a test double; no key

  --broad   ignore coderWritablePaths and let the coder write every project file (for comparison)`;

const MISSING_KEY = 'OPENAI_API_KEY is not set. The demo runs both agents on the OpenAI API: create a key at ' +
  'https://platform.openai.com/api-keys, run export OPENAI_API_KEY=... in this terminal, then npm run demo again.';

/** Every agent run gets its own live gateway. Report what OpenAI said they used, also when a run stops early. */
async function withLiveModels<T>(settings: LiveModelConfig, signal: AbortSignal,
  run: (models: (subject: string, observe: ModelObserver) => LiveModelSession) => Promise<T>) {
  const sessions: LiveModelSession[] = [];
  try { return await run((_subject, observe) => { const session = liveModel(settings, signal, { observe }); sessions.push(session); return session; }); }
  finally { if (sessions.length) console.log(usageSummary(sessions, settings)); }
}

/** Where runs are recorded: the JSONL summary file, if set, and the run history the local console reads. */
interface CommandRuntime { signal: AbortSignal; telemetryFile: string | undefined; history: string | undefined }

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, demo: { type: 'boolean' }, analyze: { type: 'boolean' },
    broad: { type: 'boolean' }, help: { type: 'boolean' } }, strict: true });
  if (values.help || (!values.demo && !values.config)) {
    console.log(HELP);
    return;
  }
  const controller = new AbortController();
  const runtime = { signal: controller.signal, telemetryFile: process.env.II_TELEMETRY_FILE, history: localRunHistory(exampleRoot()) };
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (values.demo) {
      await runSample(values.config, runtime);
      return;
    }
    const projectSettings = loadConfig(values.config!, { live: !values.analyze, broad: values.broad === true });
    if (values.analyze) analyzeProject(projectSettings);
    else await runProject(projectSettings, runtime);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function runSample(configPath: string | undefined, { signal, telemetryFile, history }: CommandRuntime): Promise<void> {
  if (!process.env.OPENAI_API_KEY) {
    console.error(MISSING_KEY);
    process.exitCode = 1;
    return;
  }
  const settings = loadModelSettings(configPath ?? join(exampleRoot(), 'config.example.json'));
  console.log(demoCostLine(settings));
  const demoResult = await withLiveModels(settings, signal, models => runDemo({ model: settings.model, models, signal, telemetryFile, history }));
  if (!demoResult.ok) process.exitCode = 1;
}

function analyzeProject({ root, files, testScript, writable }: HandoffConfig): void {
  const name = projectName(root);
  const tools = workspaceTools({ root, name, onHandoff: () => { throw Error('Analysis only'); } });
  const system = defineHandoffRuntime(tools, { projectName: name, files, testScript, ...(writable ? { coderWritablePaths: writable } : {}) });
  console.log(`Project ${root}: ${files.length} file(s) visible to the agents (hidden, key, dependency and build files excluded).`);
  printExposure(console.log, summarizeHandoffExposure(analyzeInvocations(system.catalog)), Infinity);
}

async function runProject(projectSettings: HandoffConfig, { signal, telemetryFile, history }: CommandRuntime): Promise<void> {
  const { root, task, testScript, model, writable } = projectSettings;
  liveModel(projectSettings, signal); // Validate credentials and rates before editing the project.
  console.log(`Live run on ${root}. The coder edits files in place; use a clean Git working tree.`);
  const exitCode = await withLiveModels(projectSettings, signal, async models => {
    const handoffResult = await runHandoff({ root, task, testScript, model, signal, models, telemetryFile, history,
      ...(writable ? { coderWritablePaths: writable } : {}) });
    printRun(console.log, handoffResult);
    return handoffResult;
  });
  if (exitCode.after !== 0) process.exitCode = 1;
}

main().catch(error => { console.error(error instanceof Error ? error.message : 'Subagent handoff failed'); process.exitCode = 1; });
