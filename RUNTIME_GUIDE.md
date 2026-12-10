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

Examples read `II_TELEMETRY_FILE` from the trusted launch environment. Set it to
a JSONL path with a writable parent. Each run or check writes its own record, so
a comparison of two setups writes two records.

SDK callers can pass `telemetryToFile(path)` to `withRunTelemetry` from
`/runtime`. The wrapper records a run ID, timing, and status. Pass the model and
worker gateway snapshot getters to `observeModel` and `observeGateway` to add
selected usage counters. The record contains run metadata and counters. Store
retained task inputs and outputs under your application's own retention policy.

SDK callers can use `/telemetry` for event-level capture. The SDK owns the
journal, OTLP projections, and HTTP export. Callers supply a journal directory,
safe event metadata, and the harness and model provider names for OTLP.

### Codex starter telemetry

The Codex starter uses the SDK's `/telemetry` entry point. It sets the local
journal path and translates the events the Codex worker provides.

Each Codex starter run records supervisor events, gateway tool outcomes and
model calls, and the parent and child tool metadata Codex exposes. Child thread
records include lineage, turns and token totals when Codex provides them. The
gateway is the source of record for tool decisions and billed usage. Codex
events originate inside the worker and provide diagnostic context.

The journal is private to the launching user and defaults to
`~/.local/state/ii-agent-runtime/`, grouped by starter directory. Set
`II_RUNTIME_HISTORY_DIR` to a private directory to move it or set
`II_RUNTIME_HISTORY_DISABLED=1` to disable capture and export for new runs.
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
prompts, reasoning, commands, tool arguments and results, and credentials. For
the starter's host-file tool, it records requested paths that match the tool's
input pattern. Unrecorded historical events cannot be recovered.

## Compile a host declaration with the CLI

The `ii-agent-runtime compile` command takes an execution-host declaration.
To try local compilation, save this as `host-declaration.json`.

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
| [src/telemetry](src/telemetry) | Host-side run journals, JSONL summaries, and OTLP export. |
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
