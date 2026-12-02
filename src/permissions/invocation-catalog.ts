import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { canonicalJson } from '../configuration/configuration-json.js';

export type InvocationScalar = string | number | boolean;
export type InvocationConstraints = Readonly<Record<string, readonly InvocationScalar[]>>;
/** Application-owned declaration, not a verified or enforced activation rule. */
export interface Invoker {
  id: string;
  event: string;
  match: InvocationConstraints;
  /** Opaque requirements such as approval or an admission policy; never assumed satisfied. */
  conditions?: readonly string[];
}
export interface InvocationToolEffect {
  event: string;
  /** Event fields are fixed values or copied from a named scalar tool input. */
  fields: Readonly<Record<string, { input: string } | { values: readonly InvocationScalar[] }>>;
}
export interface InvocationTool { name: string; effects?: readonly InvocationToolEffect[] }
/** Analysis metadata only. This does not create or enforce an executable grant. */
export interface InvocationGrant {
  subject: string;
  tool: string;
  resources: InvocationConstraints;
  arguments: InvocationConstraints;
  conditions?: readonly string[];
}
export interface InvocationCatalog {
  agents: readonly { id: string; invokers: readonly Invoker[] }[];
  tools: readonly InvocationTool[];
  grants: readonly InvocationGrant[];
}
export interface InvocationEdge {
  caller: string;
  callee: string;
  tool: string;
  grantIndex: number;
  invoker: string;
  event: string;
  status: 'declared' | 'conditional' | 'unknown';
  conditions: readonly string[];
  unknownFields: readonly string[];
}
export interface InvocationWarning {
  caller: string;
  callee: string;
  path: readonly InvocationEdge[];
  capability: InvocationGrant;
  status: InvocationEdge['status'];
  conditions: readonly string[];
  message: string;
}
export interface InvocationAnalysis {
  basis: 'user-declared';
  exhaustive: false;
  truncated: boolean;
  directGrants: readonly InvocationGrant[];
  edges: InvocationEdge[];
  warnings: InvocationWarning[];
  unknownEffects: { subject: string; tool: string }[];
}
const schema = JSON.parse(readFileSync(new URL('../../schemas/invocation-catalog.json', import.meta.url), 'utf8'));
const validate = new Ajv({ strict: true, allowUnionTypes: true }).compile<InvocationCatalog>(schema);
const unique = (values: readonly string[]) => [...new Set(values)];
const status = (unknown: boolean, conditions: readonly string[]): InvocationEdge['status'] =>
  unknown ? 'unknown' : conditions.length ? 'conditional' : 'declared';

const MAX_GRAPH_ENTRIES = 4096;

/** Pure, offline advisory analysis. Never resolves credentials, starts Runs or changes grants. */
export function analyzeInvocations(catalogDeclaration: InvocationCatalog): InvocationAnalysis {
  const { catalog, tools } = validateCatalog(catalogDeclaration);
  const report: InvocationAnalysis = { basis: 'user-declared', exhaustive: false, truncated: false,
    directGrants: catalog.grants, edges: [], warnings: [], unknownEffects: [] };
  collectInvocationEdges(catalog, tools, report);
  collectInvocationWarnings(catalog, report);
  return report;
}

function validateCatalog(catalogDeclaration: InvocationCatalog) {
  const catalog: unknown = JSON.parse(canonicalJson(catalogDeclaration));
  if (!validate(catalog)) throw new Error(`INVOCATION_SCHEMA:${validate.errors?.[0]?.instancePath}`);
  return { catalog, tools: validateReferences(catalog) };
}

function validateReferences(catalog: InvocationCatalog) {
  const agents = new Set(catalog.agents.map(agent => agent.id));
  const tools = new Map(catalog.tools.map(tool => [tool.name, tool]));
  if (agents.size !== catalog.agents.length || tools.size !== catalog.tools.length || duplicateInvokers(catalog)) {
    throw new Error('INVOCATION_DUPLICATE_ID');
  }
  for (const grant of catalog.grants) {
    if (!agents.has(grant.subject) || !tools.has(grant.tool)) throw new Error('INVOCATION_UNKNOWN_REFERENCE');
    if (Object.keys(grant.resources).some(key => Object.hasOwn(grant.arguments, key))) throw new Error('INVOCATION_AMBIGUOUS_INPUT');
  }
  return tools;
}

function duplicateInvokers(catalog: InvocationCatalog): boolean {
  return catalog.agents.some(agent => new Set(agent.invokers.map(invoker => invoker.id)).size !== agent.invokers.length);
}

function indexBy<Item>(items: readonly Item[], keyOf: (item: Item) => string): Map<string, Item[]> {
  const index = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = index.get(key);
    if (group) group.push(item);
    else index.set(key, [item]);
  }
  return index;
}

interface InvokerReference { agent: string; invoker: Invoker }

function invokersByEvent(catalog: InvocationCatalog): Map<string, InvokerReference[]> {
  return indexBy(catalog.agents.flatMap(agent => agent.invokers.map(invoker => ({ agent: agent.id, invoker }))),
    ({ invoker }) => invoker.event);
}

