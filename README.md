<div align="center">

# <img src="assets/orca.png" width="44" height="44" align="middle" alt=""> II Agent Runtime

![Open source Agent Runtime: Bring your harness. Keep your infrastructure. Permissions, deploy, and telemetry. An orca in a captain's hat swims beside a harbor dock with a sailboat, a tugboat, and a container ship, under a lit lighthouse.](assets/runtime-banner.jpg)

**Run coding agents on infrastructure you control, with permissions enforced outside the agent.**

[![Source version](https://img.shields.io/github/package-json/v/intelligent-iterations/ii-agent-runtime/main?label=source%20version)](package.json)
[![Node.js: >=22.16](https://img.shields.io/badge/Node.js-%3E%3D22.16-339933?logo=nodedotjs&logoColor=white)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/intelligent-iterations/ii-agent-runtime/badge)](https://scorecard.dev/viewer/?uri=github.com/intelligent-iterations/ii-agent-runtime)
[![Discord: join the community](https://img.shields.io/badge/Discord-join%20the%20community-5865F2?logo=discord&logoColor=white)](https://discord.gg/DEGQX9RVNn)

[Quickstart](#quickstart) · [In code](#in-code) · [Examples](#examples) · [How it works](#how-it-works) · [What works today](#what-works-today) · [SDK guide](RUNTIME_GUIDE.md) · [Website](https://agentruntime.ca) · [Discord](https://discord.gg/DEGQX9RVNn)

</div>

II Agent Runtime is an open-source TypeScript SDK for the infrastructure around
a coding agent. You bring the agent and the task. The runtime:

- **Deploys** a worker where you choose: a VM in your cloud, or a GitHub Actions job.
- **Isolates** the agent with Docker or OpenShell, under CPU, memory, disk, and time limits.
- **Enforces** access at a gateway, so credentials never enter the sandbox.
- **Checks** permissions before a run, including paths you did not intend.
- **Caps** concurrency, run counts, and spending.
- **Records** what ran: the configuration, the inputs, and the outcome.

## Quickstart

Define a runtime, grant it one tool, and run an agent in an isolated worker.
You need Node.js 22.16 or newer and Docker. No account and no API key.

```sh
git clone https://github.com/intelligent-iterations/ii-agent-runtime.git
cd ii-agent-runtime
npm ci
npm --prefix example/quickstart ci
npm --prefix example/quickstart run --silent quickstart
```

![A terminal running npm run --silent quickstart: an isolated worker is provisioned, the agent's read of the granted welcome.txt is allowed (HTTP 200), its read of private-notes.txt is refused (HTTP 403), and its direct network request is blocked.](assets/quickstart.jpg)

The agent asks for two files on the host and gets the one its grant covers.
Then it tries the network directly and cannot get out. It is a scripted
stand-in, not a model, which is why the run needs no key.

The whole runtime is one file: [`src/runtime.ts`](example/quickstart/src/runtime.ts).
[Change the grant, swap the tool, or bring your own harness.](example/quickstart/README.md#make-it-yours)

To use the SDK in your own project, install a pinned revision and follow the
[SDK guide](RUNTIME_GUIDE.md#use-the-sdk-in-your-project).

```sh
npm install 'github:intelligent-iterations/ii-agent-runtime#<commit>'
```

<details>
<summary><strong>Reading this as a coding agent?</strong></summary>
<br/>

Everything here runs without accounts or keys, so you can try it before asking
your human for credentials.

- Install with `npm ci` at the repository root. It also builds the SDK.
- Each example is a standalone package. Run `npm --prefix example/<name> ci`,
  then `npm --prefix example/<name> run --silent quickstart`. Only `quickstart`
  and `cloud-logging-agent` need Docker.
- The public API is the set of entry points in the `exports` of
  [package.json](package.json). [RUNTIME_GUIDE.md](RUNTIME_GUIDE.md) says what
  each one is for and maps capabilities to source folders.
- The shortest path to real usage is an example's `src/runtime.ts`.
- `npm run check` runs the type, boundary, and test checks.
  [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

</details>

<p align="center">
<picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/aws-dark.svg"><img src="assets/logos/aws.svg" alt="AWS" height="30"></picture>&nbsp;&nbsp;&nbsp;
<img src="assets/logos/azure.svg" alt="Microsoft Azure" height="30">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/google-cloud.svg" alt="Google Cloud" height="30">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/oracle-cloud.svg" alt="Oracle Cloud (OCI)" height="12">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/digitalocean.svg" alt="DigitalOcean" height="30">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/hetzner.svg" alt="Hetzner" height="30">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/github-actions.svg" alt="GitHub Actions" height="30">&nbsp;&nbsp;&nbsp;
<img src="assets/logos/docker.svg" alt="Docker" height="26">
</p>

## Why

The usual way to limit an agent is a sentence in the prompt:

> "Only read staging. Don't touch production."

That is a request. II Agent Runtime makes it a control. The agent gets access
that can read staging and cannot touch production, because the agent never
holds the credential.

## In code

**1. Define a tool.** One bounded operation. Its credential is a reference that
is resolved outside the sandbox.

```ts
import {
  createGrant,
  createToolSession,
  defineTool,
} from '@intelligent-iterations/ii-agent-runtime/runtime';

const readErrors = defineTool({
  name: 'read-errors',
  credential: { provider: 'gcp', resource: 'logging', key: 'reader', assignment: 'support-agent' },
  operation: {
    provider: 'gcp',
    id: 'logging.entries.list',
    description: 'Read recent errors for one service.',
    resourceFields: ['project', 'service'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'service'],
      properties: { project: { type: 'string' }, service: { type: 'string' } },
    },
    execute: ({ project, service }, credential) => listErrors(project, service, credential),
  },
});
```

**2. Grant it.** Exact resources, no wildcards.

```ts
const grant = createGrant({
  subject: 'support-agent',
  tool: readErrors,
  resources: { project: ['shop-prod'], service: ['checkout'] },
});
```

**3. Let the host check every call.** The grant is checked before a credential
is resolved.

```ts
const session = createToolSession({
  subject: 'support-agent',
  tools: [readErrors],
  grants: [grant],
  context,
  resolveCredential,
});

await session.invoke('read-errors', { project: 'shop-prod', service: 'checkout' }); // runs
await session.invoke('read-errors', { project: 'shop-prod', service: 'payments' }); // TOOL_DENIED
```

`listErrors`, `context`, and `resolveCredential` are your code.
[Full walkthrough in the SDK guide](RUNTIME_GUIDE.md)

## Examples

Each one is a small tool you can fork, with a `quickstart` that needs no
account or key.

| Example | What it does | What it shows |
| --- | --- | --- |
| [Software Factory](example/software-factory/README.md) | File a GitHub issue, get a pull request. Codex does the work in an isolated worker and the hub replies with the pull request. | A full application on the runtime, with a launch policy, budgets, and tokens scoped to one repository. |
| [Cloud Logging Agent](example/cloud-logging-agent/README.md) | Ask Codex what failed recently in one Cloud Run service or Cloud Function. | Credential isolation. The gateway holds the Google credential and allows one read on one resource. |
| [Deployment Boundary Checker](example/deployment-boundary-checker/README.md) | Answer "can my coding agent change anything that runs with production credentials?" before you grant write access. | Permission preflight against GitHub workflow evidence. |
| [Subagent Handoff](example/subagent-handoff/README.md) | A read-only planner finds the bug and hands a precise fix to a coder. | Cross-agent analysis. It warns that the planner can reach the coder's write access through the handoff. |
| [Video Editing](example/video-editing/README.md) | Render HyperFrames, Remotion, or MoviePy projects in a disposable worker with no network. | Bounded, offline execution of untrusted code, with cleanup you can verify. |

![Deployment Boundary Checker quickstart using recorded GitHub responses. Broad grants produce FINDING and block admission. Restricted grants produce CLEAR and admit the tool session.](assets/deployment-boundary-quickstart.jpg)

<p align="center"><sub>The Deployment Boundary Checker comparing two grants on the same repository.</sub></p>

## How it works

```mermaid
flowchart TB
  app["Your application<br/>agent, task, and grants"]
  subgraph worker["Isolated worker"]
    agent["Your agent"]
  end
  subgraph host["Trusted host, on your infrastructure"]
    runtime["II Agent Runtime"]
    records[("Run records")]
    gateway["Gateway<br/>holds credentials<br/>checks every call"]
  end
  providers["Models and tools<br/>OpenAI, GitHub, cloud APIs"]
  app -->|"run request"| runtime
  runtime -->|"provision, run, clean up"| agent
  agent -->|"scoped requests"| gateway
  gateway -->|"granted calls only"| providers
  runtime -->|"when configured"| records
```

Your application supplies the agent, the task, and the grants. The runtime
provisions the worker, runs bounded commands, and cleans up. Once the worker is
isolated, its only route out is the gateway, which holds the credentials and
checks each call against the grants.
[Worker lifecycle and permission model](RUNTIME_GUIDE.md)

## What works today

| ✅ Works today | 🚧 Being wired up | 💭 Opinions, pending code |
| --- | --- | --- |
| Workers isolated with Docker or OpenShell, with resource limits and cleanup | Claude Code and OpenCode integrations | Grading a saved run with SWE-bench or Harbor without running it again |
| VMs on AWS, Azure, Google Cloud, OCI, DigitalOcean, and Hetzner through OpenTofu, or a GitHub Actions job you allocated | More places to run a worker | |
| Scoped tools, and a gateway that holds the credentials | | |
| Permission preflight with evidence from GitHub, AWS, Google Cloud, and Azure | | |
| Limits on concurrency, run counts, and spending, plus an OpenAI gateway with request, token, and cost caps | | |
| Codex, or any harness command you prepare | | |
| Run records with digests, and opt-in [JSONL telemetry](RUNTIME_GUIDE.md#run-telemetry) | | |

<sub>This is version 0.1, so pin a commit. The cloud adapters are verified against provider emulators with pinned OpenTofu providers. Guest boot, cloud IAM, and live networking are not covered by that, so verify those in your own account. <a href="test/live/deployment/EMULATORS.md">Provider evidence</a> · <a href="modules/remote-host/README.md">Hosting setup</a> · <a href="RUNTIME_GUIDE.md#direction">Direction</a></sub>

## Community

- **[Discord](https://discord.gg/DEGQX9RVNn)**: ask a question, show what you are building, or tell us what broke.
- **[CONTRIBUTING.md](CONTRIBUTING.md)**: the Coding Law and the checks to run before a pull request.
- **[SECURITY.md](SECURITY.md)**: report a vulnerability privately.

---

<p align="center"><sub><a href="LICENSE">Apache License 2.0</a> · Copyright 2026 Intelligent Iterations</sub></p>
