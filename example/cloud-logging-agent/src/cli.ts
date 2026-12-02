import { main } from './app.js';
import { processTerminal } from './terminal-output.js';

// Setup mistakes print one plain line, never a stack trace.
main(process.argv.slice(2)).then(code => { process.exitCode = code; },
  error => { processTerminal.writeError(error instanceof Error ? error.message : 'Cloud Logging run failed'); process.exitCode = 1; });
