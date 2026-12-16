# Software Factory

File a GitHub issue, get a pull request. Software Factory gives an organization one
private **hub** repository. People open an **Agent task** issue there, name one of
the organization's repositories and describe the work. A Codex agent does it in an
isolated container and the hub replies with the pull request.

Built on [II Agent Runtime](../../README.md).

## Quickstart

Start with the runtime definition for the Factory's settings and the artifact it
passes to runtime infrastructure. [runtime.ts](src/runtime.ts)

- Worker limits, target, and model settings used by the quickstart. [config.example.json](config.example.json)
- Policy for who can launch a task. [launch-policy.ts](src/intake/launch-policy.ts)
- Execution target, Codex harness, model gateway, and GitHub source. [factory-pipeline.ts](src/execution/factory-pipeline.ts)
- GitHub API calls and scoped installation tokens. [github-api.ts](src/github/github-api.ts) · [github-app-auth.ts](src/github/github-app-auth.ts)

From the repo root, run `npm ci`, then
`npm --prefix example/software-factory ci` and
`npm --prefix example/software-factory run quickstart`. The Factory CLI
validates the bundled Factory configuration, including its GitHub App settings,
and prints the setup and artifact digests for the SDK configuration. This uses no GitHub organization, registry, or model key.

## Set up

You need Node.js 22.16+, the GitHub CLI, Docker, and owner access to the organization.

1. Build the worker image the agent runs in, push it to a registry the hub can read,
   and note its digest:

   ```sh
   docker buildx build --platform linux/amd64 --build-arg CODEX_VERSION=0.159.2 \
     -t ghcr.io/OWNER/software-factory-worker:codex-0.159.2 --push example/software-factory/worker-image
   ```

   If the image is private, give the hub repository Read access under the package's
   **Manage Actions access**. Don't add an `org.opencontainers.image.source` label
   that names a private repository.

2. Onboard:

   ```sh
   example/software-factory/onboard.sh --worker-image ghcr.io/OWNER/software-factory-worker@sha256:<digest>
   ```

   It creates the hub repository, a GitHub App and the hub's secrets, asks for an
   OpenAI API key, and asks you to approve the limits. Rerun it to resume or to
   change the limits.

## Use

Open an **Agent task** issue in the hub: the repository, an optional base branch,
and the task. The hub replies when the agent starts and again with the pull request.
Close and reopen the issue to retry.

## Limits and costs

- Only someone with write access to the named repository can start an agent
  (or, if you choose label approval, add the approval label).
- Defaults for the whole organization: 3 agents at once, 20 runs and $250 a month,
  $10 of model use and 15 minutes per run. Each run reserves its budget before it
  starts. Change them by rerunning onboarding or editing `.software-factory/policy.json`
  in the hub; set `limits.enabled` to `false` there to pause.
- Runs use GitHub-hosted runners (billed to your organization) and your OpenAI key.

## Security

- The App key and the OpenAI key stay in the hub's trusted job; the agent never gets them.
- The agent's network reaches only a gateway that adds credentials outside the
  container. Dependencies install first, with internet access and no keys.
- Each run gets short-lived tokens scoped to the one repository. The agent pushes a
  task branch and the hub opens the pull request; protect your default branch,
  because the agent's token can write to the repository.

Hubs created under the earlier name, Agent Factory, keep their `agent-factory`
repository, workflow, folder and secret names.

## Roadmap

- Install the pinned Codex CLI at run time on the official Node image, so no one has to build an image.
- Limit the setup step's network to package registries.
- Per-repository worker images (for example mobile or browser toolchains).

### Agent hosting

The existing factory policy selects the agent host through `environment.hosting`.
New example policies explicitly select `{ "provider": "github" }`. Existing
policies must add that selection, or a supported cloud configuration. The runtime
rejects a missing deployment target; it does not choose GitHub for the factory.
For GitHub execution, the example verifies its Actions job identity and explicitly
binds that job's Docker or OpenShell target to the runtime. The runtime does not
infer the agent's location from the process invoking it.
See [configurable agent hosting](../../modules/remote-host/README.md) for configuration, credentials,
provider implementation status, and the distinction between emulator checks and
live-cloud verification. Hosting does not introduce a webhook service or change
the factory's issue workflow.

## Run telemetry

Set the hub repository Actions variable `II_TELEMETRY_FILE` to a writable JSONL path on the runner. For a direct launch, pass it in the trusted process environment. The host records the outcome and available usage for each run. [Run telemetry](../../RUNTIME_GUIDE.md#run-telemetry)

Each `hub-launch` run is also recorded as a journal (launch decision, deployment steps, every repository call with the gateway's decision, agent, model requests, pull request, cleanup) in the run history the local console reads, on the machine that runs it (a GitHub-hosted runner discards it with the job); set `II_RUNTIME_HISTORY_DISABLED=1` to turn that off or `II_RUNTIME_HISTORY_DIR` to choose another directory.

To keep each run's journal after the job and open it in the console, set `artifacts.runHistory` to `true` in the hub's
`policy.json`. The journal then goes in the evidence folder the hub workflow already uploads, within
`artifacts.maxBytes` and for `artifacts.retentionDays`; one that does not fit is left out with a warning. It is off by
default because it adds to what the hub stores on GitHub. Everyone who can read the hub repository can download it.
Download it with private permissions, which the console requires:

```sh
(umask 077; gh run download RUN_ID --repo OWNER/software-factory --dir ./hub-runs)
ii-agent-runtime console --history ./hub-runs
```

You can also send each journal to an OpenTelemetry collector. Set the hub's Actions variable
`OTEL_EXPORTER_OTLP_ENDPOINT` to the collector's OTLP/HTTP base URL and, if it needs a token, the Actions secret
`OTEL_EXPORTER_OTLP_HEADERS` (for example `Authorization=Bearer%20<token>`). When a run ends, the trusted job sends
its journal as traces (the run, dependency setup, the agent and each model request), metrics and logs (every recorded
event, such as the launch decision, the budget reservation, the repository grant and the pull request). The launch
takes these settings out of its environment before anything starts, so the agent never sees them, and a collector
that cannot be reached only warns. Hubs set up before this version get the settings in their workflow when you rerun
onboarding.
