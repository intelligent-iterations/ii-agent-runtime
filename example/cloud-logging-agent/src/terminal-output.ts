export interface TerminalOutput {
  writeLine: (line: string) => void;
  writeError: (line: string) => void;
}

export const processTerminal: TerminalOutput = {
  writeLine: line => { process.stdout.write(`${line}\n`); },
  writeError: line => { process.stderr.write(`${line}\n`); },
};
