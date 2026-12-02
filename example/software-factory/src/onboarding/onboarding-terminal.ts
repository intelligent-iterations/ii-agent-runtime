import { createInterface } from 'node:readline/promises';
import { checkModelKey, ModelKeyError } from './model-key-validation.js';
import { colorSupported, decorate, palette } from './terminal-style.js';

export const style = palette(colorSupported(process.stdout));
/** Prints plain text; marks, links and details are colored only on a terminal. */
export const say = (text: string) => console.log(decorate(text, style));

/** One readline per question: nothing echoes a stray prompt while work runs, and Ctrl+C cancels cleanly. */
export async function ask(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const cancel = new AbortController();
  lines.once('SIGINT', () => cancel.abort());
  try { return await lines.question(decorate(question, style), { signal: cancel.signal }); }
  catch (error) { if (cancel.signal.aborted) throw Error('Cancelled. Rerun example/software-factory/onboard.sh to continue where you left off.'); throw error; }
  finally { lines.close(); }
}
export async function confirm(question: string, fallback = false): Promise<boolean> {
  const answer = (await ask(`${question.startsWith('? ') ? '' : '? '}${question} ${fallback ? '(Y/n)' : '(y/N)'} `)).trim();
  return answer ? /^y(es)?$/i.test(answer) : fallback;
}
/** Reads one line without echoing it, for API keys. */
async function askHidden(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) throw Error('A hidden prompt needs a terminal');
  process.stdout.write(decorate(question, style));
  input.setRawMode(true); input.resume(); input.setEncoding('utf8');
  let value = '';
  try {
    return await new Promise<string>((resolve, reject) => {
      const onData = (chunk: string) => {
        for (const character of chunk) {
          if (character === '\r' || character === '\n') { input.off('data', onData); resolve(value); return; }
          if (character === '\u0003') { input.off('data', onData); reject(Error('Cancelled. Rerun example/software-factory/onboard.sh to continue where you left off.')); return; }
          if (character === '\u007f' || character === '\b') value = value.slice(0, -1);
          else if (character >= ' ') value += character;
        }
      };
      input.on('data', onData);
    });
  } finally { input.setRawMode(false); input.pause(); process.stdout.write('\n'); }
}
export async function askKey(): Promise<string> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const key = await promptForKey();
    if (key) return key;
  }
  throw Error('No usable OpenAI API key was entered.');
}

async function promptForKey(): Promise<string | undefined> {
  const enteredKey = await askHidden('? OpenAI API key (input hidden; paste it once, then press Enter): ');
  try {
    const key = checkModelKey(enteredKey);
    if (key.warning) say(`! ${key.warning}`);
    if (await confirm(`Save the key ${key.preview}?`, true)) return key.value;
  } catch (error) {
    if (!(error instanceof ModelKeyError)) throw error;
    say(`✗ ${error.message}`);
  }
}
