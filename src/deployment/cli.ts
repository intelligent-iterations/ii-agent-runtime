#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extname, join } from 'node:path';
import { createStarter, starterSummary, StarterRefusal, STARTER_HARNESSES, STARTER_TEMPLATE_FOLDERS, type StarterHarness } from '../init/create-starter.js';
import { compileConfigurationText, parseConfigurationText, type CompiledConfiguration } from '../configuration/runtime-configuration.js';
import { compileDeployment, writeDeployment } from './compile-deployment.js';
import { isRuntimeConfiguration, runtimeHost } from './runtime-host.js';
import { validateDeploymentInfrastructure, planDeployment, applyDeployment } from './deployment-operations.js';
import { painter, terminalColor } from '../init/terminal-style.js';
import { terminalText } from '../permissions/format-preflight-report.js';
import { openConsole } from '../console/console-command.js';

const commands = {
  init: { usage: 'init [directory] [--harness <stand-in|codex>]', description: 'Write a starter runtime into a new directory. Default: agent-runtime. --harness codex writes a Codex starter.', flags: ['harness'], required: [] },
  compile: { usage: 'compile <runtime.yaml|host-declaration.json> --output-directory <directory>', description: 'Compile the execution host that a runtime configuration or a host declaration declares.', flags: ['output-directory'], required: ['output-directory'] },
  validate: { usage: 'validate <directory>', description: 'Validate infrastructure against provider schemas.', flags: [], required: [] },
  plan: { usage: 'plan <directory> [--destroy]', description: 'Save an infrastructure plan and review digest.', flags: ['destroy'], required: [] },
  apply: { usage: 'apply <directory> --plan-digest <digest>', description: 'Apply a reviewed saved plan. Changes infrastructure.', flags: ['plan-digest'], required: ['plan-digest'] },
  console: { usage: 'console [--history <directory>]... [--config <path>]... [--port <port>]',
    description: 'Open a local dashboard of runtimes, runs, permissions and environments from run journals and configuration files.',
    flags: ['history', 'config', 'port'], required: [] },
} as const;
type Command = keyof typeof commands;
class UsageError extends Error {}
const args = process.argv.slice(2);
/** The starters ship in templates/, one level above the folder holding the compiled CLI. */
const starterTemplates = fileURLToPath(new URL('../../templates/', import.meta.url));
const argumentOptions = {
  'output-directory': { type: 'string' }, 'plan-digest': { type: 'string' },
  destroy: { type: 'boolean' }, harness: { type: 'string' }, help: { type: 'boolean', short: 'h' }, format: { type: 'string' },
  history: { type: 'string', multiple: true }, config: { type: 'string', multiple: true },
  port: { type: 'string' },
} as const;
// Read the requested format even when strict argument parsing will report an error.
const jsonErrors = parseArgs({ args, options: argumentOptions, allowPositionals: true, strict: false }).values.format === 'json';
function help(command?: Command): string {
  return ['II Agent Runtime | Execution-host infrastructure', '',
    ...(command ? [`Usage: ii-agent-runtime ${commands[command].usage}`, '', commands[command].description] : [
      'Usage: ii-agent-runtime <command> [options]', '',
      ...Object.entries(commands).map(([name, spec]) => `  ${name.padEnd(10)} ${spec.description}`),
      '', 'Workflow: compile -> validate -> plan -> review saved plan -> apply',
    ]), '', 'Options:',
    '  --format <text|json>  Choose result and error format. Help is always text.',
    '                        Default: text in terminals, legacy output when redirected.',
    '  -h, --help            Show help. Use <command> --help for command syntax.', '',
    'Exit status: 0 success, 1 operation failed, 2 invalid arguments.',
    'Permissions preflight is a library API. Schema validation is not a security assessment.',
  ].join('\n');
}
type CommandOptions = ReturnType<typeof parseDeploymentArguments>['values'];
type Output = (result: unknown, lines: string[]) => void;

async function main(): Promise<void> {
  const { values, positionals } = parseDeploymentArguments();
  const [name, path] = positionals;
  if (!name && (values.help || process.argv.length === 2)) {
    console.log(help());
    return;
  }
  if (!isCommand(name)) throw new UsageError('Specify a supported command: init, compile, validate, plan, apply, console');
  if (values.help) {
    console.log(help(name));
    return;
  }
  if (name === 'init') {
    if (positionals.length > 2) throw new UsageError(`Usage: ii-agent-runtime ${commands.init.usage}`);
    validateCommandFlags(name, values);
    initialize(path ?? 'agent-runtime', starterHarness(values.harness), values);
    return;
  }
  if (name === 'console') {
    if (positionals.length > 1) throw new UsageError(`Usage: ii-agent-runtime ${commands.console.usage}`);
    validateCommandFlags(name, values);
    if (values.port !== undefined && !/^[1-9][0-9]{0,4}$/.test(values.port) || Number(values.port) > 65_535)
      throw new UsageError('--port must be a whole number from 1 to 65535');
    await openConsole(values, line => console.log(terminalText(line)));
    return;
  }
  if (!path || positionals.length !== 2) throw new UsageError(`Usage: ii-agent-runtime ${commands[name].usage}`);
  validateCommandFlags(name, values);
  await executeCommand(name, path, values);
}

