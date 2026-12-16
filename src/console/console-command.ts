import { startConsole } from './console-server.js';
import { defaultHistoryDirectories, type WorkspaceLocations } from './workspace-sources.js';

export interface ConsoleCommandOptions {
  history?: string[] | undefined;
  config?: string[] | undefined;
  port?: string | undefined;
}

/** Serves the console until the process is interrupted. */
export async function openConsole(options: ConsoleCommandOptions, print: (line: string) => void): Promise<void> {
  const port = consolePort(options.port);
  const locations: WorkspaceLocations = {
    historyDirectories: options.history?.length ? options.history : defaultHistoryDirectories(), configurationPaths: options.config ?? [] };
  const running = await startConsole({ locations, port });
  print('II Agent Runtime console');
  print(`Open ${running.url}`);
  for (const directory of locations.historyDirectories) print(`Run history: ${directory}`);
  for (const path of locations.configurationPaths) print(`Definitions: ${path}`);
  print('Press Ctrl+C to stop.');
  const stop = () => { void running.close().finally(() => process.exit(0)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function consolePort(value: string | undefined): number {
  if (value === undefined) return 0;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw Error('--port must be a whole number from 1 to 65535');
  return port;
}
