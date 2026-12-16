import { posix } from 'node:path';
import { parseDocument } from 'yaml';
import { stepIdentities, type WorkflowIdentityReference } from '../workflow-identities.js';
import { workflowEvents } from '../workflow-values.js';

export interface WorkflowJobSignal {
  job: string;
  executesCode: boolean;
  privileged: boolean;
  unsupported: boolean;
  /** Repository files run by a recognized step after a plain checkout. */
  executed: string[];
  /** Every string value in the job and workflow-level settings, for literal path references. */
  text: string[];
  identities: WorkflowIdentityReference[];
  /** The events that start the workflow, such as `push`. */
  events: string[];
  /** Names of the stored secrets the job can read, never their values. */
  secrets: string[];
  /** Write permissions of the job's own GitHub token, such as `id-token`, or `all`. */
  tokenWrites: string[];
  /** Literal environment name; null when the environment is an expression. */
  environment?: string | null;
}

/** Files that tools run or load implicitly. Writing any of them can never be clear. */
export const implicitlyExecutedFiles: readonly string[] = Object.freeze([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', '.yarnrc', '.yarnrc.yml', 'pnpm-lock.yaml',
  'pnpm-workspace.yaml', '.pnpmfile.cjs', 'bun.lock', 'bun.lockb', 'bunfig.toml', '.npmrc', '.nvmrc', '.node-version',
  'setup.py', 'setup.cfg', 'pyproject.toml', 'requirements*.txt', 'constraints*.txt', 'Pipfile', 'Pipfile.lock', 'poetry.lock',
  'uv.lock', 'tox.ini', 'noxfile.py', 'conftest.py', '.python-version', 'Makefile', 'makefile', 'GNUmakefile', 'CMakeLists.txt',
  'Dockerfile', 'Dockerfile.*', '*.Dockerfile', 'docker-compose*.yml', 'docker-compose*.yaml', 'compose*.yml', 'compose*.yaml',
  'Justfile', 'justfile', 'Taskfile.yml', 'Rakefile', 'Gemfile', 'Gemfile.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
  'build.rs', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradlew',
  '.tool-versions', '.envrc', '.env', '*.config.js', '*.config.cjs', '*.config.mjs', '*.config.ts', '*.config.cts', '*.config.mts',
  '.babelrc*', '.eslintrc*',
]);
/** The only file types a clear result can cover: documentation and static media that tools do not run. */
export const inertFileExtensions: readonly string[] = Object.freeze(['.md', '.markdown', '.rst', '.adoc', '.txt', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf']);
const implicitPatterns = implicitlyExecutedFiles.map(name =>
  new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
// Recognized steps that run repository manifests from the checkout root.
const command = (name: string) => new RegExp(`(?:^|[\\s;&|(])(?:${name})(?=$|[\\s;&|)])`, 'm');
const nodeInputs = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', '.yarnrc.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', 'bun.lock', 'bun.lockb', '.npmrc'];

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function referencesSecret(workflowValue: unknown): boolean {
  if (typeof workflowValue === 'string') return /\$\{\{[^}]*\bsecrets\s*(?:\.|\[)/.test(workflowValue);
  if (Array.isArray(workflowValue)) return workflowValue.some(referencesSecret);
  return record(workflowValue) && Object.values(workflowValue).some(referencesSecret);
}
/** Secret names used in expressions, as `secrets.NAME` or `secrets['NAME']`. */
function secretNames(workflowValue: unknown): string[] {
  const names = strings(workflowValue).flatMap(text => [...text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)])
    .flatMap(expression => [...expression[1]!.matchAll(/\bsecrets\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*\])/g)])
    .map(match => (match[1] ?? match[2])!);
  return [...new Set(names)];
}
function strings(value: unknown, stringValues: string[] = []): string[] {
  if (typeof value === 'string') stringValues.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, stringValues);
  else if (record(value)) for (const item of Object.values(value)) strings(item, stringValues);
  return stringValues;
}
const literal = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && !value.includes('${{') ? value.trim() : undefined;

/** A repository-relative program path such as `ci/test` or `./gradlew`; absolute, home, variable and parent paths are not. */
function relativeProgram(word: string | undefined): string | undefined {
  if (!word) return undefined;
  const path = word.startsWith('./') ? word.slice(2) : word;
  if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) return undefined;
  return word.startsWith('./') || path.includes('/') ? path : undefined;
}

