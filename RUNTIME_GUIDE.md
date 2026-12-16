# II Agent Runtime guide

[Quickstart](README.md#quickstart) · [Examples](README.md#examples) · [Source map](#source-map)

## Use the SDK in your project

The package ships ESM and TypeScript declarations. In a Node ESM project, install
from the Git revision you evaluated. Get that revision with `git rev-parse HEAD`
in the runtime checkout.

```sh
npm install 'github:intelligent-iterations/ii-agent-runtime#<commit>'
```

Copy [the SDK example configuration](example/runtime-configuration.json) into
your project as `config.example.json`, then run the following in a JavaScript
module.

```js
import { compileConfigurationFile } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { workerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';

const runtimeConfiguration = compileConfigurationFile('config.example.json');
console.log(workerResources(runtimeConfiguration).timeoutSeconds); // 300
```

If an earlier SDK configuration includes `source`, move the repository settings
to your application's configuration. The application supplies workspace files
and tool grants at launch. Software Factory's existing configuration format
keeps its own repository and App settings.

To see a validation error, copy the sample, remove `limits.timeoutMinutes`, and
pass the copy to `npm run quickstart:sdk -- path/to/your-copy.json`. The diagnostic
points to the missing field. Restore a whole number from 1 to 120.

### Package entry points

| Import | Use it for |
| --- | --- |
| `/runtime` | Compile configuration and execution inputs, reserve a run, define grants, analyze invokers, and record telemetry. |
| `/telemetry` | Record and inspect run journals, build OTLP payloads, and export them to a collector. |
| `/pipeline` | Project worker resources, choose an execution target, and provision and run a worker. |
| `/deployment` | Compile, validate, plan, and apply execution-host infrastructure. |
| `/tools` | Use provider tools, permission evidence adapters, and the worker gateway. |
| `/cli` | Format permission preflight reports. |
| `/schemas/*.json` | Validate authoring files in an editor or validator. |

See the [package export map](package.json) for exact import paths. Review the
[source changes](https://github.com/intelligent-iterations/ii-agent-runtime/commits/main/)
and rerun your integration checks before updating a pinned revision.

## Execute a bounded command

`environment.hosting` selects where the worker runs. `environment.provider`
selects Docker or OpenShell isolation. For a VM provider, supply `host` options
with control-process tools, scratch storage, and provider credentials. For
GitHub, pass an explicit `executionTarget` bound to an already allocated job.

This function takes the configuration path and the target options from your
application. It exercises worker provisioning, a bounded command, and cleanup.
The run is recorded by itself; `ii-agent-runtime console` shows it. See
[Run telemetry](#run-telemetry) to name runs or turn recording off.

```ts
import { compileConfigurationFile } from '@intelligent-iterations/ii-agent-runtime/runtime';
import {
  createExecutionTarget,
  workerResources,
  type ExecutionTargetOptions,
} from '@intelligent-iterations/ii-agent-runtime/pipeline';

export async function workerNodeVersion(
  configurationPath: string,
  targetOptions: ExecutionTargetOptions,
): Promise<string> {
  const runtimeConfiguration = compileConfigurationFile(configurationPath);
  const target = createExecutionTarget(runtimeConfiguration, targetOptions);
  try {
    const worker = await target.provision(workerResources(runtimeConfiguration));
    const version = await worker.run({
      command: 'node',
      args: ['--version'],
      timeoutMs: 5_000,
      maxOutputBytes: 1_024,
    });
    return version.trim();
  } finally {
    await target.close();
  }
}
```

For a full run, the application may load a prepared directory and perform
dependency setup before handing the worker any gateway credentials. Call
`worker.isolate()` and connect the isolated worker to an explicitly configured
gateway when the workload needs tool or model access. The gateway then uses the
supplied grants to authorize requests.

See [hosting configuration and credentials](modules/remote-host/README.md)
and [provider lifecycle evidence](test/live/deployment/EMULATORS.md). Cloud
provisioning uses OpenTofu and the remote worker connects over authenticated SSH.

## Set permissions and admission

Separate the worker's authority from the caller's authority to start a run.

- **Worker access.** Define the operations and resources the worker may use.
  The trusted host resolves provider credentials and the gateway enforces the
  grant on each request. Preflight can collect provider evidence before the
  application admits the tool session. The
  [Cloud Logging example](example/cloud-logging-agent/README.md) shows a grant
  tied to a particular service or function.
- **Indirect access.** A repository write can influence a deployment if a
  workflow executes a file the agent can change. Use the
  [Deployment Boundary Checker](example/deployment-boundary-checker/README.md)
  to see how preflight compares that path under different grants.
- **Who can start a run.** The application verifies the invoker and defines its
  launch policy. The runtime offers ordered reservations for concurrency, run,
  and spending limits. [Software Factory](example/software-factory/README.md)
  owns its GitHub approval rules and its issue-to-PR workflow.

The [Subagent Handoff example](example/subagent-handoff/README.md) uses declared
invokers to analyze an indirect path between two agents. This analysis produces
advisory findings from supplied declarations. The application owns routing.

## Version and retain run inputs

Compile runtime settings from strict JSON or YAML, or use `defineRuntime` in an
explicit TypeScript builder that emits data. Change a revision label when you
publish a new configuration. Keep the configuration and the resolved inputs for
the attempt that used them.

| Digest | What it identifies |
| --- | --- |
| `setupDigest` | The semantics of the runtime configuration. |
| `inputDigest` | The semantics of the resolved execution inputs for reuse or comparison. |
| `artifactDigest` | The exact canonical bytes of the configuration or execution input artifact, including the revision. |

The SDK can save and verify bounded artifacts against their expected digests.
Your application chooses storage, retention, and which outputs to preserve.
See the [runtime configuration schema](schemas/runtime-configuration.json) and
[execution inputs schema](schemas/execution-inputs.json).

## Run telemetry

Every run is recorded, with nothing to set up. Starting a worker, opening a
gateway or refusing an admission through the SDK writes a journal to the local
run history, which the console reads. The history is private to the launching
user and defaults to `~/.local/state/ii-agent-runtime/`, one directory per
project folder. Journals are kept until you delete them, and the events of one
run are capped at 2 MiB.

| To | Do this |
| --- | --- |
| Keep no history of a runtime | Set `history: false` in its configuration, which is `runtime.mjs` in a starter |
| Keep no history on this machine, except where code names a directory itself | Set `II_RUNTIME_HISTORY_DISABLED=1` |
| Keep it somewhere else | Set `II_RUNTIME_HISTORY_DIR` to a private directory |
| Leave one wrapped run out | Pass `runTelemetry({ history: false })` to `withRunTelemetry` |
| Leave one worker, gateway or preflight out | Pass it `record: false` |

The configuration's setting covers the target `createExecutionTarget` makes from
it, the gateway that target's worker connects to, and any `withRunTelemetry` run
that names it as its `configuration`. Work that is never given the configuration
cannot read it: a tool session refused before a worker starts, or a worker
started from plain resources. Wrap that work in `withRunTelemetry` with the
configuration, or pass it `record: false`. A recorder you pass yourself is
always used.

The SDK finds the run by itself, so nothing has to be passed around. A worker
and the gateway it connects to are one run. A run the SDK opens on its own ends
as `ended`, because only your application knows whether the work went well, or as
`failed` or `denied` when the worker did not start, the process exited with an
error or admission refused it. A run stopped by Ctrl-C or another signal your
process does not handle stays `started`.

Wrap the work in `withRunTelemetry` from `/runtime` to name the run and report
its outcome. Everything inside, at any depth, joins that run:

```js
import { withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';

await withRunTelemetry({}, { runtime: 'release-notes' }, async run => {
  // Start workers and open gateways here. Add your own events with run.record(source, type, data).
});
```

Name the harness, the worker, the configuration and the run's `limits` in the
context when the run has them. `runTelemetry({ file })` also writes one JSONL
summary line per run; examples read that path from `II_TELEMETRY_FILE`, so a
comparison of two setups writes two lines. `localRunHistory(projectDirectory)`
gives another project's history directory. Gateway and model usage are added to
the run's record automatically; call `observeModel` and `observeGateway` only
for sessions that are not the SDK's own. Store retained task inputs and outputs
under your application's own retention policy.

Add `otlp: { env, harnessName, modelProvider }` to `runTelemetry` to send each
finished run's journal to an OpenTelemetry collector over OTLP/HTTP JSON. `env`
holds the standard `OTEL_EXPORTER_OTLP_*` settings described below. Pass them
here so a collector credential need not stay in the process environment. Export
needs a history directory, because the journal is what it sends. A supervisor or
deployment stage recorded as `<stage>.started`, then `<stage>.completed` or
`<stage>.failed`, becomes its own span; every event is also a log record on the
same trace. Export is time-bounded and fail-open: the run's result and its
journal stand if the collector cannot be reached.

SDK callers can use `/telemetry` for event-level capture. The SDK owns the
journal, OTLP projections, and HTTP export. Callers supply a journal directory,
safe event metadata, and the harness and model provider names for OTLP.

To see journaled runs in a dashboard, run `ii-agent-runtime console`. See
[Use the console](#use-the-console).

### Codex starter telemetry

The Codex starter uses the SDK's `/telemetry` entry point. It sets the local
journal path and translates the events the Codex worker provides.

Each Codex starter run records supervisor events, gateway tool outcomes and
model calls, the admitted tool session, the preflight report and the worker
placement, and the parent and child tool metadata Codex exposes. Child thread
records include lineage, turns and token totals when Codex provides them. The
gateway is the source of record for tool decisions and billed usage. Codex
events originate inside the worker and provide diagnostic context.

The journal is private to the launching user and defaults to
`~/.local/state/ii-agent-runtime/`, grouped by starter directory. Set
`II_RUNTIME_HISTORY_DIR` to a private directory to move it. Set `history: false`
in `runtime.mjs`, or `II_RUNTIME_HISTORY_DISABLED=1`, to disable capture and
export for new runs.
Inspect it without starting a worker or making a network request.

```sh
node agent-runtime/telemetry.mjs list
node agent-runtime/telemetry.mjs show <run-id>
node agent-runtime/telemetry.mjs otlp <run-id> traces
```

`otlp` also takes `metrics` or `logs`. Set an endpoint in the trusted launch
environment to send all three signals at the end of each run.

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
node agent-runtime/run.mjs
```

The launcher appends `/v1/traces`, `/v1/metrics`, and `/v1/logs` to the base URL.
The per-signal `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` values accept
full URLs. `OTEL_EXPORTER_OTLP_HEADERS` accepts comma-separated `key=value` pairs
with percent-encoded values. `OTEL_EXPORTER_OTLP_TIMEOUT` defaults to 10,000 ms
and accepts 1 to 60,000 ms. Both settings support per-signal overrides. Keep
collector credentials in the trusted launch environment. Export supports
[OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding),
including the OpenTelemetry Collector and the bearer-authenticated
[ii-agent-telemetry collector](https://github.com/intelligent-iterations/ii-agent-telemetry).

Collector failures leave the run result and local journal available. Capture
flags interrupted or truncated harness activity. The journal excludes raw
prompts, reasoning, commands, tool arguments and results, and credential
values. It records credential references by provider, resource, key and
assignment. For the starter's host-file tool, it records the granted paths and
the requested paths that match the tool's input pattern. Unrecorded historical
events cannot be recovered.

## Use the console

`ii-agent-runtime console` opens a local dashboard of the runtimes on this
machine. It shows the run history of each runtime, what each run did and was
allowed to do, where it ran, the tools and grants it was admitted with, the
credential references those tools resolve, and the environments and harnesses
in use. It is read-only: it shows what journals and configuration files record
and never creates or edits a runtime, a tool or a configuration file.

The console reads SDK records only: the run journals the SDK writes and runtime
configuration files that `compileConfigurationFile` accepts. It works the same for the bundled starters and for any application
that uses the SDK in its own way.

```sh
ii-agent-runtime console                       # journals in the default location
ii-agent-runtime console --history ./runs --config ./runtimes
```

| Option | Meaning |
| --- | --- |
| `--history <directory>` | A folder to search for run journals, at any depth up to six levels. Repeatable. Defaults to `II_RUNTIME_HISTORY_DIR` when it is set, plus `~/.local/state/ii-agent-runtime/`. |
| `--config <path>` | A runtime configuration file, or a directory of `.json`, `.yaml` and `.yml` files. Repeatable. |
| `--port <port>` | A fixed port. By default the system picks a free one. |

### How the console finds and refreshes runs

A run journal is a folder named by its run ID, the run's start time in
milliseconds followed by a UUID, holding `run.json` and `events.jsonl`. The
console finds journals by that name:

- It searches each `--history` folder recursively, up to six levels and 2,000
  folders. It does not follow symbolic links or enter hidden folders or
  `node_modules`. Data sources says when a search stopped early.
- It keeps every run in memory and reads a run again only when the size,
  modification time or permissions of its `run.json` or `events.jsonl`
  change.
- The workspace has a version, a digest of every run's files and the date,
  which the server sends as the response's `ETag`. The page checks every five
  seconds while it is visible. An unchanged workspace is answered with
  `304 Not Modified` and no body.
- When something changed, the page redraws in place. It keeps the scroll
  position, the checks and disclosures that are open and the selected timeline
  row. It waits while a dialog or a form field is in use. A run in progress
  updates as its journal grows.
- A run the SDK will not read, for example because other users can read its
  files, is not shown. Data sources counts it on its folder.

### What each page reads

| Page | Source |
| --- | --- |
| Runtimes, Runs | Journal summaries (`run.json`): runtime, status, timing, harness, worker and configuration digest. A new configuration digest is a new revision. |
| Run timeline | Journal events (`events.jsonl`). `*.started` and `*.completed` pairs become spans when they share `callId`, `requestId`, `id` or `spanId`. Unknown events still appear. |
| Tool decisions | `tool.started` and `tool.completed` events with `verdict` (`allowed`, `refused` or `failed`), `status` and `durationMs`. Other string fields are shown as the call's target. The worker gateway records these for repository and tool calls. |
| Model usage | The latest `model.usage` event, otherwise the sum of `model.*.completed` usage, against the journal's `limits` when it has them. |
| Permissions, Tools and grants, Access and credentials | `tools.admitted` events. |
| Preflight | `preflight.completed` events, and `tools.admitted` or `admission.denied` for what admission decided. |
| Deployment, Environments | The `deployment.*` steps an execution target records, `deployment.target` events, the journal's worker summary and configuration files. |
| Definitions, Harnesses | Configuration files, and the harness recorded in each journal. |

Runs without the run-context events still appear with their timeline and
status. The permission and placement views say what was not recorded. `Ended` is
a run whose outcome no application reported; success rates leave it out.

### What a run records

Each part of the SDK records its own work in the current run:

| Part | Events |
| --- | --- |
| `preflightTools` | `preflight.completed` with the report. |
| `admitToolSession` | `tools.admitted` with the checks it required, or `admission.denied` with the reason and the checks that failed. |
| `openWorkerGateway` | `tool.started` and `tool.completed` for each repository and tool call, and for other requests outside the model API: the tool or repository, its resource fields and the arguments a grant restricts, the gateway's verdict, the status and the duration. |
| The OpenAI model gateway | `model.request.started` and `model.request.completed` with token counts for each request it sends. The run's totals, with the cost reserved, are in `model.usage`. |
| An execution target | `deployment.target`, `deployment.validated`, `deployment.compiled` with the host's files, `.started` then `.completed` or `.failed` for `deployment.plan`, `deployment.host`, `deployment.worker` and `deployment.teardown`, and `deployment.isolated`. |
| The worker | `agent.started`, then `agent.completed` or `agent.failed`, for each command run after isolation, unless your application records `agent.started` itself. |

A Docker or OpenShell worker on an existing machine has no host to compile, plan
or start. A failure is recorded without its message, which can quote provider
output.

`tools.admitted` holds each tool's name, provider, operation, description,
resource fields and input schema, every grant's exact values, and each
credential binding's provider, resource, key and assignment. Request and
response bodies, commands and their output, other tool arguments, the
credentials the runtime resolves and the gateway token are never recorded.

A call's resource fields, and the arguments a grant restricts, are recorded as
the agent sent them, even when the call is refused. The gateway leaves out
values that look like common providers' keys, but it cannot recognize every
secret, so treat journals as private.

The gateway also refuses some requests without recording them: those with a
wrong token or address, those over its request and size limits, and requests to
the model API (`/v1/`) that it does not serve or that the model gateway turns
down before sending.

A gateway or model session that several runs share reports its total so far to
each of them.

To record somewhere else, pass a `record` option to `preflightTools`,
`prepareTools`, `openWorkerGateway` or `target.provision`: a journal from
`beginRunJournal`, any object with a `record(source, type, data)` method, or
`false` to record nothing. A recorder that throws or rejects loses its events
with one warning. It never affects the work or its cleanup.

```js
import { beginRunJournal } from '@intelligent-iterations/ii-agent-runtime/telemetry';

const journal = beginRunJournal({ directory, metadata, configuration });
const worker = await target.provision(workerResources(compiled), { deadlineMs, signal, record: journal });
journal?.finish('succeeded');
```

A gateway given no recorder uses the one its tool session was admitted with, or
that of the worker it serves. For work the SDK does not do itself,
`recordExecutionPlacement`, `recordPreflightReport` and `recordToolSession` add
a worker's placement, a report or a session made elsewhere to a journal. Pass
the harness `name` in the journal metadata to label runs by adapter.

### Permissions view

The permission pages follow the SDK rule: a call is allowed only when one grant
for the tool matches every resource and argument constraint by exact value.

- **What this agent can do** lists each granted tool with its exact values,
  credential reference and how many calls were refused.
- **Who can do what** is a subjects by tools matrix. A cell opens the call
  tester for that pair.
- **Test a call** evaluates a call in the browser against the recorded grants
  and names the field that refused it. Input-schema validation and credential
  expiry still apply at run time.
- **Permission preflight** shows coverage first, findings with their authority
  path and evidence, then unknown, clear and not-applicable checks. A partial
  or unknown result is never shown as clear.
- **Where the access leads** draws a check's graph: the agent, its grants, the
  files they cover, the workflow jobs that run those files, the secrets and
  identities each job holds, and what those can reach. The escalation path is
  marked. The GitHub workflow check provides one; an inspector of your own can
  set `graph` on a check.
- Each refused call in a run timeline explains which constraint did not match.

### Security

The console is for the user who started it, but it has no login: while it runs,
anyone with an account on the same machine can open it. Do not leave it running
on a shared machine.

- It listens on `127.0.0.1` only and answers requests addressed to that
  address and port.
- Pages load only the console's own files under a strict content security
  policy. Responses are not cached.
- It answers `GET` requests only. Any other method is refused.
- It reads journals and configuration files and never resolves a credential.
  Journals keep credential references, not values.

## Compile a host declaration with the CLI

The `ii-agent-runtime compile` command takes a runtime configuration, in YAML or
JSON, or a separate execution-host declaration. With a runtime configuration one
file describes the agent and the machine it runs on: `compile` validates the
whole file, then compiles the host in `environment.hosting`. A runtime hosted on
GitHub Actions has no machine to compile, and the command says so.

```sh
ii-agent-runtime compile release-notes.yaml --output-directory compiled-host
```

To compile a host on its own, save this as `host-declaration.json`.

```json
{
  "schemaVersion": 1,
  "id": "example-host",
  "provider": "hetzner",
  "infrastructure": {
    "location": "nbg1",
    "server_type": "cx23",
    "image": "ubuntu-24.04",
    "ssh_keys": [123],
    "firewall_ids": [123]
  },
  "providerConfiguration": {}
}
```

Run the compile command from a built checkout.

```sh
node dist/deployment/cli.js compile host-declaration.json --output-directory compiled-host --format json
```

Compilation writes the deployment manifest and IaC locally. Replace the
placeholder IDs when authoring a configuration for an actual host. For an
installed package, use the `ii-agent-runtime` binary and run
`ii-agent-runtime --help` for its commands. With `--format json`, errors go to
stderr as JSON. Exit status 2 indicates a usage error and 1 indicates an
operation error.

## Source map

Focused tests sit beside the source they exercise. Tests spanning multiple
capabilities and live-provider checks are under [test/](test).

| Folder | Responsibility |
| --- | --- |
| [src/configuration](src/configuration) | Runtime settings, execution inputs, and artifact validation. |
| [src/deployment](src/deployment) | Host declarations, provider mappings, plans, and infrastructure operations. |
| [src/execution](src/execution) | Worker contracts, resource limits, Docker, OpenShell, and remote targets. |
| [src/permissions](src/permissions) | Tools, grants, preflight, and provider evidence. |
| [src/admission](src/admission) | Run reservations and spending limits. |
| [src/gateway](src/gateway) | Mediation of worker requests. |
| [src/model-access](src/model-access) | Model sessions, budgets, and the OpenAI adapter. |
| [src/telemetry](src/telemetry) | Host-side run journals, JSONL summaries, run-context events, and OTLP export. |
| [src/console](src/console), [console](console) | The local console server, its workspace model, and the dashboard pages. |
| [src/public-api](src/public-api) | Package entry points. |

## Direction

The SDK runs prepared harness commands. The model gateway and usage handling
cover OpenAI, and the Software Factory example shows how to supply a Codex
invocation. Native Claude Code and OpenCode integrations and additional execution
environments are longer-term directions.

The intended evaluation flow uses retained inputs and outputs to run external
evaluators such as SWE-bench or Harbor. The application supplies evaluator-specific
inputs and keeps each evaluation result alongside the original run evidence.
The current SDK supplies primitives for recording and validating run artifacts.