function collectInvocationEdges(catalog: InvocationCatalog, tools: ReadonlyMap<string, InvocationTool>, report: InvocationAnalysis): void {
  const invokers = invokersByEvent(catalog);
  for (const [grantIndex, grant] of catalog.grants.entries()) {
    const tool = tools.get(grant.tool)!;
    if (tool.effects === undefined) {
      report.unknownEffects.push({ subject: grant.subject, tool: grant.tool });
      continue;
    }
    if (report.truncated) continue;
    const domains = { ...grant.resources, ...grant.arguments };
    appendGrantEdges({ grant, grantIndex, domains, effects: tool.effects }, invokers, report);
  }
}

interface GrantDomain {
  grant: InvocationGrant;
  grantIndex: number;
  domains: InvocationConstraints;
}

function appendGrantEdges(grant: GrantDomain & { effects: readonly InvocationToolEffect[] },
  invokers: ReadonlyMap<string, InvokerReference[]>, report: InvocationAnalysis): void {
  for (const effect of grant.effects) {
    for (const edge of matchingEdges(grant, effect, invokers.get(effect.event) ?? [])) {
      if (report.edges.length === MAX_GRAPH_ENTRIES) {
        report.truncated = true;
        return;
      }
      report.edges.push(edge);
    }
  }
}

function* matchingEdges({ grant, grantIndex, domains }: GrantDomain, effect: InvocationToolEffect,
  invokers: readonly InvokerReference[]): Iterable<InvocationEdge> {
  for (const { agent, invoker } of invokers) {
    const unknownFields = matchInvocationFields(domains, effect, invoker.match);
    if (!unknownFields) continue;
    const conditions = unique([...(grant.conditions ?? []), ...(invoker.conditions ?? [])]);
    yield { caller: grant.subject, callee: agent, tool: grant.tool, grantIndex,
      invoker: invoker.id, event: effect.event, conditions, unknownFields,
      status: status(unknownFields.length > 0, conditions) };
  }
}

function ownValue<Value>(record: Readonly<Record<string, Value>>, field: string): Value | undefined {
  return Object.hasOwn(record, field) ? record[field] : undefined;
}

function matchInvocationFields(domains: InvocationConstraints, effect: InvocationToolEffect,
  match: InvocationConstraints): string[] | undefined {
  const unknownFields: string[] = [];
  // Several event fields can copy the same tool input. Intersect those requirements before declaring a match.
  const requirements = new Map<string, readonly InvocationScalar[]>();
  for (const [field, wanted] of Object.entries(match)) {
    const binding = ownValue(effect.fields, field);
    if (!binding) {
      unknownFields.push(field);
      continue;
    }
    if ('values' in binding) {
      if (!overlappingValues(binding.values, wanted)) return;
    } else {
      const declared = ownValue(domains, binding.input);
      const intersection = intersect(requirements.get(binding.input) ?? declared, wanted);
      if (!intersection.length) return;
      requirements.set(binding.input, intersection);
      if (!declared) unknownFields.push(field);
    }
  }
  return unknownFields;
}

function overlappingValues(declared: readonly InvocationScalar[], wanted: readonly InvocationScalar[]): boolean {
  return declared.some(value => wanted.includes(value));
}

function intersect(declared: readonly InvocationScalar[] | undefined, wanted: readonly InvocationScalar[]): readonly InvocationScalar[] {
  return declared ? declared.filter(value => wanted.includes(value)) : wanted;
}

function collectInvocationWarnings(catalog: InvocationCatalog, report: InvocationAnalysis): void {
  const outgoing = indexBy(report.edges, edge => edge.caller);
  const capabilities = indexBy(catalog.grants, grant => grant.subject);
  let traversed = 0;
  const limitReached = () => traversed > MAX_GRAPH_ENTRIES || report.warnings.length === MAX_GRAPH_ENTRIES;
  const walk = (caller: string, current: string, route: { path: InvocationEdge[]; visited: Set<string> }): void => {
    for (const edge of outgoing.get(current) ?? []) {
      if (++traversed > MAX_GRAPH_ENTRIES) { report.truncated = true; return; }
      const path = [...route.path, edge];
      for (const capability of capabilities.get(edge.callee) ?? []) {
        if (limitReached()) { report.truncated = true; return; }
        report.warnings.push(invocationWarning(caller, path, capability));
      }
      if (!route.visited.has(edge.callee)) walk(caller, edge.callee, { path, visited: new Set([...route.visited, edge.callee]) });
      if (limitReached()) { report.truncated = true; return; }
    }
  };
  for (const agent of catalog.agents) {
    walk(agent.id, agent.id, { path: [], visited: new Set([agent.id]) });
    if (limitReached()) break;
  }
}

function invocationWarning(caller: string, path: InvocationEdge[], capability: InvocationGrant): InvocationWarning {
  const callee = path.at(-1)!.callee;
  const conditions = unique([...path.flatMap(edge => edge.conditions), ...(capability.conditions ?? [])]);
  const reachability = status(path.some(edge => edge.status === 'unknown'), conditions);
  const required = conditions.length ? `; requires ${conditions.join(', ')}` : '';
  return { caller, callee, path, capability, conditions, status: reachability,
    message: `Based on declarations, ${caller} can potentially activate ${callee} via ${path.map(edge => edge.tool).join(' → ')}; ${capability.tool} is indirectly reachable (${reachability}${required}).` };
}
