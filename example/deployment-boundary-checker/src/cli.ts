import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { localRunHistory } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { WorkflowIdentityAssessor } from '@intelligent-iterations/ii-agent-runtime/tools';
import { loadAgent, singleScope } from './grants/agent-grants.js';
import { checkGcpTokenFile, gcpServiceAccounts } from './evidence/service-account-evidence.js';
import { checkoutOf, githubWorkflows, localWorkflows } from './evidence/repository-workflow-evidence.js';
import { checkBoundary, requireWorkflowFiles, type BoundaryResult } from './preflight/deployment-boundary-preflight.js';
import { renderComparison, renderResult } from './preflight/boundary-report.js';
import type { BoundaryTelemetry } from './runtime.js';

const usage = `Usage: deployment-boundary-checker --grants <file> [--compare <file>] (--workflows <dir> | --github)
                                    [--gcp-token-file <path>] [--report] [--json]

Answers: can this coding agent change anything that runs with deployment credentials?

  --grants <file>          Trusted module exporting { subject, tools, grants } built with defineTool/createGrant.
                           Keep it in this folder's agents/ so it uses the checker's installed runtime
  --compare <file>         A second grants module, shown side by side with the first
  --workflows <dir>        Read workflow files from a local checkout, for example /path/to/repo/.github/workflows
  --github                 Read the branch's current workflows and Actions settings from GitHub (read-only).
                           Needs a token in GITHUB_TOKEN, for example GITHUB_TOKEN=$(gh auth token)
  --gcp-token-file <path>  Absolute path to a file holding a GCP OAuth access token for a reader (for example
                           gcloud auth print-access-token). Assesses the GCP service accounts that deploy jobs use
  --report                 Also print the full runtime preflight report
  --json                   Print machine-readable results

Without --gcp-token-file, the GCP service accounts deploy jobs use are listed but their authority is not
assessed. Identities from other clouds are always listed, never assessed.

Exit codes: 0 no recognized path, 1 path found, 2 can't tell, 64 usage or configuration error.
With --compare, the exit code describes the --compare configuration.

Each grants file checked is one run in the local run history, which the console reads.
II_RUNTIME_HISTORY_DIR=<dir> moves it; II_RUNTIME_HISTORY_DISABLED=1 keeps none.

npm run demo checks agents/broad.ts and agents/restricted.ts against the public repository
GoogleCloudPlatform/secrets-store-csi-driver-provider-gcp on GitHub: GITHUB_TOKEN=$(gh auth token) npm run demo`;

/** Argument mistakes: the usage text follows the message. */
class UsageError extends Error {}
/** A missing setting. The message is one line that names the setting and the fix, and nothing follows it. */
class SettingError extends Error {}
const label = (file: string) => basename(file).replace(/\.[cm]?[jt]s$/, '');

interface CheckCommand {
  files: string[];
  workflowSource: { kind: 'local'; directory: string } | { kind: 'github'; token: string };
  tokenFile: string | undefined;
  telemetry: BoundaryTelemetry;
  report: boolean;
  json: boolean;
}
interface BoundaryRun { label: string; result: BoundaryResult }
interface CommandEvidence {
  identity: Record<string, WorkflowIdentityAssessor>;
  warnings: Set<string>;
  notes: Set<string>;
}

async function main(argv: string[]): Promise<number> {
  const command = parseCommand(argv);
  if (!command) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  const evidence = configureEvidence(command.tokenFile);
  const runs: BoundaryRun[] = [];
  for (const file of command.files) runs.push(await inspectAgent(file, command, evidence));
  printRuns(runs, command, evidence);
  const answer = runs.at(-1)!.result.answer;
  return answer === 'yes' ? 1 : answer === 'unknown' ? 2 : 0;
}

function parseCommand(argv: string[]): CheckCommand | undefined {
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
    grants: { type: 'string' }, compare: { type: 'string' }, workflows: { type: 'string' }, github: { type: 'boolean' },
    'gcp-token-file': { type: 'string' }, report: { type: 'boolean' }, json: { type: 'boolean' },
    help: { type: 'boolean' } } });
  if (values.help) return;
  if (!values.grants) throw new UsageError('--grants is required');
  if (!values.workflows === !values.github) throw new UsageError('Choose exactly one of --workflows or --github');
  const tokenFile = values['gcp-token-file'];
  if (tokenFile !== undefined && !isAbsolute(tokenFile)) throw new UsageError('--gcp-token-file must be an absolute path');
  const workflowSource: CheckCommand['workflowSource'] = values.workflows
    ? { kind: 'local', directory: values.workflows }
    : { kind: 'github', token: githubToken() };
  return { files: values.compare ? [values.grants, values.compare] : [values.grants], workflowSource, tokenFile,
    telemetry: { file: process.env.II_TELEMETRY_FILE, history: localRunHistory(checkerFolder()) },
    report: values.report === true, json: values.json === true };
}