function executedInputs(run: string): string[] {
  return [...literalPrograms(run), ...implicitInputs(run), ...pythonInputs(run)];
}

function literalPrograms(run: string): string[] {
  const files: string[] = [];
  for (const match of run.matchAll(/(?:^|[\s;])(?:\.\/)?([a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)*\.(?:sh|py|js|mjs|cjs|ps1))(?=$|[\s;])/g)) files.push(match[1]!);
  // Literal programs at command position, with or without an extension: `ci/test`, `./gradlew`, `bash script/build`.
  for (const segment of run.replace(/\\\r?\n/g, ' ').split(/\r?\n|;|&&|\|\||\|/)) {
    const words = segment.trim().split(/\s+/);
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
    const program = relativeProgram(/^(?:bash|sh|zsh|python3?|node)$/.test(words[0] ?? '') ? words[1] : words[0]);
    if (program) files.push(program);
  }
  return files;
}

function implicitInputs(run: string): string[] {
  const files: string[] = [];
  if (command('npm|npx|yarn|pnpm|bun').test(run)) files.push(...nodeInputs);
  if (command('make').test(run)) files.push('Makefile', 'makefile', 'GNUmakefile');
  if (command('docker\\s+(?:buildx\\s+)?build').test(run)) files.push('Dockerfile');
  return files;
}

