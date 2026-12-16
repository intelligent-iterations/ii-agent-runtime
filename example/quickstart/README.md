# Quickstart

Define a runtime, grant it one tool, and run an agent in an isolated worker.
One command, no account, no API key.

The agent in this example is a scripted stand-in, not a model. That keeps the
first run free of keys, and it makes the three outcomes below the same every
time. [Swap in your own harness](#make-it-yours) when you are ready.

Built on [II Agent Runtime](../../README.md).

## Install

You need Node.js 22.16 or newer and Docker: Docker Desktop or Colima on macOS,
or Docker Engine on Linux. Clone this repository, install the runtime at its
root, then install the example:

```sh
git clone https://github.com/intelligent-iterations/ii-agent-runtime.git
cd ii-agent-runtime
npm ci                  # installs and builds the runtime
cd example/quickstart
npm ci
```

On macOS, keep the checkout under your home directory. Docker Desktop and
Colima share only that folder with their Linux VM by default.

## See it work

```sh
npm run --silent quickstart
```

Output of a run on macOS with Docker 29.2.1.

```text
Starting an isolated worker: 1 CPU, 512 MiB, 2 minute limit
Agent: a script standing in for your agent. No model, no key.
Grant: read welcome.txt

  ✓ read welcome.txt         allowed   "Hello from the host."
  ✗ read private-notes.txt   refused   not in the grant
  ✗ open http://1.1.1.1      blocked   the worker has no route to the internet

Cleaned up the worker and everything it used.
See this run: npx ii-agent-runtime console
```

What happened:

1. The runtime started a Docker worker with the limits in
   [`src/runtime.ts`](src/runtime.ts) and loaded the agent into it.
2. It isolated the worker and opened a gateway on the host. The agent received
   the gateway address and a token for this run, and nothing else.
3. The agent asked the gateway to read two files from `host-files/`. That
   directory is on the host and is never mounted into the worker. The grant
   covers `welcome.txt`, so that read worked. It does not cover
   `private-notes.txt`, so the gateway refused it.
4. The agent tried to reach the internet directly and could not.
5. The runtime removed everything it created.

Each run is recorded in this project's run history, which the
[console](../../RUNTIME_GUIDE.md#use-the-console) reads. Set `history: false` in
`src/runtime.ts` to keep none, or `II_RUNTIME_HISTORY_DIR` to record it
elsewhere.

The first run takes about two minutes. On macOS it builds a Linux host image
(about 1.8 GB) that carries Docker, OpenTofu and `iptables`, and it pulls the
worker image. Later runs take about 15 seconds.

## Make it yours

Start in [`src/runtime.ts`](src/runtime.ts). It holds the worker image, the CPU,
memory and time limits, the agent command, and the grant.

- **Change the grant.** Edit `grantedPaths`. Grants are exact values with no
  wildcards. Add `private-notes.txt` and the gateway allows the second read.
  The stand-in agent expects a refusal there, so update `worker/agent.mjs` to
  match. Before the worker starts, the preflight inspector in
  [`src/read-host-file-tool.ts`](src/read-host-file-tool.ts) checks the grant.
  It refuses the run if a granted path is missing, leaves `host-files/`, or
  looks like a secret, such as `.env`.
- **Swap the tool.** [`src/read-host-file-tool.ts`](src/read-host-file-tool.ts)
  defines the tool with `defineTool`: a name, an input schema, the fields that
  identify the resource, and the function that runs on the host. Replace it
  with a call to your own API, then grant it in
  [`src/tool-gateway.ts`](src/tool-gateway.ts).
- **Swap the agent.** [`worker/agent.mjs`](worker/agent.mjs) is the stand-in.
  Replace the `agent` command in `src/runtime.ts` with your harness. A real
  harness also needs its dependencies installed in the worker and a model
  behind the gateway. This example disables model access. The
  [Cloud Logging example](../cloud-logging-agent/README.md) shows both with
  Codex.
- **Move it to a cloud.** This example runs the worker on the local Docker
  daemon. To run on a VM the runtime provisions, see
  [hosting configuration](../../modules/remote-host/README.md).

## Verify

```sh
npm run check           # types and tests
npm run build
npm run test:package    # the example copied outside the repository, with a packed runtime
```

The tests run the same code with the Docker worker replaced by a local
process. The gateway, the grant and the agent script are the real ones.

## Limits

- The agent is scripted. No model is called, and no real harness runs here.
- The blocked request shows that one direct connection fails from the isolated
  worker. It is not a network audit.
- Verified on macOS through the Linux host container. On Linux the command
  runs directly on the host, which needs Docker, OpenTofu 1.8 or a later 1.x,
  `sudo` and `iptables`. That path has not been run for this example.
- No cloud host has been run for this example.
