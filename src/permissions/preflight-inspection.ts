import { validAuthorityGraph } from './authority-graph.js';
import { ToolError, toolSnapshot } from './tool-session.js';
import type { PreflightCheck, PreflightEvidence, PreflightInput, PreflightInspector } from './tool-preflight.js';

interface ProviderInspection { provider: string; inspector: PreflightInspector | undefined }

export async function inspectProvider({ provider, inspector }: ProviderInspection, inspectionInput: PreflightInput,
  maxAge: number): Promise<PreflightCheck[]> {
  const tools = inspectionInput.tools.filter(tool => tool.provider === provider).map(tool => tool.name);
  const unknown = (id: string, summary: string): PreflightCheck => ({ id, provider, status: 'unknown', severity: 'warning',
    summary, tools: [...tools], path: [], evidence: [], limitations: ['No supported safety conclusion is available for this check.'] });
  if (!inspector) return [unknown(`${provider}.coverage`, 'No inspector configured for this provider')];
  validateInspector(inspector, provider);
  const inspectionResult = await readInspection({ provider, inspector }, inspectionInput);
  return inspector.checks.map(id => {
    const check = inspectionResult.find(item => item.id === id);
    if (!validCheck(check, tools)) return unknown(id, 'Inspector did not return a valid result');
    if (!hasRequiredEvidence(check, maxAge)) return unknown(id, 'Required evidence is missing, stale, or invalid');
    return check;
  });
}

function validateInspector(inspector: PreflightInspector, provider: string): void {
  const { checks } = inspector;
  if (!checks.length || new Set(checks).size !== checks.length || checks.some(id => !id.startsWith(`${provider}.`)))
    throw new ToolError('PREFLIGHT_INVALID_INSPECTOR');
}

async function readInspection({ provider, inspector }: { provider: string; inspector: PreflightInspector },
  inspectionInput: PreflightInput): Promise<readonly PreflightCheck[]> {
  const { signal } = inspectionInput;
  let onAbort: (() => void) | undefined;
  try {
    if (signal.aborted) return [];
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(Error('Interrupted'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const inspectionResult = toolSnapshot(await Promise.race([inspector.inspect(inspectionInput), interrupted]));
    return isProviderResult(inspectionResult, inspector.checks, provider) ? inspectionResult : [];
  } catch {
    // Provider errors can contain credentials. Only fixed runtime messages are reported.
    return [];
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isProviderResult(result: readonly PreflightCheck[], ids: readonly string[], provider: string): boolean {
  return Array.isArray(result) && result.every(check => check && check.provider === provider && ids.includes(check.id))
    && new Set(result.map(check => check.id)).size === result.length;
}

function validCheck(check: PreflightCheck | undefined, tools: string[]): check is PreflightCheck {
  return !!check && ['finding', 'clear', 'unknown', 'not-applicable'].includes(check.status)
    && ['info', 'warning', 'high'].includes(check.severity) && Array.isArray(check.evidence)
    && Array.isArray(check.tools) && check.tools.every(name => tools.includes(name))
    && Array.isArray(check.path) && Array.isArray(check.limitations) && typeof check.summary === 'string'
    && (check.graph === undefined || validAuthorityGraph(check.graph));
}

function hasRequiredEvidence(check: PreflightCheck, maxAge: number): boolean {
  if (check.status !== 'clear' && check.status !== 'finding') return true;
  return check.evidence.length > 0 && check.evidence.every(evidence => freshEvidence(evidence, maxAge));
}

function freshEvidence(evidence: PreflightEvidence, maxAge: number): boolean {
  return typeof evidence.source === 'string' && !!evidence.source && typeof evidence.resource === 'string' && !!evidence.resource
    && Number.isSafeInteger(evidence.observedAt) && evidence.observedAt <= Date.now() && Date.now() - evidence.observedAt <= maxAge;
}