function pythonInputs(run: string): string[] {
  const files: string[] = [];
  for (const match of run.matchAll(/(?:^|[\s;&|(])pip3?\s+install\b[^;\n&|]*?(?:-r|--requirement)\s+(?:\.\/)?([a-zA-Z0-9_./-]+)/g)) files.push(match[1]!);
  if (/(?:^|[\s;&|(])pip3?\s+install\b[^;\n&|]*?\s(?:-e\s+)?\.(?=$|[\s;&|)])/m.test(run)) files.push('setup.py', 'setup.cfg', 'pyproject.toml');
  return files;
}

type WorkflowDocument = Record<string, any>;
interface WorkflowScope { value: WorkflowDocument; branch: string; shared: string[] }
interface StepSignals { checkout: boolean; unsupported: boolean; executed: string[]; identities: WorkflowIdentityReference[] }

/** Job signals for runs of the workflow on one branch; expressions are evaluated for that branch. */
export function workflowSignals(content: string, branch: string): WorkflowJobSignal[] {
  const value = workflowDocument(content);
  if (!value) return [unrecognizedJob('unknown')];
  const scope = { value, branch, shared: strings([value.env, value.defaults]) };
  return Object.entries(value.jobs).map(([id, job]) => inspectJob(id, job, scope));
}

function workflowDocument(content: string): WorkflowDocument | undefined {
  if (Buffer.byteLength(content) > 262_144) return;
  const document = parseDocument(content, { uniqueKeys: true, strict: true });
  if (document.errors.length || document.warnings.length) return;
  try {
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    if (record(value) && record(value.jobs)) return value;
  } catch { /* Unrecognized workflows stay unsupported. */ }
}

function unrecognizedJob(job: string): WorkflowJobSignal {
  return { job, executesCode: false, privileged: false, unsupported: true, executed: [], text: [], identities: [], events: [], secrets: [], tokenWrites: [] };
}

function inspectJob(id: string, rawJob: unknown, scope: WorkflowScope): WorkflowJobSignal {
  if (!record(rawJob)) return unrecognizedJob(id);
  const job = rawJob;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const signals: StepSignals = { checkout: false, unsupported: job.uses !== undefined, executed: [], identities: [] };
  const environment = jobEnvironment(job.environment);
  for (const step of steps) inspectStep(step, { job, scope }, signals);
  return { job: id, executesCode: steps.some(executesCode), privileged: isPrivileged(job, scope.value),
    unsupported: signals.unsupported, executed: [...new Set(signals.executed)], text: [...scope.shared, ...strings(job)],
    events: Object.keys(workflowEvents(scope.value.on)), secrets: secretNames([scope.value.env, job.env, job.steps]), tokenWrites: tokenWrites(job, scope.value),
    identities: signals.identities, ...(environment === undefined ? {} : { environment }) };
}

function executesCode(step: unknown): boolean {
  return record(step) && (typeof step.run === 'string' || typeof step.uses === 'string');
}

function jobEnvironment(environmentDeclaration: unknown): string | null | undefined {
  if (environmentDeclaration === undefined) return;
  return literal(record(environmentDeclaration) ? environmentDeclaration.name : environmentDeclaration) ?? null;
}

function tokenWrites(job: WorkflowDocument, workflow: WorkflowDocument): string[] {
  // Job-level permissions replace workflow permissions. Credentials remain local to each job.
  const permissions = Object.hasOwn(job, 'permissions') ? job.permissions : workflow.permissions;
  if (permissions === 'write-all') return ['all'];
  return record(permissions) ? Object.keys(permissions).filter(name => permissions[name] === 'write') : [];
}

function isPrivileged(job: WorkflowDocument, workflow: WorkflowDocument): boolean {
  return tokenWrites(job, workflow).length > 0
    || referencesSecret(workflow.env) || referencesSecret(job.env) || referencesSecret(job.steps);
}

function inspectStep(step: unknown, { job, scope }: { job: WorkflowDocument; scope: WorkflowScope }, signals: StepSignals): void {
  if (!record(step)) {
    signals.unsupported = true;
    return;
  }
  observeCheckout(step, signals);
  signals.identities.push(...stepIdentities(step, { branch: scope.branch, env: [step.env, job.env, scope.value.env], on: scope.value.on }));
  if (typeof step.run !== 'string') return;
  if (hasWorkingDirectory(step, job, scope.value)) {
    signals.unsupported = true;
    return;
  }
  // Only literal scripts and known root manifests count after a matching checkout.
  if (signals.checkout) signals.executed.push(...executedInputs(step.run));
}

function observeCheckout(step: WorkflowDocument, signals: StepSignals): void {
  if (typeof step.uses !== 'string') return;
  // Local actions and alternate checkout locations need separate provenance.
  if (step.uses.startsWith('./')) signals.unsupported = true;
  if (!/^actions\/checkout@/.test(step.uses)) return;
  signals.checkout = !step.with || record(step.with) && !['ref', 'repository', 'path'].some(key => Object.hasOwn(step.with, key));
  if (!signals.checkout) signals.unsupported = true;
}

function hasWorkingDirectory(step: WorkflowDocument, job: WorkflowDocument, workflow: WorkflowDocument): boolean {
  return step['working-directory'] !== undefined || job.defaults?.run?.['working-directory'] !== undefined
    || workflow.defaults?.run?.['working-directory'] !== undefined;
}

const escapeExpression = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A literal mention of the file, a parent directory, or a glob over its extension. */
export function mentions(texts: readonly string[], path: string): boolean {
  const parents: string[] = [];
  for (let parentDirectory = posix.dirname(path); parentDirectory !== '.' && parentDirectory !== '/'; parentDirectory = posix.dirname(parentDirectory)) parents.push(parentDirectory);
  const file = new RegExp(`(?:^|[^A-Za-z0-9_.-])(?:\\./)?${escapeExpression(path)}(?![A-Za-z0-9_./-])`);
  const folders = parents.map(ancestorDirectory => new RegExp(`(?:^|[^A-Za-z0-9_.-])(?:\\./)?${escapeExpression(ancestorDirectory)}/?(?![A-Za-z0-9_.-]|/[A-Za-z0-9_.-])`));
  const extension = posix.extname(path);
  return texts.some(text => file.test(text) || folders.some(folder => folder.test(text)) || !!extension && text.includes(`*${extension}`));
}
/** Why a writable path cannot be called inert, or undefined when it is documentation/static content. */
export function activeReason(path: string): string | undefined {
  if (path.startsWith('.github/')) return `${path} is a workflow or action definition.`;
  const name = posix.basename(path);
  if (implicitPatterns.some(pattern => pattern.test(name))) return `${path} is a manifest or configuration file that tools run or load implicitly.`;
  if (!inertFileExtensions.includes(posix.extname(name).toLowerCase())) return `${path} may be run or loaded by repository code.`;
  return undefined;
}
