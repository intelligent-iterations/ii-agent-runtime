import { Ajv, type ValidateFunction } from 'ajv';
import { canonicalJson } from '../configuration/configuration-json.js';
import type { CredentialBinding, CredentialResolutionContext } from './credential-bindings.js';

export type ToolScalar = string | number | boolean;
export type ToolConstraints = Readonly<Record<string, readonly ToolScalar[]>>;
export interface ToolContext extends CredentialResolutionContext { subject: string }
/** Resolved only outside the sandbox. All values are treated as sensitive. */
export interface ToolCredential { values: Readonly<Record<string, string>>; expiresAt: number }
/** The name, inputs and resource scope declared by a trusted adapter. */
export interface ToolOperationDefinition {
  provider: string;
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Top-level input fields that identify the operation's resource scope. */
  resourceFields: readonly string[];
}

/** A declared operation bound to its trusted executor. */
export interface ToolOperation extends ToolOperationDefinition {
  execute(toolArguments: Readonly<Record<string, unknown>>, credential: ToolCredential, context: ToolContext): Promise<unknown>;
}
export interface ToolDefinition {
  readonly name: string;
  readonly provider: string;
  readonly operation: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly resourceFields: readonly string[];
}
export interface ToolGrant {
  readonly subject: string;
  readonly tool: string;
  readonly resources: ToolConstraints;
  readonly arguments: ToolConstraints;
}
export class ToolError extends Error {
  constructor(readonly code: string) { super(code); }
}
interface ToolBinding {
  credential: CredentialBinding;
  execute: ToolOperation['execute'];
  validate: ValidateFunction;
}
const bindings = new WeakMap<ToolDefinition, ToolBinding>();
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/;
const field = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
function onlyKeys(input: object, allowed: readonly string[]): void {
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new ToolError('TOOL_UNSUPPORTED_FIELD');
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
export function toolSnapshot<T>(value: T): T {
  try { return freeze(JSON.parse(canonicalJson(value)) as T); }
  catch { throw new ToolError('TOOL_INVALID_DATA'); }
}
function named(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !identifier.test(value)) throw new ToolError('TOOL_INVALID_NAME');
}

/** Defines one bounded external operation. The returned descriptor contains no key or resolver. */
export function defineTool(toolDefinition: { name: string; operation: ToolOperation; credential: CredentialBinding }): ToolDefinition {
  named(toolDefinition.name); named(toolDefinition.operation.provider); named(toolDefinition.operation.id);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(toolDefinition.name)) throw new ToolError('TOOL_INVALID_NAME');
  const operation = toolDefinition.operation;
  const schema = operationSchema(operation);
  const validate = compileToolSchema(schema);
  const credential = toolCredentialBinding(toolDefinition.credential, operation.provider);
  const tool = toolSnapshot({ name: toolDefinition.name, provider: operation.provider, operation: operation.id,
    description: operation.description, inputSchema: schema, resourceFields: [...operation.resourceFields] });
  bindings.set(tool, { credential, execute: operation.execute.bind(operation), validate });
  return tool;
}

function operationSchema(operation: ToolOperation): Record<string, unknown> {
  if (typeof operation.execute !== 'function' || typeof operation.description !== 'string' || operation.description.length > 2048 ||
      operation.inputSchema.type !== 'object' || operation.inputSchema.additionalProperties !== false) throw new ToolError('TOOL_INVALID_OPERATION');
  const schema = toolSnapshot(operation.inputSchema);
  validateResourceFields(operation.resourceFields, schema);
  return schema;
}

function validateResourceFields(fields: readonly string[], schema: Record<string, unknown>): void {
  const properties = schema.properties as Record<string, unknown> | undefined;
  const required = schema.required;
  if (!properties || !Array.isArray(required) || !Array.isArray(fields) || new Set(fields).size !== fields.length ||
      fields.some(key => !field.test(key) || forbidden.has(key) || !Object.hasOwn(properties, key) || !required.includes(key)))
    throw new ToolError('TOOL_INVALID_RESOURCES');
}

function compileToolSchema(schema: Record<string, unknown>): ValidateFunction {
  try {
    return new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false }).compile(schema);
  } catch { throw new ToolError('TOOL_INVALID_SCHEMA'); }
}

function toolCredentialBinding(credentialBinding: CredentialBinding, provider: string): CredentialBinding {
  const credential = toolSnapshot(credentialBinding);
  onlyKeys(credential, ['provider', 'resource', 'key', 'assignment']);
  for (const value of [credential.provider, credential.resource, credential.key, credential.assignment]) named(value);
  if (credential.provider !== provider) throw new ToolError('TOOL_CREDENTIAL_PROVIDER');
  return credential;
}

