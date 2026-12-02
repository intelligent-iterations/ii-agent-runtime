import { writeFileSync } from 'node:fs';
import { stringify } from 'yaml';
import { ProcessFailure } from '../host-process/trusted-process.js';
import { OPENSHELL_VERSION, type OpenShellPolicy, verifyOpenShellPolicy } from './openshell-policy.js';

interface PolicyHost {
  cli(args: string[], timeoutMs?: number, cleanup?: boolean): Promise<string>;
  wait(delayMs: number): Promise<unknown>;
}

/** Apply and verify policy through the pinned OpenShell CLI. */
export class OpenShellPolicyControl {
  constructor(private readonly sandbox: string, readonly path: string, private readonly host: PolicyHost) {}

  async assertVersions(): Promise<void> {
    const cliVersion = await this.cliVersion();
    if (cliVersion !== `openshell ${OPENSHELL_VERSION}`) throw Error(`OpenShell version mismatch: requires ${OPENSHELL_VERSION}`);
    const gateway = JSON.parse(await this.host.cli(['status', '--output', 'json']));
    if (gateway.status !== 'connected' || gateway.version !== OPENSHELL_VERSION)
      throw Error(`OpenShell gateway version mismatch: requires ${OPENSHELL_VERSION}`);
  }

  async disableAdvisor(): Promise<void> {
    const advisor = (await this.settings()).settings?.agent_policy_proposals_enabled;
    if (advisor?.scope === 'global') {
      if (advisor.value !== 'false') throw Error('OpenShell global policy advisor must be disabled');
    } else {
      await this.host.cli(['settings', 'set', this.sandbox, '--key', 'agent_policy_proposals_enabled', '--value', 'false']);
    }
  }

  write(policy: OpenShellPolicy): void {
    writeFileSync(this.path, stringify(policy), { mode: 0o600 });
  }

  async apply(policy: OpenShellPolicy, cleanup: boolean): Promise<void> {
    this.write(policy);
    await this.host.cli(['policy', 'set', this.sandbox, '--policy', this.path, '--wait'], 60_000, cleanup);
    await this.check(policy, cleanup);
  }

  async check(policy: OpenShellPolicy, cleanup = false): Promise<void> {
    verifyOpenShellPolicy(await this.host.cli(['sandbox', 'get', this.sandbox, '--policy-only'], 60_000, cleanup), policy);
    const effective = await this.settings(cleanup);
    if (effective.sandbox !== this.sandbox || effective.settings?.agent_policy_proposals_enabled?.value !== 'false')
      throw Error('OpenShell policy advisor must be disabled');

    for (let attempt = 0; attempt < 30; attempt++) {
      const state = JSON.parse(await this.host.cli(['sandbox', 'get', this.sandbox, '--output', 'json'], 60_000, cleanup));
      if (activated(state, this.sandbox)) return;
      await this.host.wait(500);
    }
    throw Error('OpenShell policy activation timed out');
  }

  private async cliVersion(): Promise<string> {
    try { return (await this.host.cli(['--version'])).trim(); }
    catch (error) {
      if (error instanceof ProcessFailure && (error.kind === 'canceled' || error.kind === 'deadline')) throw error;
      throw Error(`OpenShell ${OPENSHELL_VERSION} CLI is unavailable`);
    }
  }

  private async settings(cleanup = false) {
    return JSON.parse(await this.host.cli(['settings', 'get', this.sandbox, '--json'], 60_000, cleanup));
  }
}

function activated(sandboxStatus: any, sandbox: string): boolean {
  if (sandboxStatus.name !== sandbox || sandboxStatus.phase !== 'Ready' || sandboxStatus.configuration_admission?.state !== 'accepted')
    throw Error('OpenShell policy is not confirmed active');
  const admitted = sandboxStatus.configuration_admission.policy_version;
  const active = sandboxStatus.current_policy_version;
  if (!Number.isSafeInteger(admitted) || admitted < 1 || !Number.isSafeInteger(active) || active < 0)
    throw Error('OpenShell policy activation versions are invalid');
  return active === admitted;
}
