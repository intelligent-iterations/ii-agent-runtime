import { fileURLToPath } from 'node:url';

/** The runtime this starter deploys. Edit this file to change the worker, its limits or the tool grant. */
export const runtime = {
  name: 'quickstart',

  // Each run is recorded on this machine for `npx ii-agent-runtime console`. Set this to false to keep no history.
  history: true,

  worker: {
    image: 'node:22-bookworm@sha256:18a6d90fd60542269850c80ca03b29b1d9b14d6b221ac7ee8e35b0d33ef904bd',
    cpu: 1,
    memoryMiB: 512,
    timeoutSeconds: 120,
  },

  // The stand-in agent: a scripted Node file, not a model. Replace the command to run a real harness.
  agent: {
    sourceFile: fileURLToPath(new URL('./agent.mjs', import.meta.url)),
    command: 'node',
    args: ['/workspace/repository/agent.mjs'],
    networkProbe: 'http://1.1.1.1',
  },

  // The tool: read one file from a host directory that is never mounted into the worker.
  tool: {
    directory: fileURLToPath(new URL('./host-files', import.meta.url)),
    grantedPaths: ['welcome.txt'],
  },
};
