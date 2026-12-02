import { readFileSync } from 'node:fs';
import { gcpWorkflowServiceAccountAssessor, type WorkflowIdentityAssessor } from '@intelligent-iterations/ii-agent-runtime/tools';
import { ConfigurationError } from '../configuration-error.js';

/** Fails at startup when the GCP token file is missing or empty. */
export function checkGcpTokenFile(file: string): void {
  let token: string;
  try { token = readFileSync(file, 'utf8').trim(); }
  catch { throw new ConfigurationError(`--gcp-token-file ${file} cannot be read. Create it with: gcloud auth print-access-token > ${file}`); }
  if (!token) throw new ConfigurationError(`--gcp-token-file ${file} is empty. Fill it with: gcloud auth print-access-token > ${file}`);
}

const gcpHints: Record<number, string> = {
  401: ' (token rejected or expired: refresh it with gcloud auth print-access-token)',
  403: ' (permission denied: see the reader roles in the README)',
  404: ' (not found)',
};
function gcpTarget(url: URL): string {
  if (url.hostname === 'iam.googleapis.com') return `read of ${/serviceAccounts\/([^:/]+)/.exec(url.pathname)?.[1] ?? 'a service account'}'s IAM policy`;
  if (url.hostname === 'cloudresourcemanager.googleapis.com') return `read of project ${/projects\/([^:/]+)/.exec(url.pathname)?.[1] ?? '?'}'s IAM policy`;
  return 'Policy Troubleshooter request';
}
/**
 * The service-account adapter, using a GCP OAuth access token read from a file you choose, for example
 * `gcloud auth print-access-token > token`. The file is read for each request and never printed. Failed
 * requests are noted with their HTTP status.
 */
export function gcpServiceAccounts(tokenFile: string, notes: Set<string> = new Set(), request: typeof fetch = fetch): WorkflowIdentityAssessor {
  const observed: typeof fetch = async (input, init) => {
    const target = gcpTarget(new URL(input instanceof Request ? input.url : String(input)));
    let response: Response;
    try { response = await request(input, init); } catch (error) { notes.add(`GCP ${target} did not complete.`); throw error; }
    if (!response.ok) notes.add(`GCP ${target} returned HTTP ${response.status}${gcpHints[response.status] ?? ''}.`);
    return response;
  };
  return gcpWorkflowServiceAccountAssessor({ token: async () => readFileSync(tokenFile, 'utf8').trim(), fetch: observed });
}