function parseDeploymentArguments() {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: argumentOptions });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'Invalid arguments');
  }
  const { format } = parsed.values;
  if (format !== undefined && !['text', 'json'].includes(format)) throw new UsageError('--format must be text or json');
  return parsed;
}

function isCommand(name: string | undefined): name is Command {
  return name !== undefined && Object.hasOwn(commands, name);
}

function validateCommandFlags(command: Command, values: CommandOptions): void {
  const spec = commands[command];
  for (const flag of Object.keys(values)) {
    if (!['format', 'help', ...spec.flags].includes(flag)) throw new UsageError(`--${flag} is not valid for ${command}`);
  }
  for (const flag of spec.required) {
    if (!values[flag]) throw new UsageError(`Missing --${flag}. Usage: ii-agent-runtime ${spec.usage}`);
  }
}

async function executeCommand(command: Command, path: string, values: CommandOptions): Promise<void> {
  const text = values.format === 'text' || values.format === undefined && process.stdout.isTTY;
  const emit: Output = (result, lines) => console.log(text
    ? ['II Agent Runtime | Execution-host infrastructure', '', ...lines.map(terminalText)].join('\n')
    : JSON.stringify(result));

  if (command === 'compile') {
    compile(path, values['output-directory']!, emit);
    return;
  }
  const options = { directory: path, environment: Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
  if (command === 'validate') {
    await validateDeploymentInfrastructure(options);
    if (!text && values.format === undefined) console.log('Infrastructure schema validation passed');
    else emit({ status: 'passed', validation: 'infrastructure-schema' }, [
      'SCHEMA VALIDATION PASSED', `Directory: ${path}`, 'Next: create and review an infrastructure plan.',
      'Schema validation does not establish effective permissions or cloud compatibility.',
    ]);
  } else if (command === 'plan') {
    const planReceipt = await planDeployment(options, values.destroy ? 'destroy' : 'apply');
    emit(planReceipt, ['PLAN SAVED', `Intent: ${planReceipt.intent}`, `Plan digest: ${planReceipt.planDigest}`,
      `Directory: ${path}`, 'Review deployment.tfplan before applying with --plan-digest.']);
  } else {
    const deploymentResult = await applyDeployment(options, values['plan-digest']!);
    emit(deploymentResult, ['PLAN APPLIED', `Intent: ${deploymentResult.intent}`, `Directory: ${path}`,
      `Outputs: ${JSON.stringify(deploymentResult.outputs)}`]);
  }
}

function starterHarness(requested: string | undefined): StarterHarness {
  if (requested === undefined) return 'stand-in';
  if (!(STARTER_HARNESSES as readonly string[]).includes(requested)) throw new UsageError(`--harness must be ${STARTER_HARNESSES.join(' or ')}`);
  return requested as StarterHarness;
}

function initialize(directory: string, harness: StarterHarness, values: CommandOptions): void {
  createStarter({ templateDirectory: join(starterTemplates, STARTER_TEMPLATE_FOLDERS[harness]), directory });
  console.log(values.format === 'json' ? JSON.stringify({ status: 'created', directory }) : starterSummary(directory, harness, painter(terminalColor(process.env, process.stdout))));
}

function compile(path: string, directory: string, emit: Output): void {
  const { declaration, runtime } = readDeclaration(path);
  const artifact = compileDeployment(runtime ? runtimeHost(runtime) : declaration);
  writeDeployment(directory, artifact);
  const { id, revision } = runtime?.configuration ?? {};
  emit({ provider: artifact.provider, configurationDigest: artifact.configurationDigest,
    ...(runtime ? { runtime: id, revision, setupDigest: runtime.setupDigest } : {}) }, [
    'COMPILED', ...(runtime ? [`Runtime: ${id}, revision ${revision}`, `Setup: ${runtime.setupDigest}`] : []),
    `Provider: ${artifact.provider}`, `Configuration: ${artifact.configurationDigest}`,
    `Directory: ${directory}`, 'Next: validate the compiled directory before planning.',
    'Compilation does not validate provider schemas or deploy infrastructure.',
  ]);
}

/** A runtime configuration is validated in full, so a mistake anywhere in the file stops the host from being compiled. */
function readDeclaration(path: string): { declaration: unknown; runtime?: CompiledConfiguration } {
  const source = readFileSync(path, 'utf8');
  const format = ['.yaml', '.yml'].includes(extname(path).toLowerCase()) ? 'yaml' : 'json';
  let declaration: unknown;
  try { declaration = format === 'yaml' ? parseConfigurationText(source, format) : JSON.parse(source); }
  catch (error) { throw format === 'yaml' ? error : Error('Execution-host declaration must be valid JSON.'); }
  return isRuntimeConfiguration(declaration) ? { declaration, runtime: compileConfigurationText(source, format) } : { declaration };
}

main().catch(error => {
  const usage = error instanceof UsageError;
  const message = error instanceof Error ? error.message : 'Deployment failed';
  console.error(jsonErrors ? JSON.stringify({ error: { code: usage ? 'INVALID_ARGUMENTS' : 'OPERATION_FAILED', message } })
    : error instanceof StarterRefusal ? terminalText(message)
    : `Error: ${terminalText(message)}${usage ? '\nRun ii-agent-runtime --help for usage.' : ''}`);
  process.exitCode = usage ? 2 : 1;
});
