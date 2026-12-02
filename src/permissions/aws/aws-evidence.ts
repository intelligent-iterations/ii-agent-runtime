import { isAbsolute } from 'node:path';
import { runTrustedProcess, type ProcessRunner } from '../../execution/host-process/trusted-process.js';
import type { PreflightEvidence, PreflightInput } from '../tool-preflight.js';
import type { AuthorityInventory, AuthorityResource } from '../provider-inspectors.js';
import type { WorkflowIdentityAssessment, WorkflowIdentityAssessor } from '../github/workflow-authority.js';
import { awsRoleAuthority } from './aws-role-authority.js';
import { awsGithubOidcTrust } from './aws-workflow-trust.js';
import type { ToolGrant } from '../tool-session.js';
import { boundedGrantScopes, distinctEvidenceScopes, emptyAuthorityInventory, finiteScope, grantsForOperations } from '../evidence-scope.js';

interface AwsCliOptions {
  command: string; cwd: string; environment: Readonly<Record<string, string>>; process?: ProcessRunner;
}
/** The operator's explicitly selected AWS CLI with ambient configuration disabled. */
function awsCli(cliOptions: AwsCliOptions) {
  if (!isAbsolute(cliOptions.command) || !isAbsolute(cliOptions.cwd)) throw Error('AWS evidence requires explicit executable and working-directory paths');
  const allowed = new Set(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']);
  if (Object.keys(cliOptions.environment).some(key => !allowed.has(key))) throw Error('Unsupported AWS evidence environment');
  const environment = { ...cliOptions.environment, AWS_EC2_METADATA_DISABLED: 'true', AWS_MAX_ATTEMPTS: '1', AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off',
    AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null' };
  const run = cliOptions.process ?? runTrustedProcess;
  return {
    run: (args: string[], signal: AbortSignal, timeoutMs: number) => run({ command: cliOptions.command, cwd: cliOptions.cwd, env: environment, signal,
      timeoutMs, maxOutputBytes: 1048576, args }),
    /** Bounded IAM reads for one assessment. */
    iam(signal: AbortSignal, limit = 64) {
      let reads = 0;
      return async (args: string[]) => {
        if (signal.aborted || reads++ >= limit) throw Error('AWS authority collection limit reached');
        return JSON.parse(await this.run([...args, '--region', 'us-east-1', '--output', 'json', '--no-cli-pager'], signal, 10000));
      };
    },
  };
}

/** Uses the operator's selected AWS CLI to read Lambda configurations at exact granted ARNs. */
export function awsEvidenceCollector(cliOptions: AwsCliOptions) {
  const cli = awsCli(cliOptions);
  return (inspectionInput: PreflightInput) => collectLambdaEvidence(cli, inspectionInput);
}

async function collectLambdaEvidence(cli: ReturnType<typeof awsCli>, inspectionInput: PreflightInput): Promise<AuthorityInventory> {
  const resources: AuthorityResource[] = [];
  const evidence: PreflightEvidence[] = [];
  const roles = new Map<string, Awaited<ReturnType<typeof awsRoleAuthority>>>();
  const readPolicy = cli.iam(inspectionInput.signal);
  const grants = grantsForOperations(inspectionInput, 'aws', ['lambda:UpdateFunctionCode', 'lambda:InvokeFunction']);
  for (const { scope, target } of distinctEvidenceScopes(grants, lambdaScopes)) {
    try {
      const role = await lambdaRole(cli, target, inspectionInput.signal);
      if (!role) continue;
      evidence.push({ source: 'aws:lambda:GetFunctionConfiguration', resource: target.arn, observedAt: Date.now() });
      if (!roles.has(role)) roles.set(role, await awsRoleAuthority(role, readPolicy));
      const authority = roles.get(role)!;
      evidence.push(...authority.evidence);
      resources.push({ scope: finiteScope(scope), executionIdentity: role,
        potentialAuthority: authority.potentialAuthority, limitations: authority.limitations });
    } catch { /* Raw CLI output and errors can contain secrets. */ }
  }
  return { ...emptyAuthorityInventory('aws'), resources, evidence };
}

interface LambdaTarget { arn: string; region: string }

function* lambdaScopes(grant: ToolGrant) {
  const field = grant.resources.functionArn ? 'functionArn' : 'resource';
  for (const scope of boundedGrantScopes(grant, [field])) {
    const arn = scope[field]!;
    const match = /^arn:aws:lambda:([a-z]{2}-[a-z]+-[0-9]):([0-9]{12}):function:([a-zA-Z0-9_-]{1,64})$/.exec(arn);
    if (match) yield { scope, key: arn, target: { arn, region: match[1]! } };
  }
}

async function lambdaRole(cli: ReturnType<typeof awsCli>, { arn, region }: LambdaTarget, signal: AbortSignal): Promise<string | undefined> {
  const output = await cli.run(['lambda', 'get-function-configuration', '--function-name', arn, '--region', region,
    '--query', '{FunctionArn:FunctionArn,Role:Role}', '--output', 'json', '--no-cli-pager'], signal, 30_000);
  const value = JSON.parse(output);
  if (value.FunctionArn === arn && typeof value.Role === 'string' && /^arn:aws:iam::[0-9]{12}:role\/[a-zA-Z0-9+=,.@_/-]+$/.test(value.Role))
    return value.Role;
}

/** Assesses an IAM role that a workflow job names explicitly: its GitHub OIDC trust and its policies.
 * Reads only that role; it never enumerates the account or the backing reader credential.
 */
export function awsWorkflowRoleAssessor(cliOptions: AwsCliOptions): WorkflowIdentityAssessor {
  const cli = awsCli(cliOptions);
  return async (request, signal): Promise<WorkflowIdentityAssessment> => {
    if (request.provider !== 'aws' || !/^arn:aws:iam::[0-9]{12}:role\/[a-zA-Z0-9+=,.@_/-]{1,512}$/.test(request.identity)) throw Error('Unsupported workflow identity');
    const read = cli.iam(signal);
    const evidence = [];
    const limitations: string[] = [];
    let trust: WorkflowIdentityAssessment['trust'] = 'unknown';
    try {
      const value = await read(['iam', 'get-role', '--role-name', request.identity.split('/').at(-1)!]);
      if (value.Role?.Arn !== request.identity) throw Error('Mismatched role');
      evidence.push({ source: 'aws:iam:GetRole', resource: request.identity, observedAt: Date.now() });
      if (request.oidc) {
        const assessed = awsGithubOidcTrust(value.Role.AssumeRolePolicyDocument, request.oidcSubject ? { subject: request.oidcSubject } : {});
        trust = assessed.trust;
        limitations.push(...assessed.limitations);
      } else limitations.push('The job assumes the role with stored keys; the trusted AWS principals are not evaluated.');
    } catch {
      return { identity: request.identity, trust, potentialAuthority: [], declaredAuthority: [], evidence,
        limitations: ['The role could not be read; its trust and authority are unverified.'] };
    }
    const authority = await awsRoleAuthority(request.identity, read);
    return { identity: request.identity, trust, potentialAuthority: authority.potentialAuthority, declaredAuthority: authority.declaredAuthority,
      evidence: [...evidence, ...authority.evidence],
      limitations: [...new Set([...limitations, ...authority.limitations, 'Assumes GitHub\'s default OIDC subject format; subject-claim customizations are not read.'])] };
  };
}
