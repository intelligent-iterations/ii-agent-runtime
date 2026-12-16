<div align="center">

# <img src="assets/orca.png" width="44" height="44" align="middle" alt=""> II Agent Runtime

![Open source Agent Runtime: Bring your harness. Keep your infrastructure. Permissions, deploy, and telemetry. An orca in a captain's hat swims beside a harbor dock with a sailboat, a tugboat, and a container ship, under a lit lighthouse.](assets/runtime-banner.jpg)

**Define agent runtimes in code. Deploy them anywhere.**

[![Source version](https://img.shields.io/github/package-json/v/intelligent-iterations/ii-agent-runtime/main?label=source%20version)](package.json)
[![Node.js: >=22.16](https://img.shields.io/badge/Node.js-%3E%3D22.16-339933?logo=nodedotjs&logoColor=white)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/intelligent-iterations/ii-agent-runtime/badge)](https://scorecard.dev/viewer/?uri=github.com/intelligent-iterations/ii-agent-runtime)
[![Slack: join the community](https://img.shields.io/badge/Slack-join%20the%20community-4A154B?logo=slack&logoColor=white)](https://join.slack.com/t/intelligentit-edj1226/shared_invite/zt-4js1aoysi-o5J8vT6IMdV23p2yQ4VRdA)

[Features](#features) · [Quickstart](#quickstart) · [Examples](#examples) · [What works today](#what-works-today) · [SDK guide](RUNTIME_GUIDE.md) · [Website](https://agentruntime.ca)

</div>

II Agent Runtime is an open-source TypeScript SDK for running coding agents.
One file defines a runtime: the worker, the agent, its tools, and its budget.
Deploy it to your cloud, a GitHub Actions job, or Docker on your laptop.

A credential proxy, telemetry, and spending caps come built in.

## Features

- **Define it in code.** One file declares the worker, the agent, the tools it can use, and its limits. Review and version it like the rest of your code.
- **Deploy anywhere.** Your cloud, a GitHub Actions job, or Docker on your laptop.

  <p>
  <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/aws-dark.svg"><img src="assets/logos/aws.svg" alt="AWS" height="28"></picture>&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/azure.svg" alt="Microsoft Azure" height="28">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/google-cloud.svg" alt="Google Cloud" height="28">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/oracle-cloud.svg" alt="Oracle Cloud (OCI)" height="12">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/digitalocean.svg" alt="DigitalOcean" height="28">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/hetzner.svg" alt="Hetzner" height="28">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/github-actions.svg" alt="GitHub Actions" height="28">&nbsp;&nbsp;&nbsp;
  <img src="assets/logos/docker.svg" alt="Docker" height="24">
  </p>

- **Credential proxy.** Keys stay at a gateway outside the worker. The agent never sees them.
- **Run records.** Every run keeps a journal, with nothing to set up: each tool call with the gateway's decision, the deployment steps, and model use against its limits. Set `history: false` in the runtime's configuration to [turn it off](RUNTIME_GUIDE.md#run-telemetry). Open them in a [local console](RUNTIME_GUIDE.md#use-the-console), or send them to an OpenTelemetry collector.
- **Isolate the agent.** A fresh worker per run, with CPU, memory, disk, and time limits. Removed when the run ends.
- **Grant exact access.** Define tools with configured access. Broad keys can be narrowed programmatically.
- **Security checks.** Preflight shows what the agent could reach, including the workflow it could edit to reach more.
- **Cap the spend.** Concurrency, run counts, monthly cost, and each run's requests and tokens.

## Quickstart

Needs Node.js 22.16 or newer, Docker, and an OpenAI key.

```sh
npm install 'github:intelligent-iterations/ii-agent-runtime#<commit>'
npx ii-agent-runtime init --harness codex
read -rs OPENAI_API_KEY && export OPENAI_API_KEY
node agent-runtime/run.mjs
```

<img src="assets/quickstart-run.svg" alt="Codex runs in an isolated worker. Reading welcome.txt is allowed, reading private-notes.txt is refused because it is not in the grant, and Codex reports both. The run used 4 model requests, about 8 cents." width="760">

`read -rs` keeps the key in your shell, not in a file. It goes to the gateway, never to the agent.

Edit `agent-runtime/runtime.mjs` to change what the agent runs and can reach.

- **No key?** `npx ii-agent-runtime init` runs the same starter with a scripted agent.
- **See the run.** `npx ii-agent-runtime console` opens a read-only dashboard of your runs on your machine. [Use the console](RUNTIME_GUIDE.md#use-the-console).
- **Run telemetry.** The Codex starter records tool and subagent activity and can send OpenTelemetry traces, metrics, and logs to a collector. [Configure Codex starter telemetry](RUNTIME_GUIDE.md#codex-starter-telemetry).
- **An example app:** [Software Factory](example/software-factory/README.md) turns a GitHub issue into a pull request.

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

<details>
<summary><strong>What it looks like in code</strong></summary>
<br/>

**1. Define a tool.** Its credential is resolved outside the sandbox.

```ts
import {
  createGrant,
  createToolSession,
  defineTool,
} from '@intelligent-iterations/ii-agent-runtime/runtime';

const readErrors = defineTool({
  name: 'read-errors',
  credential: {
    provider: 'gcp', resource: 'logging', key: 'reader', assignment: 'support-agent',
  },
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

**3. Check every call.**

```ts
const session = createToolSession({
  subject: 'support-agent',
  tools: [readErrors],
  grants: [grant],
  context,
  resolveCredential,
});

await session.invoke('read-errors', {
  project: 'shop-prod', service: 'checkout',
}); // allowed
await session.invoke('read-errors', {
  project: 'shop-prod', service: 'payments',
}); // TOOL_DENIED
```

`listErrors`, `context`, and `resolveCredential` are your code. [SDK guide](RUNTIME_GUIDE.md)

</details>

## Examples

Each one runs with `npm run quickstart`, without an account or key.

| Example | What it does |
| --- | --- |
| [Software Factory](example/software-factory/README.md) | File a GitHub issue, get a pull request. |
| [Cloud Logging Agent](example/cloud-logging-agent/README.md) | Ask Codex what failed recently in one cloud service. |
| [Deployment Boundary Checker](example/deployment-boundary-checker/README.md) | Check whether an agent could reach production credentials. |
| [Subagent Handoff](example/subagent-handoff/README.md) | A read-only planner hands a precise fix to a coder. |
| [Video Editing](example/video-editing/README.md) | Render video projects in a worker with no network. |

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
  runtime -->|"every run"| records
```

[Worker lifecycle and permissions](RUNTIME_GUIDE.md)

## What works today

| ✅ Works today | 🚧 Being wired up | 💭 Planned, no code yet |
| --- | --- | --- |
| Docker workers with CPU, memory, disk, and time limits | Self-hosting setup | Claude Code and OpenCode |
| Scoped tools, exact grants, credentials held at the gateway | Git pushes limited to the run's own branch | Model providers beyond OpenAI |
| Codex, through an OpenAI gateway with request, token, and cost caps | Run traces and task replay in Software Factory | Child runs with narrower access |
| Limits on concurrency, run counts, and spending | | Approval in the middle of a run |
| Run journals with every tool and repository decision, and a [local console](RUNTIME_GUIDE.md#use-the-console) | | |
| Run records with digests, and opt-in [JSONL telemetry](RUNTIME_GUIDE.md#run-telemetry) | | An append-only run journal |
| Cloud VMs on six providers ([emulator-tested](test/live/deployment/EMULATORS.md), no live account yet) | | Grading saved runs with SWE-bench or Harbor |
| GitHub Actions (in a job you allocate) | | |
| OpenShell isolation (experimental, no disk limits) | | |
| Permission preflight for GitHub, AWS, Google Cloud, and Azure (tested on recorded responses) | | |

<sub>Runs what you ask, once. Restarts, retries, scaling, and scheduling are yours. Version 0.1, so pin a commit. <a href="RUNTIME_GUIDE.md#direction">Direction</a></sub>

## Community

[Slack](https://join.slack.com/t/intelligentit-edj1226/shared_invite/zt-4js1aoysi-o5J8vT6IMdV23p2yQ4VRdA) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

---

<p align="center"><sub><a href="LICENSE">Apache License 2.0</a> · Copyright 2026 Intelligent Iterations</sub></p>
