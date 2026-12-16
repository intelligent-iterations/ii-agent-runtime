import { currentRun, recordEvent } from '../../telemetry/current-run.js';
import { createModelBudget, type ModelBudgetLimits } from '../model-budget.js';
import type { ProviderOutcome, ProviderUsage } from './codex-usage.js';
import { codexRequest, tokenCountRequest } from './codex-request.js';
import { readInputTokenCount, responseStream } from './codex-response-stream.js';

interface CodexGatewayOptions {
  model: string;
  apiKey(): string;
  limits: ModelBudgetLimits;
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Sees each generation request. Left out, the request is recorded in the run it is made in. */
  observe?: (phase: 'started' | 'completed', data: ModelObservation) => void;
}

interface ModelObservation {
  requestId: number;
  model: string;
  durationMs?: number;
  outcome?: ProviderOutcome | 'interrupted';
  usage?: ProviderUsage;
}

/** Codex Responses protocol adapter. The API key stays in the trusted gateway process. */
export function codexModelGateway(options: CodexGatewayOptions) {
  const provider = { options, request: options.fetch ?? fetch };
  const budget = createModelBudget(options.limits);
  const usage: ProviderUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  let reportedRequests = 0;
  const recordUsage = (counters: ProviderUsage) => {
    for (const key of Object.keys(usage) as Array<keyof ProviderUsage>) usage[key] += counters[key];
    reportedRequests++;
  };
  /** The run is fixed when the request starts: its response is read later, outside the request's own context. */
  function requestObserver() {
    const run = currentRun();
    const observe = options.observe ?? ((phase: 'started' | 'completed', data: ModelObservation) => {
      if (run) recordEvent(run, 'gateway', `model.request.${phase}`, { ...data });
    });
    return (phase: 'started' | 'completed', data: ModelObservation) => {
      // Observability must not affect the request, whether it throws or rejects.
      try { void Promise.resolve(observe(phase, data) as unknown).catch(() => {}); } catch { /* As above. */ }
    };
  }

  async function streamGeneration(requestId: number, body: Record<string, unknown>): Promise<Response> {
    const startedAtMs = performance.now();
    const observe = requestObserver();
    const request = { requestId, model: options.model };
    let settled = false;
    const settle = (outcome: ProviderOutcome | 'interrupted', counters?: ProviderUsage) => {
      if (settled) return;
      settled = true;
      observe('completed', { ...request, outcome, durationMs: Math.round(performance.now() - startedAtMs),
        ...(counters ? { usage: counters } : {}) });
    };
    observe('started', request);
    try {
      const response = await upstream(provider, 'responses', body);
      return await responseStream(response, recordUsage, settle);
    } catch (error) {
      settle('failed');
      throw error;
    }
  }

  return {
    snapshot() {
      const reservedUsage = budget.snapshot();
      return { ...reservedUsage, reportedRequests, usageComplete: reservedUsage.generationRequests === reportedRequests,
        usage: { ...usage }, billingMode: 'metered_api' as const };
    },
    async respond(modelRequest: unknown): Promise<Response> {
      if (options.signal.aborted) throw Error('Agent execution ended');
      const body = codexRequest(modelRequest, options.model);
      const requestId = budget.begin();
      try {
        const counted = await upstream(provider, 'responses/input_tokens', tokenCountRequest(body));
        const inputTokens = await readInputTokenCount(counted);
        const requestedOutput = body.max_output_tokens === undefined ? options.limits.maxOutputTokensPerRequest : Number(body.max_output_tokens);
        const maximum = budget.reserve(requestId, inputTokens, requestedOutput);
        body.max_output_tokens = maximum.maxOutputTokens;
        return await streamGeneration(requestId, body);
      } finally {
        budget.cancelBeforeGeneration(requestId);
      }
    },
  };
}

async function upstream(
  { options, request }: { options: CodexGatewayOptions; request: typeof fetch },
  path: 'responses/input_tokens' | 'responses',
  body: unknown,
): Promise<Response> {
  const key = options.apiKey();
  if (!key || /[\r\n]/.test(key)) throw Error('Model credential unavailable');
  try {
    const response = await request(`https://api.openai.com/v1/${path}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([options.signal, AbortSignal.timeout(120000)]),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error(); }
    return response;
  } catch { throw Error('Model provider request failed'); }
}
