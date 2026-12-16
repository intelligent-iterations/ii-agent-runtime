/**
 * Where granted access leads, as a graph a reader can follow from the agent to the authority it could reach.
 * A check attaches it beside its `path`: `path` is the escalation in words, the graph also shows what was cleared.
 * Names and references only: a secret appears by name, never by value.
 */
export interface AuthorityGraph {
  readonly nodes: readonly AuthorityNode[];
  readonly edges: readonly AuthorityEdge[];
  /** Nodes left out to keep the graph readable. Escalating ones are kept first. */
  readonly omitted?: number;
}
export interface AuthorityNode {
  readonly id: string;
  readonly kind: typeof authorityNodeKinds[number];
  readonly name: string;
  readonly detail?: string;
}
export interface AuthorityEdge {
  readonly from: string;
  readonly to: string;
  /** Whether this step is part of the path the check reports. */
  readonly escalates: boolean;
}

/** In reading order: who acts, what they were granted, what they can write, what runs it, what that holds, what that reaches. */
export const authorityNodeKinds = Object.freeze(['agent', 'grant', 'file', 'workflow', 'secret', 'token', 'identity', 'authority'] as const);

const MAX_GRAPH_NODES = 160;
const MAX_TEXT = 512;

/** An inspector's graph is shown as given, so one that is oversized or points at missing nodes is not a valid result. */
export function validAuthorityGraph(graph: AuthorityGraph): boolean {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > MAX_GRAPH_NODES) return false;
  const ids = new Set(graph.nodes.map(node => node?.id));
  return ids.size === graph.nodes.length && graph.nodes.every(validNode) && graph.edges.length <= MAX_GRAPH_NODES * 8 &&
    graph.edges.every(edge => ids.has(edge?.from) && ids.has(edge.to) && typeof edge.escalates === 'boolean') &&
    (graph.omitted === undefined || Number.isSafeInteger(graph.omitted) && graph.omitted >= 0);
}

function validNode(node: AuthorityNode): boolean {
  const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
  return text(node?.id) && text(node.name) && authorityNodeKinds.includes(node.kind) && (node.detail === undefined || text(node.detail));
}
