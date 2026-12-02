import { readProviderJson } from './provider-http.js';

export interface CloudEvidenceOptions {
  /** A trusted read credential. Never taken from agent arguments or returned in evidence. */
  token(): Promise<string>;
  fetch?: typeof fetch;
}

export async function readCloudEvidence(evidenceOptions: CloudEvidenceOptions,
  { url, signal, body }: { url: URL; signal: AbortSignal; body?: unknown }): Promise<any> {
  if (signal.aborted) throw Error('Evidence collection interrupted');
  const token = await evidenceOptions.token();
  if (!token) throw Error('Evidence credential unavailable');
  const response = await (evidenceOptions.fetch ?? fetch)(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) { await response.body?.cancel(); throw Error('Cloud evidence unavailable'); }
  return readProviderJson(response);
}
