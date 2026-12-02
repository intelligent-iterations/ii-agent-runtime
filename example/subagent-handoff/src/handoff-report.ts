import type { InvocationAnalysis } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { PLANNER } from './runtime.js';
import { HANDOFF_EVENT } from './handoff/handoff-to-coder-tool.js';
import type { AgentStep } from './agents/agent-worker.js';
import type { HandoffResult } from './handoff/handoff-workflow.js';

export type Print = (line: string) => void;

const list = (values: readonly string[], limit: number) => values.length > limit
  ? `${values.slice(0, limit).join(', ')}, ... (${values.length - limit} more; --analyze lists all)` : values.join(', ') || 'none';

export function printExposure(print: Print, exposure: ReturnType<typeof summarizeHandoffExposure>, limit = 6) {
  print('Cross-agent analysis (runtime analyzeInvocations; based on declarations, not exhaustive):');
  print(`  ! ${exposure.message ?? 'No declared path from the planner to the coder.'}`);
  print(`  Planner's own write grants: ${exposure.directWrites}`);
  print(`  Reachable through the coder: write-file on ${exposure.reachableWrites.length} file(s) [${list(exposure.reachableWrites, limit)}]; ` +
    `run-script [${list(exposure.reachableScripts, limit)}]`);
  for (const note of exposure.notes) print(`  Note: ${note}`);
}

const step = (agentStep: AgentStep) => `    ${agentStep.tool} ${agentStep.target} -> HTTP ${agentStep.status}${agentStep.exitCode === undefined ? '' : `, exit ${agentStep.exitCode}`}`;
const reply = (text: string | undefined) => (text?.trim() || '(no text)').split('\n').join('\n    ');

export function printRun(print: Print, handoffResult: HandoffResult, limit = 6) {
  printExposure(print, handoffResult.exposure, limit);
  print(`Provider preflight: ${handoffResult.preflight} coverage (no escalation inspector exists for local workspace tools); gateway grants are enforced.`);
  print('Planner (read-only):');
  handoffResult.planner.steps.forEach(item => print(step(item)));
  if (handoffResult.handoff) {
    print(`Handoff: ${HANDOFF_EVENT} -> ${handoffResult.handoff.routedTo.join(', ') || 'no matching invoker'}; files [${list(handoffResult.handoff.grantedFiles, limit)}]` +
      (handoffResult.handoff.refusedFiles.length ? `; refused outside the coder's bound [${list(handoffResult.handoff.refusedFiles, limit)}]` : ''));
    if (handoffResult.coder) {
      print(`Coder (write-file narrowed to [${list(handoffResult.handoff.grantedFiles, limit)}] of ${handoffResult.writable.length} configured):`);
      handoffResult.coder.steps.forEach(item => print(step(item)));
    }
  } else print('No handoff was made.');
  if (handoffResult.probes.length) print('Gateway check with the coder\'s token:');
  for (const probe of handoffResult.probes) print(`    write-file ${probe.path} -> HTTP ${probe.status}${probe.unchanged ? ' (file unchanged)' : ' (FILE CHANGED)'}`);
  print(`Test script: exit ${handoffResult.before} before, exit ${handoffResult.after} after.`);
  print(`Planner's reply: ${reply(handoffResult.planner.text)}`);
  if (handoffResult.coder) print(`Coder's reply: ${reply(handoffResult.coder.text)}`);
}

/** Test folders plus `node --test`, Jest and Vitest default file patterns (`*.test.js`, `*_test.js`, `test-*.js`, `test.js`). */
export const testFile = /(^|\/)(test|tests|__tests__|__snapshots__)\/|[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test(-[^/]*)?\.[cm]?[jt]sx?$/;
/** Files that decide what the test script runs: package manifests, lockfiles, tool configs, Makefile, Dockerfile. */
export const buildControl = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s|Makefile|Dockerfile)$/;

/** Summarize the runtime analysis: which authority the planner can reach through the coder. */
export function summarizeHandoffExposure(analysis: InvocationAnalysis, from = PLANNER) {
  const warnings = analysis.warnings.filter(warning => warning.caller === from);
  const values = (tool: string, field: 'resources' | 'arguments', key: string) => [...new Set(warnings
    .filter(warning => warning.capability.tool === tool).flatMap(warning => warning.capability[field][key] ?? []).map(String))].sort();
  const writes = values('write-file', 'resources', 'path');
  const direct = analysis.directGrants.filter(grant => grant.subject === from && grant.tool === 'write-file');
  const notes: string[] = [];
  if (writes.some(path => buildControl.test(path))) notes.push('includes build/CI control files: with run-script, the coder could change what the test command executes');
  if (writes.some(path => testFile.test(path))) notes.push('includes test files: the coder could weaken a test instead of fixing the code');
  return {
    message: warnings.find(warning => warning.capability.tool === 'write-file')?.message,
    statuses: [...new Set(warnings.map(warning => warning.status))],
    directWrites: direct.length,
    reachableWrites: writes,
    reachableScripts: values('run-script', 'arguments', 'script'),
    notes,
  };
}
