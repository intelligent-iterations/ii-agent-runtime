import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface QuickstartRuntime {
  name: string;
  /** `false` keeps no history of the runs. */
  history: boolean;
  worker: { image: string; cpu: number; memoryMiB: number; timeoutSeconds: number };
  agent: { sourceDirectory: string; command: string; args: string[]; networkProbe: string };
  tool: { directory: string; grantedPaths: string[] };
}

/** The example package folder: one level up from src/, two from dist/src/. */
export const packageRoot = [new URL('../', import.meta.url), new URL('../../', import.meta.url)]
  .map(url => fileURLToPath(url)).find(directory => existsSync(`${directory}package.json`))!;

/** The runtime this quickstart deploys. Edit this file to change the worker, its limits or the tool grant. */
export const quickstartRuntime: QuickstartRuntime = {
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
    sourceDirectory: `${packageRoot}worker`,
    command: 'node',
    args: ['/workspace/repository/agent.mjs'],
    networkProbe: 'http://1.1.1.1',
  },

  // The tool: read one file from a host directory that is never mounted into the worker.
  tool: {
    directory: `${packageRoot}host-files`,
    grantedPaths: ['welcome.txt'],
  },
};
