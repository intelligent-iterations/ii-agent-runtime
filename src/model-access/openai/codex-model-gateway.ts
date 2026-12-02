import { createModelBudget, type ModelBudgetLimits } from '../model-budget.js';
import type { ProviderUsage } from './codex-usage.js';
import { codexRequest, tokenCountRequest } from './codex-request.js';
import { readInputTokenCount, responseStream } from './codex-response-stream.js';

interface CodexGatewayOptions {
  model: string;
  apiKey(): string;
  limits: ModelBudgetLimits;
  signal: AbortSignal;
  fetch?: typeof fetch;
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
  return {
    snapshot: () => ({ ...budget.snapshot(), reportedRequests,
      usageComplete: budget.snapshot().generationRequests === reportedRequests, usage: { ...usage }, billingMode: 'metered_api' as const }),
    async respond(modelRequest: unknown): Promise<Response> {
      if (options.signal.aborted) throw Error('Agent execution ended');
      const body = codexRequest(modelRequest, options.model);
      const id = budget.begin();
      try {
        const counted = await upstream(provider, 'responses/input_tokens', tokenCountRequest(body));
        const inputTokens = await readInputTokenCount(counted);
        const requestedOutput = body.max_output_tokens === undefined ? options.limits.maxOutputTokensPerRequest : Number(body.max_output_tokens);
        const maximum = budget.reserve(id, inputTokens, requestedOutput);
        body.max_output_tokens = maximum.maxOutputTokens;
        return await responseStream(await upstream(provider, 'responses', body), recordUsage);
      } finally {
        budget.cancelBeforeGeneration(id);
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
