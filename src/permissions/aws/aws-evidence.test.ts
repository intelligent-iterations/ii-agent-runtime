import assert from 'node:assert/strict';
import { test } from 'node:test';
import { awsEvidenceCollector } from './aws-evidence.js';
import { authorityTestSession } from '../../../test/fixtures/authority-test-session.js';
import { admitToolSession, preflightTools } from '../tool-preflight.js';
import { awsPermissionPreflight } from '../provider-inspectors.js';

test('AWS collection uses fixed read argv with isolated credentials and never retains function configuration', async () => {
  const arn = 'arn:aws:lambda:us-east-1:123456789012:function:worker';
  const role = 'arn:aws:iam::123456789012:role/worker';
  const { input } = authorityTestSession('aws', ['lambda:UpdateFunctionCode', 'lambda:InvokeFunction'], { functionArn: [arn] });
  let calls = 0;
  const collect = awsEvidenceCollector({ command: '/test/aws', cwd: '/tmp', environment: { AWS_ACCESS_KEY_ID: 'reader-id', AWS_SECRET_ACCESS_KEY: 'private-key' },
    process: async request => {
      if (request.args[0] === 'iam') {
        assert.ok(['list-role-policies', 'list-attached-role-policies'].includes(request.args[1]!));
        assert.deepEqual(request.args.slice(2), ['--role-name', 'worker', '--no-paginate', '--region', 'us-east-1', '--output', 'json', '--no-cli-pager']);
        return JSON.stringify({ PolicyNames: [], AttachedPolicies: [] });
      }
      calls++;
      assert.deepEqual(request.args, ['lambda', 'get-function-configuration', '--function-name', arn, '--region', 'us-east-1',
        '--query', '{FunctionArn:FunctionArn,Role:Role}', '--output', 'json', '--no-cli-pager']);
      assert.equal(request.env.AWS_EC2_METADATA_DISABLED, 'true');
      assert.equal(request.env.AWS_CONFIG_FILE, '/dev/null');
      assert.equal(request.env.HOME, undefined);
      assert.equal(request.env.AWS_PROFILE, undefined);
      return JSON.stringify({ FunctionArn: arn, Role: role, Environment: { Variables: { secret: 'discard-this' } } });
    } });
  const inventory = await collect(input);
  assert.equal(calls, 1);
  assert.equal(inventory.resources[0]?.executionIdentity, role);
  assert.equal(inventory.complete, false);
  assert.ok(!JSON.stringify(inventory).includes('discard-this'));
  assert.ok(!JSON.stringify(inventory).includes('private-key'));
  assert.throws(() => awsEvidenceCollector({ command: '/test/aws', cwd: '/tmp', environment: { AWS_ENDPOINT_URL: 'https://attacker.invalid' } }), /Unsupported/);
});

test('AWS collector feeds automatically discovered role authority into preflight without a caller-authored inventory', async () => {
  const arn = 'arn:aws:lambda:us-east-1:123456789012:function:worker';
  const role = 'arn:aws:iam::123456789012:role/worker';
  const target = 'arn:aws:s3:::test-bucket/object';
  const { session, input } = authorityTestSession('aws', ['lambda:UpdateFunctionCode', 'lambda:InvokeFunction'], { functionArn: [arn] });
  let decision = 'allowed';
  const collector = awsEvidenceCollector({ command: '/test/aws', cwd: '/tmp', environment: {}, process: async request => {
    switch (request.args[1]) {
      case 'get-function-configuration': return JSON.stringify({ FunctionArn: arn, Role: role });
      case 'list-role-policies': return JSON.stringify({ PolicyNames: ['read-object'] });
      case 'get-role-policy': return JSON.stringify({ PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: target }] } });
      case 'list-attached-role-policies': return JSON.stringify({ AttachedPolicies: [] });
      case 'simulate-principal-policy': return JSON.stringify({ EvaluationResults: [{ EvalActionName: 's3:GetObject', EvalResourceName: target, EvalDecision: decision, MissingContextValues: [] }] });
      default: throw Error('Unexpected AWS read');
    }
  } });
  const inspect = () => preflightTools(session, { record: false, signal: input.signal, inspectors: [awsPermissionPreflight(collector)] });
  const report = await inspect();
  const check = report.checks.find(item => item.id === 'aws.lambda-code-role')!;
  assert.equal(check.status, 'finding');
  assert.ok(check.summary.startsWith('Potential escalation'));
  assert.ok(check.path.includes('aws:s3:GetObject'));
  assert.ok(check.evidence.some(item => item.source === 'aws:iam:SimulatePrincipalPolicy'));
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
  decision = 'explicitDeny';
  assert.equal((await inspect()).checks.find(item => item.id === 'aws.lambda-code-role')!.status, 'unknown');
});
