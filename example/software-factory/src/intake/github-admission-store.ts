import { canonicalJson, type OrderedAdmissionStore, type Reservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { getRecord, GitHubError, positiveId, record, type GitHubApi } from '../github/github-api.js';
import type { ConsumerIdentity } from '../hub/consumer-identity.js';
import { githubConsumerNames } from '../source/github-names.js';
import type { ActionsIdentity } from './github-authorization.js';

/**
 * Reservations live in the control repository as deployments created by its own Actions token; deployment IDs give the total order
 * that ordered admission needs, so launches never hold a concurrency group and GitHub never cancels a waiting run.
 * Each launcher records its outcome as a second deployment that names the reservation it decides.
 */
export function githubOrderedAdmissionStore(api: GitHubApi, identity: ActionsIdentity, consumer: ConsumerIdentity): OrderedAdmissionStore {
  const names = githubConsumerNames(consumer);
  if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(identity.repository) || !/^[a-f0-9]{40}$/.test(identity.workflowSha)) throw new GitHubError('ADMISSION_IDENTITY');
  positiveId(identity.repositoryId); positiveId(identity.runId); positiveId(identity.attempt);
  const reserve = names.reserveTask, decide = names.decideTask;
  let own: number | undefined;
  let settled = false;
  const ledger = new GitHubDeploymentLedger(api, identity, names);
  return {
    async append(reservation) {
      if (own !== undefined || reservation.runId !== String(identity.runId) || reservation.attempt !== identity.attempt) throw new GitHubError('ADMISSION_APPEND');
      await ledger.verifyRun();
      own = await ledger.create(reserve, { kind: names.reservationKind, schemaVersion: 1, reservation });
      return own;
    },
    async read() {
      await ledger.verifyRun();
      const outcomes = new Map<number, boolean>();
      for (const payload of (await ledger.list(decide)).values()) {
        if (payload.kind !== names.decisionKind || payload.schemaVersion !== 1 || typeof payload.admitted !== 'boolean') throw new GitHubError('ADMISSION_HISTORY_FORMAT');
        const position = positiveId(payload.position);
        // Only the first recorded outcome for a reservation counts.
        if (!outcomes.has(position)) outcomes.set(position, payload.admitted);
      }
      return [...(await ledger.list(reserve)).entries()].map(([position, payload]) => {
        if (payload.kind !== names.reservationKind || payload.schemaVersion !== 1) throw new GitHubError('ADMISSION_HISTORY_FORMAT');
        const admitted = outcomes.get(position);
        return { position, reservation: record(payload.reservation) as unknown as Reservation, ...(admitted === undefined ? {} : { admitted }) };
      });
    },
    async settle(position, admitted) {
      if (own === undefined || position !== own || settled) throw new GitHubError('ADMISSION_SETTLE');
      settled = true;
      await ledger.create(decide, { kind: names.decisionKind, schemaVersion: 1, position, admitted });
    },
  };
}

class GitHubDeploymentLedger {
  private verified = false;
  private readonly base: string;
  private readonly environment: string;

  constructor(private readonly api: GitHubApi, private readonly identity: ActionsIdentity,
    private readonly names: ReturnType<typeof githubConsumerNames>) {
    this.base = `/repos/${identity.repository}`;
    this.environment = names.ledgerEnvironment;
  }

  async verifyRun() {
    if (this.verified) return;
    const { identity, names } = this;
    const run = await getRecord(this.api, `${this.base}/actions/runs/${identity.runId}`);
    if (run.id !== identity.runId || run.run_attempt !== identity.attempt || run.status !== 'in_progress' || run.head_sha !== identity.workflowSha ||
      run.event !== 'issues' || record(run.repository).id !== identity.repositoryId || !String(run.path).startsWith(names.workflowPath)) throw new GitHubError('ADMISSION_RUN');
    this.verified = true;
  }
  async create(task: string, payload: Record<string, unknown>) {
    const { identity, names, environment } = this;
    const response = await this.api.request('POST', `${this.base}/deployments`, {
      ref: identity.workflowSha, auto_merge: false, required_contexts: [], task, environment,
      transient_environment: true, production_environment: false, payload, description: names.ledgerDescription,
    });
    if (response.status !== 201) throw new GitHubError('ADMISSION_APPEND_UNCONFIRMED', response.status);
    const deployment = record(response.body);
    if (deployment.sha !== identity.workflowSha || canonicalJson(deployment.payload) !== canonicalJson(payload) ||
      record(deployment.creator).login !== 'github-actions[bot]') throw new GitHubError('ADMISSION_APPEND_MISMATCH');
    return positiveId(deployment.id);
  }
  /** Newest-first pages shift when records arrive during the read; a repeated record is skipped, a changed one refused. */
  async list(task: string) {
    const { environment } = this;
    const entries = new Map<number, Record<string, unknown>>();
    for (let page = 1; page <= 100; page++) {
      const response = await this.api.request('GET', `${this.base}/deployments?environment=${environment}&task=${encodeURIComponent(task)}&per_page=100&page=${page}`);
      if (response.status !== 200 || !Array.isArray(response.body)) throw new GitHubError('ADMISSION_HISTORY', response.status);
      for (const entry of response.body) {
        const { id, payload } = readHistoryEntry(entry, { environment, task });
        const previous = entries.get(id);
        if (previous && canonicalJson(previous) !== canonicalJson(payload)) throw new GitHubError('ADMISSION_HISTORY_IDENTITY');
        entries.set(id, payload);
      }
      if (response.body.length < 100) return entries;
    }
    throw new GitHubError('ADMISSION_HISTORY_LIMIT');
  }
}

function readHistoryEntry(entry: unknown, { environment, task }: { environment: string; task: string }) {
  const deployment = record(entry);
  const id = positiveId(deployment.id);
  if (deployment.environment !== environment || deployment.task !== task ||
    record(deployment.creator).login !== 'github-actions[bot]') throw new GitHubError('ADMISSION_HISTORY_IDENTITY');
  return { id, payload: record(deployment.payload) };
}
