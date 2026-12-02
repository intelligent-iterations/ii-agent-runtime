import { GoogleAuth } from 'google-auth-library';
import type { ToolCredential } from '@intelligent-iterations/ii-agent-runtime/runtime';

export const LOGGING_READ_SCOPE = 'https://www.googleapis.com/auth/logging.read';

interface TokenClient { getAccessToken(): Promise<{ token?: string | null }>; credentials?: { expiry_date?: number | null } }

/**
 * Application Default Credentials on the trusted host only: GOOGLE_APPLICATION_CREDENTIALS (service-account key or
 * workload identity federation config), `gcloud auth application-default login`, or an attached service account.
 * The read-only Logging scope is requested; the agent never receives this token.
 */
export function gcpCredentials(auth: { getClient(): Promise<unknown> } = new GoogleAuth({ scopes: [LOGGING_READ_SCOPE] }), retryDelayMs = 1500) {
  const resolve = async (): Promise<ToolCredential> => {
    const client = await auth.getClient() as TokenClient;
    const { token } = await client.getAccessToken();
    if (!token) throw Error('Application Default Credentials returned no access token');
    const expiry = client.credentials?.expiry_date;
    return { values: { accessToken: token }, expiresAt: typeof expiry === 'number' ? expiry : Date.now() + 300000 };
  };
  // Keyless (workload identity federation) sign-in was seen to fail once with a transient Google error and then
  // succeed. Try once more before reporting; a real configuration problem fails both times.
  return async (): Promise<ToolCredential> => {
    try { return await resolve(); } catch {
      await new Promise(done => setTimeout(done, retryDelayMs));
      return resolve();
    }
  };
}