/** Trusted configuration identity. References only; never resolved values or executor code. */
export function toolCredentialReferences(tools: readonly ToolDefinition[]): readonly CredentialBinding[] {
  return Object.freeze(tools.map(tool => {
    const binding = bindings.get(tool);
    if (!binding) throw new ToolError('TOOL_UNREGISTERED');
    return binding.credential;
  }));
}

function constraints(requestedConstraints: ToolConstraints, allowed: readonly string[]): ToolConstraints {
  const constraintSnapshot = toolSnapshot(requestedConstraints);
  if (!constraintSnapshot || Array.isArray(constraintSnapshot) || typeof constraintSnapshot !== 'object') throw new ToolError('TOOL_INVALID_CONSTRAINT');
  for (const [key, values] of Object.entries(constraintSnapshot)) {
    if (!allowed.includes(key) || forbidden.has(key) ||
        !validConstraintValues(values)) throw new ToolError('TOOL_INVALID_CONSTRAINT');
  }
  return constraintSnapshot;
}
function validConstraintValues(values: readonly ToolScalar[]): boolean {
  return Array.isArray(values) && values.length > 0 && values.length <= 256 && !values.some(invalidConstraintValue);
}

function invalidConstraintValue(value: ToolScalar): boolean {
  if (typeof value === 'string') return value.length > 2048 || value.includes('*');
  if (typeof value === 'number') return !Number.isFinite(value);
  return typeof value !== 'boolean';
}

/** Exact finite sets only. No glob interpretation or implicit resource wildcard. */
export function createGrant(grantInput: { subject: string; tool: ToolDefinition; resources: ToolConstraints; arguments?: ToolConstraints }): ToolGrant {
  onlyKeys(grantInput, ['subject', 'tool', 'resources', 'arguments']);
  named(grantInput.subject);
  if (!bindings.has(grantInput.tool)) throw new ToolError('TOOL_UNREGISTERED');
  const resources = constraints(grantInput.resources, grantInput.tool.resourceFields);
  if (grantInput.tool.resourceFields.some(key => !Object.hasOwn(resources, key))) throw new ToolError('TOOL_MISSING_RESOURCE_CONSTRAINT');
  const argumentFields = Object.keys(grantInput.tool.inputSchema.properties as object).filter(key => !grantInput.tool.resourceFields.includes(key));
  const args = constraints(grantInput.arguments ?? {}, argumentFields);
  return toolSnapshot({ subject: grantInput.subject, tool: grantInput.tool.name, resources, arguments: args });
}

/** Narrow one complete clause; never combine independent grants into a broader cross-product. */
export function narrowGrant(parentGrant: ToolGrant, narrowedConstraints: { resources?: ToolConstraints; arguments?: ToolConstraints }): ToolGrant {
  onlyKeys(narrowedConstraints, ['resources', 'arguments']);
  const narrow = (outer: ToolConstraints, inner: ToolConstraints) => {
    for (const [key, values] of Object.entries(outer)) {
      if (!inner[key] || inner[key]!.some(value => !values.includes(value))) throw new ToolError('TOOL_GRANT_WIDENING');
    }
  };
  const resources = constraints(narrowedConstraints.resources ?? parentGrant.resources, Object.keys(parentGrant.resources));
  const args = constraints(narrowedConstraints.arguments ?? parentGrant.arguments, Object.keys(narrowedConstraints.arguments ?? parentGrant.arguments));
  narrow(parentGrant.resources, resources); narrow(parentGrant.arguments, args);
  return toolSnapshot({ ...parentGrant, resources, arguments: args });
}

export interface ToolSession {
  readonly subject: string;
  readonly tools: readonly ToolDefinition[];
  readonly grants: readonly ToolGrant[];
  invoke(tool: string, toolArguments: unknown, signal?: AbortSignal): Promise<unknown>;
}
interface ToolSessionOptions {
  subject: string;
  tools: readonly ToolDefinition[];
  grants: readonly ToolGrant[];
  context: CredentialResolutionContext;
  resolveCredential(reference: Readonly<CredentialBinding>, context: ToolContext): Promise<ToolCredential>;
}

interface InvocationSession {
  tools: Map<string, ToolDefinition>;
  grants: readonly ToolGrant[];
  context: ToolContext;
  resolveCredential: ToolSessionOptions['resolveCredential'];
}
interface ToolCall { name: string; raw: unknown; signal: AbortSignal | undefined }

/** Call from the trusted supervisor. The subject is fixed for the whole session. */
export function createToolSession(sessionOptions: ToolSessionOptions): ToolSession {
  named(sessionOptions.subject);
  const tools = registeredTools(sessionOptions.tools);
  const grants = sessionGrants(sessionOptions, tools);
  const context = sessionContext(sessionOptions);
  const session: InvocationSession = { tools, grants, context, resolveCredential: sessionOptions.resolveCredential };
  return Object.freeze({
    subject: sessionOptions.subject,
    tools: Object.freeze([...tools.values()].filter(tool => grants.some(grant => grant.tool === tool.name))),
    grants: Object.freeze(grants),
    invoke: (name: string, rawArguments: unknown, signal?: AbortSignal) => invokeTool({ name, raw: rawArguments, signal }, session),
  });
}

