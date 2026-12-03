// Terminal styling and progress for the starter's output. Plain 16-colour codes with bold and dim, never a background,
// so it reads on light and dark themes, and colour is never the only carrier of meaning: every glyph and word stays.
// This file is identical in both starters (a test keeps the copies in step). It has no dependencies.

const SGR = { bold: '1', dim: '2', red: '31', green: '32', yellow: '33', cyan: '36', boldRed: '1;31' };
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const isSet = value => value !== undefined && value !== '' && value !== '0' && value !== 'false';
/** Set by the launcher inside a Linux host container, one per stream, because the container has no terminal. */
const FORWARDED = { 1: 'II_COLOR_STDOUT', 2: 'II_COLOR_STDERR' };

/**
 * What the output may use, decided once on the process that owns the terminal.
 * `color`: styling. NO_COLOR wins over FORCE_COLOR; FORCE_COLOR=0 or false turns it off; any other FORCE_COLOR turns it on.
 * `live`: a progress line rewritten in place. Only on a real terminal, never with NO_COLOR, TERM=dumb or CI.
 * A Linux host container has no terminal, so the launcher hands it its decisions (see containerEnvironment).
 */
export function terminalMode(environment, stream) {
  const noColor = environment.NO_COLOR !== undefined && environment.NO_COLOR !== '';
  const forceOff = environment.FORCE_COLOR === '0' || environment.FORCE_COLOR === 'false';
  const forced = environment.FORCE_COLOR !== undefined && !forceOff;
  const terminal = stream.isTTY === true && environment.TERM !== 'dumb';
  const forwarded = environment[FORWARDED[stream.fd === 2 ? 2 : 1]] === '1';
  const live = (stream.isTTY === true || environment.II_LIVE_PROGRESS === '1') && environment.TERM !== 'dumb' && !noColor && !isSet(environment.CI);
  return { color: !noColor && !forceOff && (forced || forwarded || terminal), live };
}

/** The `docker run` arguments that carry the outer process's decisions into the container, which has no terminal. */
export function containerEnvironment(environment, { stdout, stderr }) {
  const out = terminalMode(environment, stdout);
  return [
    ...(out.color ? ['--env', `${FORWARDED[1]}=1`] : []), ...(out.live ? ['--env', 'II_LIVE_PROGRESS=1'] : []),
    ...(terminalMode(environment, stderr).color ? ['--env', `${FORWARDED[2]}=1`] : []),
  ];
}

/** Functions that wrap text in styling, or return it unchanged when styling is off. Each span ends with a full reset. */
export function painter(color) {
  return Object.fromEntries(Object.entries(SGR).map(([name, code]) => [name, text => color ? `\u001b[${code}m${text}\u001b[0m` : text]));
}

const RESULT_ROW = /^( {2})([✓✗]) (.+?)( {3,})(\S+)( *)(.*)$/;
const LABELS = ['Agent:', 'Grant:', 'Budget:'];

/**
 * Styles text the starter already prints, line by line, without changing a word or a space:
 * with the codes removed it equals the input. `text` may hold several lines.
 */
export function styleText(text, paint) {
  return text.split('\n').map(line => styleLine(line, paint)).join('\n');
}

function styleLine(line, paint) {
  const row = RESULT_ROW.exec(line);
  if (row) return styleResultRow(row, paint);
  if (line.startsWith('  !')) return paint.boldRed(line);
  const label = LABELS.find(known => line.startsWith(known));
  if (label) return paint.dim(label) + line.slice(label.length);
  if (line.startsWith('Starting an isolated worker')) return paint.bold(line);
  if (line === 'Codex said:') return paint.dim(line);
  if (line.startsWith('Model use:') || line.startsWith('Cleaned up ')) return paint.dim(line);
  return line;
}

/** A tick in green, a boundary doing its job in yellow (a refusal is not an error), the detail dim. */
function styleResultRow([, indent, mark, label, gap, verdict, space, detail], paint) {
  const tone = mark === '✓' ? paint.green : paint.yellow;
  return `${indent}${tone(mark)} ${label}${gap}${tone(verdict)}${space}${detail ? paint.dim(detail) : ''}`;
}

/** Returns a no-op unless `mode.live`. Otherwise `during` shows one line, spinner and elapsed seconds, until the step ends. */
export function createProgress({ stream, mode, paint, intervalMs = 100 }) {
  const during = async (label, step) => {
    if (!mode.live) return step();
    const startedAt = Date.now();
    let frame = 0;
    const draw = () => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      stream.write(`\r\u001b[2K  ${paint.cyan(SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length])} ${label} ${paint.dim(`${seconds}s`)}`);
    };
    const erase = () => stream.write('\r\u001b[2K');
    const interrupt = () => { erase(); process.exit(130); };
    draw();
    const timer = setInterval(draw, intervalMs);
    process.once('SIGINT', interrupt);
    process.once('exit', erase);
    try {
      return await step();
    } finally {
      clearInterval(timer);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('exit', erase);
      erase();
    }
  };
  return { during };
}
