import { posix } from 'node:path';
import type { AuthorityEdge, AuthorityGraph, AuthorityNode } from '../authority-graph.js';
import type { ToolGrant } from '../tool-session.js';
import { workflowIdentityAssessment, type WorkflowIdentityAssessments, type WorkflowSignal } from './workflow-authority.js';
import { mentions } from './workflow-inputs.js';

/** A privileged workflow job, and the granted paths that let the agent decide what it runs. */
export interface ControlledWorkflow { item: WorkflowSignal; paths: string[] }
interface WorkflowGraphInput {
  subject: string;
  writes: readonly ToolGrant[];
  signals: readonly WorkflowSignal[];
  controlled: readonly ControlledWorkflow[];
  assessments: WorkflowIdentityAssessments;
}
interface WritableFile { id: string; grant: string; repository: string; branch: string; path: string }

/** How many of each kind are drawn. Escalating ones come first, so a cap never hides the reported path. */
const LIMITS: Partial<Record<AuthorityNode['kind'], number>> = { grant: 8, file: 16, workflow: 12, secret: 16, token: 12, identity: 12, authority: 16 };
const MAX_TEXT = 256;

/** The agent, its write grants, the files they cover, the workflow jobs those files reach, and what each job holds and can do. */
export function workflowAuthorityGraph(input: WorkflowGraphInput): AuthorityGraph {
  const graph = new GraphBuilder();
  graph.node({ id: 'agent', kind: 'agent', name: input.subject });
  const files = writableFiles(input.writes, graph);
  for (const item of input.signals) connectWorkflow(item, { files, input, graph });
  for (const file of files) graph.edge({ from: file.grant, to: file.id, escalates: graph.escalatesFrom(file.id) });
  for (const grant of new Set(files.map(file => file.grant))) graph.edge({ from: 'agent', to: grant, escalates: graph.escalatesFrom(grant) });
  return graph.build();
}

function writableFiles(writes: readonly ToolGrant[], graph: GraphBuilder): WritableFile[] {
  const files: WritableFile[] = [];
  writes.forEach((grant, index) => {
    const { repository = [], branch = [], path = [] } = grant.resources;
    const id = `grant:${index}`;
    graph.node({ id, kind: 'grant', name: 'contents.write', detail: `${repository.join(', ')} @ ${branch.join(', ')}` });
    for (const repo of repository) for (const ref of branch) for (const file of path) {
      const scope = { repository: String(repo), branch: String(ref), path: String(file) };
      const folder = posix.dirname(scope.path);
      const fileId = `file:${scope.repository}@${scope.branch}:${scope.path}`;
      graph.node({ id: fileId, kind: 'file', name: posix.basename(scope.path), ...(folder === '.' ? {} : { detail: folder }) });
      files.push({ id: fileId, grant: id, ...scope });
    }
  });
  return files;
}

function connectWorkflow(item: WorkflowSignal, { files, input, graph }: { files: WritableFile[]; input: WorkflowGraphInput; graph: GraphBuilder }): void {
  const control = input.controlled.find(entry => entry.item.workflow === item.workflow);
  const reaching = files.filter(file => file.repository === item.repository && file.branch === item.branch &&
    (file.path === item.file || item.executed.includes(file.path) || mentions(item.text, file.path)));
  if (!reaching.length) return;
  const events = item.events.length ? `on: ${item.events.join(', ')} · ` : '';
  graph.node({ id: item.workflow, kind: 'workflow', name: posix.basename(item.file), detail: `${events}job ${item.job}` });
  for (const file of reaching) graph.edge({ from: file.id, to: item.workflow, escalates: !!control?.paths.includes(file.path) });
  connectHoldings(item, { assessments: input.assessments, graph, escalates: !!control });
}