function registeredTools(toolDefinitions: readonly ToolDefinition[]): Map<string, ToolDefinition> {
  const tools = new Map(toolDefinitions.map(tool => [tool.name, tool]));
  if (tools.size !== toolDefinitions.length || tools.size > 128 || toolDefinitions.some(tool => !bindings.has(tool)))
    throw new ToolError('TOOL_INVALID_SET');
  return tools;
}

function sessionGrants({ grants, subject }: ToolSessionOptions, tools: Map<string, ToolDefinition>): ToolGrant[] {
  return grants.map(grant => {
    onlyKeys(grant, ['subject', 'tool', 'resources', 'arguments']);
    const tool = tools.get(grant.tool);
    if (!tool) throw new ToolError('TOOL_UNKNOWN_GRANT');
    return createGrant({ subject: grant.subject, tool, resources: grant.resources, arguments: grant.arguments });
  }).filter(grant => grant.subject === subject);
}

function sessionContext({ context, subject }: ToolSessionOptions): ToolContext {
  if (!(context.signal instanceof AbortSignal) || !Number.isSafeInteger(context.deadlineMs) ||
      context.deadlineMs <= Date.now() || context.deadlineMs - Date.now() > 2_147_483_647) throw new ToolError('TOOL_INTERRUPTED');
  const session = Object.freeze({ ...context, subject,
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(1, context.deadlineMs - Date.now()))]) });
  assertActive(session);
  return session;
}

function assertActive({ signal, deadlineMs }: ToolContext): void {
  if (!(signal instanceof AbortSignal) || signal.aborted || !Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now())
    throw new ToolError('TOOL_INTERRUPTED');
}

async function invokeTool(call: ToolCall, session: InvocationSession): Promise<unknown> {
  const { name, raw: rawArguments, signal } = call;
  const context = Object.freeze({ ...session.context,
    signal: signal ? AbortSignal.any([session.context.signal, signal]) : session.context.signal });
  assertActive(context);
  const tool = session.tools.get(name);
  const binding = tool && bindings.get(tool);
  if (!binding) throw new ToolError('TOOL_DENIED');
  const input = toolSnapshot(rawArguments);
  if (!binding.validate(input)) throw new ToolError('TOOL_INVALID_INPUT');
  const args = input as Record<string, unknown>;
  requireGrant(name, args, session.grants);
  return invokeGrantedOperation(binding, args, { context, resolveCredential: session.resolveCredential });
}

function requireGrant(name: string, args: Record<string, unknown>, grants: readonly ToolGrant[]): void {
  const matches = (clause: ToolConstraints) => Object.entries(clause).every(([key, values]) =>
    Object.hasOwn(args, key) && values.includes(args[key] as ToolScalar));
  if (!grants.some(grant => grant.tool === name && matches(grant.resources) && matches(grant.arguments)))
    throw new ToolError('TOOL_DENIED');
}

async function invokeGrantedOperation(binding: ToolBinding, args: Record<string, unknown>,
  { context, resolveCredential }: Pick<InvocationSession, 'context' | 'resolveCredential'>): Promise<unknown> {
  const { signal } = context;
  try {
    const credential = toolSnapshot(await bounded(() => resolveCredential(binding.credential, context), signal));
    assertActive(context);
    if (!validCredential(credential)) throw Error('invalid credential');
    const toolResult = await bounded(() => binding.execute(args, credential, context), signal);
    assertActive(context);
    assertSafeOutput(toolResult, credential);
    return toolSnapshot(toolResult);
  } catch { throw new ToolError('TOOL_EXECUTION_FAILED'); }
}

function validCredential(credential: ToolCredential): boolean {
  return !!credential && Number.isFinite(credential.expiresAt) && credential.expiresAt > Date.now()
    && !!credential.values && Object.keys(credential.values).length > 0
    && Object.values(credential.values).every(value => typeof value === 'string' && !!value);
}

function assertSafeOutput(toolOutput: unknown, credential: ToolCredential): void {
  const encoded = canonicalJson(toolOutput);
  if (Buffer.byteLength(encoded) > 1_048_576 || Object.values(credential.values).some(value =>
    encoded.includes(value) || encoded.includes(Buffer.from(value).toString('base64')) ||
    encoded.includes(JSON.stringify(value).slice(1, -1)))) throw Error('unsafe tool output');
}

async function bounded<Result>(operation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
  let onAbort: (() => void) | undefined;
  try {
    if (signal.aborted) throw new ToolError('TOOL_INTERRUPTED');
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      onAbort = () => reject(new ToolError('TOOL_INTERRUPTED'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}
