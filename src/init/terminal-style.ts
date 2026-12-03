// Styling for what `init` prints. Plain 16-colour codes with bold and dim, never a background, so it reads on light
// and dark themes. Colour is never the only carrier of meaning: every word stays. The starters carry their own copy of
// the same rules in templates/*/support/terminal-style.mjs, because they must not depend on this package's source.

const SGR = { bold: '1', dim: '2', cyan: '36' } as const;

type Environment = Readonly<Record<string, string | undefined>>;
export type Paint = Record<keyof typeof SGR, (text: string) => string>;

/** Styling is on in a terminal that supports it. NO_COLOR wins over FORCE_COLOR; FORCE_COLOR=0 or false turns it off; any other FORCE_COLOR turns it on. */
export function terminalColor(environment: Environment, stream: { isTTY?: boolean | undefined }): boolean {
  if (environment.NO_COLOR !== undefined && environment.NO_COLOR !== '') return false;
  if (environment.FORCE_COLOR === '0' || environment.FORCE_COLOR === 'false') return false;
  if (environment.FORCE_COLOR !== undefined) return true;
  return stream.isTTY === true && environment.TERM !== 'dumb';
}

/** Functions that wrap text in styling, or return it unchanged when `color` is false. Each span ends with a full reset. */
export function painter(color: boolean): Paint {
  const wrap = (code: string) => (text: string) => color ? `\u001b[${code}m${text}\u001b[0m` : text;
  return { bold: wrap(SGR.bold), dim: wrap(SGR.dim), cyan: wrap(SGR.cyan) };
}