/** This checker's folder, from src/cli.ts or the compiled dist/src/cli.js. Its run history is kept under its path. */
function checkerFolder(): string {
  let folder = import.meta.dirname;
  while (!existsSync(join(folder, 'package.json')) && dirname(folder) !== folder) folder = dirname(folder);
  return folder;
}

function githubToken(): string {
  const token = process.env.GITHUB_TOKEN;
  if (token) return token;
  throw new SettingError(process.env.npm_lifecycle_event === 'demo'
    ? "GITHUB_TOKEN is not set: the demo reads the repository's workflows from GitHub with your token. Run: GITHUB_TOKEN=$(gh auth token) npm run demo"
    : 'GITHUB_TOKEN is not set: --github reads workflows from GitHub with a token. Put GITHUB_TOKEN=$(gh auth token) before the command.');
}

function configureEvidence(tokenFile: string | undefined): CommandEvidence {
  if (tokenFile) checkGcpTokenFile(tokenFile);
  const notes = new Set<string>();
  return { identity: tokenFile ? { gcp: gcpServiceAccounts(tokenFile, notes) } : {}, notes, warnings: new Set<string>() };
}

async function inspectAgent(file: string, { workflowSource: source, telemetry }: CheckCommand, evidence: CommandEvidence): Promise<BoundaryRun> {
  const agent = await loadAgent(file);
  const workflows = source.kind === 'local'
    ? localEvidence({ file, directory: source.directory, agent }, evidence.warnings)
    : githubWorkflows(source.token, evidence.notes);
  const boundaryResult = await checkBoundary({ agent, workflows, telemetry,
    ...(Object.keys(evidence.identity).length ? { workflowIdentity: evidence.identity } : {}) });
  if (source.kind === 'github') requireWorkflowFiles(boundaryResult, file);
  return { label: label(file), result: boundaryResult };
}

function localEvidence({ file, directory, agent }: { file: string; directory: string; agent: Awaited<ReturnType<typeof loadAgent>> },
  warnings: Set<string>) {
  const scope = singleScope(agent);
  const workflows = localWorkflows(directory, scope);
  const checkout = checkoutOf(directory);
  if (checkout.repository && checkout.repository.toLowerCase() !== scope.repository.toLowerCase())
    warnings.add(`Warning: ${directory} is from ${checkout.repository}, but ${file} grants writes to ${scope.repository}. Set repository in ${file}.`);
  if (checkout.branch && checkout.branch !== scope.branch)
    warnings.add(`Warning: ${directory} is checked out on ${checkout.branch}; its workflows are checked as ${scope.branch} from ${file}.`);
  return workflows;
}

function printRuns(runs: BoundaryRun[], command: CheckCommand, evidence: CommandEvidence): void {
  for (const warning of evidence.warnings) process.stderr.write(`${warning}\n`);
  if (command.json) {
    process.stdout.write(JSON.stringify(runs.map(({ label, result }) => ({ label, subject: result.subject, answer: result.answer,
      admission: result.admission, writable: result.writable, inspected: result.inspected, check: result.execution, report: result.report })), null, 2) + '\n');
  } else {
    const options = { report: command.report, designated: Object.keys(evidence.identity) };
    const output = runs.length > 1 ? renderComparison(runs, options) : renderResult(runs[0]!.result, options);
    process.stdout.write(output + '\n');
    if (!evidence.identity.gcp) process.stderr.write('\nNote: without --gcp-token-file, GCP service accounts that deploy jobs use are listed but not assessed.\n');
    if (command.workflowSource.kind === 'local') process.stderr.write('Note: local workflow files carry no Actions settings, so Actions is treated as enabled.\n');
  }
  for (const note of evidence.notes) process.stderr.write(`Note: ${note}\n`);
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
  // Argument, setup and configuration problems only. Provider errors never reach here: preflight reports them as unknown.
  const argument = error instanceof UsageError || /^ERR_PARSE_ARGS/.test(String((error as { code?: unknown })?.code));
  const after = argument ? `\n${usage}\n` : error instanceof SettingError ? '' : 'Run with --help for usage.\n';
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${after}`);
  process.exitCode = 64;
});
