import type { CloudLoggingGateway } from './cloud-logging-gateway.js';

export const callLoggingGateway = (gateway: Pick<CloudLoggingGateway, 'endpoint' | 'token'>, tool: string, body: unknown) =>
  fetch(`${gateway.endpoint}/tools/${tool}`, { method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
