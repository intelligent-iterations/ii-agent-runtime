import { decodeIamDocument, iamStatements, strings } from './iam-policy-document.js';

const githubOidcProvider = /^arn:aws:iam::[0-9]{12}:oidc-provider\/token\.actions\.githubusercontent\.com$/;
const githubClaim = 'token.actions.githubusercontent.com:';
const like = (pattern: string, value: string) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(value);

type Trust = 'admits' | 'excludes' | 'unknown';
interface TrustSubject { subject?: string; audience?: string }
interface TrustConditions { trust: Trust; subjectRestricted: boolean; limitations: string[] }
type TrustStatement = Record<string, any>;

/** Evaluate Allow statements in an IAM trust policy for the GitHub Actions OIDC principal. */
export function awsGithubOidcTrust(document: unknown, request: TrustSubject): { trust: Trust; limitations: string[] } {
  try {
    document = decodeIamDocument(document);
  } catch {
    return { trust: 'unknown', limitations: ['The role trust policy could not be decoded.'] };
  }
  if (!document || typeof document !== 'object') return { trust: 'unknown', limitations: ['The role trust policy is missing.'] };

  const limitations: string[] = [];
  const results: Trust[] = [];
  for (const statement of iamStatements(document)) {
    if (!statement || typeof statement !== 'object') continue;
    const trust = assessStatement(statement, request, limitations);
    if (trust) results.push(trust);
  }
  if (!results.length) limitations.push('No trust statement admits GitHub Actions OIDC tokens.');
  return { trust: summarizeTrust(results), limitations: [...new Set(limitations)] };
}

function summarizeTrust(results: Trust[]): Trust {
  if (results.includes('admits')) return 'admits';
  return results.includes('unknown') ? 'unknown' : 'excludes';
}

function assessStatement(statement: TrustStatement, request: TrustSubject, limitations: string[]): Trust | undefined {
  if (statement.Effect === 'Deny') {
    limitations.push('Deny statements in the role trust policy are not evaluated.');
    return;
  }
  if (statement.Effect !== 'Allow') return;
  if (statement.NotAction || statement.NotPrincipal) {
    limitations.push('NotAction/NotPrincipal trust statements are unsupported.');
    return 'unknown';
  }
  if (!targetsGithubOidc(statement)) return;

  const trustConditions: TrustConditions = { trust: 'admits', subjectRestricted: false, limitations };
  for (const [operator, block] of conditionEntries(statement.Condition)) assessConditionBlock({ operator, block }, request, trustConditions);
  if (!trustConditions.subjectRestricted && trustConditions.trust === 'admits')
    limitations.push('The trust policy does not restrict the OIDC subject: any GitHub repository can request this role.');
  return trustConditions.trust;
}

function targetsGithubOidc(statement: TrustStatement): boolean {
  const webIdentity = strings(statement.Action).some(action => ['sts:AssumeRoleWithWebIdentity', 'sts:*', '*'].includes(action));
  return webIdentity && strings(statement.Principal?.Federated).some(principal => githubOidcProvider.test(principal));
}

function conditionEntries(condition: unknown): [string, unknown][] {
  return condition && typeof condition === 'object' ? Object.entries(condition) : [];
}

function assessConditionBlock({ operator, block }: { operator: string; block: unknown },
  request: TrustSubject, trustConditions: TrustConditions): void {
  if (!block || typeof block !== 'object') {
    trustConditions.trust = 'unknown';
    return;
  }
  for (const [key, values] of Object.entries(block)) assessCondition({ operator, key, values }, request, trustConditions);
}

function assessCondition({ operator, key, values }: { operator: string; key: string; values: unknown },
  request: TrustSubject, trustConditions: TrustConditions): void {
  const claim = key.toLowerCase();
  const allowed = strings(values);
  if (!isSupportedCondition(operator, claim) || !allowed.length) {
    trustConditions.trust = 'unknown';
    trustConditions.limitations.push(`Trust condition ${operator} ${key} is not evaluated.`);
    return;
  }
  const subject = claim.endsWith(':sub');
  trustConditions.subjectRestricted ||= subject;
  const actual = requestClaim(request, subject);
  if (actual === undefined) {
    trustConditions.trust = 'unknown';
    trustConditions.limitations.push('The job OIDC subject could not be determined from the workflow.');
    return;
  }
  const matched = allowed.some(value => operator === 'StringEquals' ? value === actual : like(value, actual));
  if (!matched && trustConditions.trust !== 'unknown') trustConditions.trust = 'excludes';
  if (matched && usesWildcardSubject(operator, subject, allowed))
    trustConditions.limitations.push('The trust policy admits the job through a wildcard subject pattern that may admit other branches or repositories.');
}

function requestClaim(request: TrustSubject, subject: boolean): string | undefined {
  return subject ? request.subject : request.audience ?? 'sts.amazonaws.com';
}

function isSupportedCondition(operator: string, key: string): boolean {
  return ['StringEquals', 'StringLike'].includes(operator) && key.startsWith(githubClaim)
    && ['sub', 'aud'].includes(key.slice(githubClaim.length));
}

function usesWildcardSubject(operator: string, subject: boolean, values: string[]): boolean {
  return operator === 'StringLike' && subject && values.some(value => value.includes('*'));
}