/** What the job holds: its stored secrets, its own token's write permissions, and the cloud identities it signs in as. */
function connectHoldings(item: WorkflowSignal, { assessments, graph, escalates }:
  { assessments: WorkflowIdentityAssessments; graph: GraphBuilder; escalates: boolean }): void {
  const hold = (node: AuthorityNode) => { graph.node(node); graph.edge({ from: item.workflow, to: node.id, escalates }); };
  for (const secret of item.secrets) hold({ id: `secret:${item.repository}:${secret}`, kind: 'secret', name: secret, detail: 'stored secret' });
  // `id-token` is how a job signs in to a cloud, so it is drawn as that identity when the workflow names one.
  const writes = item.tokenWrites.filter(name => name !== 'id-token' || !item.identities.some(reference => reference.oidc));
  if (writes.length) hold({ id: `token:${item.workflow}`, kind: 'token', name: 'GITHUB_TOKEN', detail: `write: ${writes.join(', ')}` });
  for (const reference of item.identities) {
    const name = reference.identity ?? `${reference.provider} identity`;
    const id = `identity:${reference.provider}:${reference.identity ?? `${item.workflow}:${reference.unresolved}`}`;
    hold({ id, kind: 'identity', name, detail: reference.identity ? `${reference.provider} ${reference.oidc ? 'via id-token: write' : 'with stored keys'}` : 'not resolved' });
    const assessment = workflowIdentityAssessment(item, reference, assessments);
    for (const entry of [...assessment?.potentialAuthority ?? [], ...assessment?.declaredAuthority ?? []]) {
      const resources = Object.values(entry.resources).flat().join(', ');
      const authority = `authority:${entry.provider}:${entry.operation}:${resources}`;
      graph.node({ id: authority, kind: 'authority', name: entry.operation, ...(resources ? { detail: resources } : {}) });
      // A trust policy that does not admit this job leaves the authority out of its reach.
      graph.edge({ from: id, to: authority, escalates: escalates && assessment?.trust !== 'excludes' });
    }
  }
}

class GraphBuilder {
  private readonly nodes = new Map<string, AuthorityNode>();
  private readonly edges = new Map<string, AuthorityEdge>();

  node(node: AuthorityNode): void {
    if (!this.nodes.has(node.id)) this.nodes.set(node.id, node);
  }

  edge(edge: AuthorityEdge): void {
    const key = `${edge.from}\n${edge.to}`;
    this.edges.set(key, { ...edge, escalates: edge.escalates || !!this.edges.get(key)?.escalates });
  }

  escalatesFrom(id: string): boolean {
    return [...this.edges.values()].some(edge => edge.from === id && edge.escalates);
  }

  build(): AuthorityGraph {
    const escalating = new Set([...this.edges.values()].filter(edge => edge.escalates).flatMap(edge => [edge.from, edge.to]));
    const connected = new Set([...this.edges.values()].map(edge => edge.from));
    const rank = (node: AuthorityNode) => escalating.has(node.id) ? 0 : connected.has(node.id) ? 1 : 2;
    const counts = new Map<string, number>();
    const kept = [...this.nodes.values()].sort((a, b) => rank(a) - rank(b)).filter(node => {
      const count = (counts.get(node.kind) ?? 0) + 1;
      counts.set(node.kind, count);
      return count <= (LIMITS[node.kind] ?? Infinity);
    });
    const ids = new Map(kept.map((node, index) => [node.id, `n${index}`]));
    const edges = [...this.edges.values()].filter(edge => ids.has(edge.from) && ids.has(edge.to))
      .map(edge => ({ ...edge, from: ids.get(edge.from)!, to: ids.get(edge.to)! }));
    const omitted = this.nodes.size - kept.length;
    return { nodes: kept.map(node => ({ ...node, id: ids.get(node.id)!, name: short(node.name), ...(node.detail ? { detail: short(node.detail) } : {}) })), edges,
      ...(omitted ? { omitted } : {}) };
  }
}

const short = (text: string) => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}\u2026` : text;
