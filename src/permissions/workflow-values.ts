/**
 * Bounded evaluation of GitHub Actions `${{ }}` expressions for one branch.
 *
 * Supports string, boolean, null and number literals, `github.ref`, `github.ref_name`,
 * finite `workflow_dispatch` inputs, workflow/job/step `env`, and the `==`, `!=`, `&&`, `||`
 * and `!` operators with parentheses. It returns every value a run on the branch can
 * produce. Anything else (secrets, vars, functions, run-time `GITHUB_ENV` values) stays
 * unresolved, with the reference that blocked it.
 */
export interface WorkflowValueContext {
  branch: string;
  /** Environment maps from innermost (step) to outermost (workflow). */
  env: readonly unknown[];
  /** Workflow `on:` value, for `inputs.*`. */
  on: unknown;
}
export type WorkflowValue = { values: string[] } | { unresolved: string };

type Value = string | boolean | number | null;
const MAX_VALUES = 8;
const MAX_DEPTH = 4;
class Unresolved extends Error {}
const record = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
const truthy = (value: Value) => value !== false && value !== null && value !== '' && value !== 0 && !Number.isNaN(value);
const text = (value: Value) => value === null ? '' : String(value);
function equal(left: Value, right: Value): boolean {
  // GitHub compares strings case-insensitively and coerces mixed types to numbers.
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right || left === null || right === null) {
    if (left === null || right === null) return left === right || Number(left) === Number(right);
    return left === right;
  }
  return Number(left) === Number(right);
}
function unique(values: Value[]): Value[] {
  const uniqueValues = [...new Map(values.map(value => [`${typeof value}:${String(value)}`, value])).values()];
  if (uniqueValues.length > MAX_VALUES) throw new Unresolved('too many possible values');
  return uniqueValues;
}

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  for (let index = 0; index < source.length;) {
    const rest = source.slice(index);
    const space = /^\s+/.exec(rest);
    if (space) { index += space[0].length; continue; }
    const token = /^(?:'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|-?[0-9]+(?:\.[0-9]+)?|[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)/.exec(rest);
    if (!token) throw new Unresolved(`unsupported expression syntax near "${rest.slice(0, 20)}"`);
    tokens.push(token[0]);
    index += token[0].length;
  }
  return tokens;
}

function inputValues(eventDeclaration: unknown, name: string): Value[] {
  const events = workflowEvents(eventDeclaration);
  if (Object.hasOwn(events, 'workflow_call')) throw new Unresolved(`inputs.${name} (reusable workflow input)`);
  if (!Object.hasOwn(events, 'workflow_dispatch')) return [null];
  const dispatch = events.workflow_dispatch;
  const input = record(dispatch) && record(dispatch.inputs) ? dispatch.inputs[name] : undefined;
  if (input === undefined) return [null];
  if (record(input)) {
    if (input.type === 'boolean') return [null, true, false];
    if (isChoiceInput(input)) return [null, ...input.options];
  }
  throw new Unresolved(`inputs.${name} (free-form dispatch input)`);
}

/** A workflow's `on:` value as a map from event name to its settings, whichever of the three spellings it uses. */
export function workflowEvents(eventDeclaration: unknown): Record<string, unknown> {
  if (typeof eventDeclaration === 'string') return { [eventDeclaration]: null };
  if (Array.isArray(eventDeclaration)) return Object.fromEntries(eventDeclaration.map(event => [event, null]));
  return record(eventDeclaration) ? eventDeclaration : {};
}

function isChoiceInput(input: Record<string, unknown>): input is { type: 'choice'; options: string[] } {
  return input.type === 'choice' && Array.isArray(input.options) && input.options.every(item => typeof item === 'string');
}

function reference(name: string, context: WorkflowValueContext, depth: number): Value[] {
  const direct = literalReference(name, context.branch);
  if (direct) return direct;
  const [scope, key, extra] = name.split('.', 3);
  if (!key || extra !== undefined) throw new Unresolved(name);
  if (scope === 'inputs') return inputValues(context.on, key);
  if (scope === 'env') return environmentValues(key, context, depth);
  throw new Unresolved(name);
}

function literalReference(name: string, branch: string): Value[] | undefined {
  switch (name) {
    case 'github.ref': return [`refs/heads/${branch}`];
    case 'github.ref_name': return [branch];
    case 'true': return [true];
    case 'false': return [false];
    case 'null': return [null];
  }
}

function environmentValues(key: string, context: WorkflowValueContext, depth: number): Value[] {
  for (const workflowEnvironment of context.env) {
    if (!record(workflowEnvironment) || !Object.hasOwn(workflowEnvironment, key)) continue;
    const value = workflowEnvironment[key];
    if (typeof value === 'number' || typeof value === 'boolean') return [value];
    const resolved = resolveWorkflowValue(value, context, depth + 1);
    if ('unresolved' in resolved) throw new Unresolved(`env.${key} from ${resolved.unresolved}`);
    return resolved.values;
  }
  throw new Unresolved(`env.${key} (set at run time or undefined)`);
}

/** Recursive-descent evaluation over candidate value sets. */
class WorkflowExpression {
  private position = 0;

  constructor(private readonly tokens: string[], private readonly resolve: (token: string) => Value[]) {}

  read(): Value[] {
    const values = this.or();
    if (this.position !== this.tokens.length) throw new Unresolved('unsupported expression syntax');
    return values;
  }

  private peek(): string | undefined {
    return this.tokens[this.position];
  }

  private take(expected?: string): string {
    const token = this.tokens[this.position++];
    if (token === undefined || expected !== undefined && token !== expected) throw new Unresolved('incomplete expression');
    return token;
  }

  private primary(): Value[] {
    const token = this.take();
    if (token === '(') {
      const value = this.or();
      this.take(')');
      return value;
    }
    if (token.startsWith("'")) return [token.slice(1, -1).replace(/''/g, "'")];
    if (/^-?[0-9]/.test(token)) return [Number(token)];
    if (/^[A-Za-z_]/.test(token)) {
      if (this.peek() === '(') throw new Unresolved(`${token}() function`);
      return this.resolve(token);
    }
    throw new Unresolved('incomplete expression');
  }

  private unary(): Value[] {
    if (this.peek() !== '!') return this.primary();
    this.take('!');
    return unique(this.unary().map(value => !truthy(value)));
  }

  private comparison(): Value[] {
    const left = this.unary();
    const operator = this.peek();
    if (operator !== '==' && operator !== '!=') return left;
    this.take();
    const right = this.unary();
    return unique(left.flatMap(leftValue => right.map(rightValue => operator === '==' ? equal(leftValue, rightValue) : !equal(leftValue, rightValue))));
  }

  private and(): Value[] {
    return this.chain(() => this.comparison(), '&&');
  }

  private or(): Value[] {
    return this.chain(() => this.and(), '||');
  }

  // Short-circuit per candidate. Evaluate the right side only when a candidate needs it.
  private chain(next: () => Value[], operator: '&&' | '||'): Value[] {
    let values = next();
    while (this.peek() === operator) {
      this.take();
      const shortCircuits = (value: Value) => operator === '||' ? truthy(value) : !truthy(value);
      if (values.every(shortCircuits)) {
        this.skip(operator === '||' ? ['||'] : ['&&', '||']);
        continue;
      }
      const right = next();
      values = unique(values.flatMap(value => shortCircuits(value) ? [value] : right));
    }
    return values;
  }

  // Skip up to the next operator of equal or lower precedence.
  private skip(stops: readonly string[]): void {
    let level = 0;
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position]!;
      if (level === 0 && (stops.includes(token) || token === ')')) return;
      if (token === '(') level++;
      if (token === ')') level--;
      this.position++;
    }
  }
}

/** Every value a workflow setting can take on the context branch, or the reason it cannot be resolved. */
export function resolveWorkflowValue(workflowValue: unknown, context: WorkflowValueContext, depth = 0): WorkflowValue {
  if (typeof workflowValue !== 'string') return { unresolved: 'a non-string value' };
  if (depth > MAX_DEPTH) return { unresolved: 'deeply nested environment references' };
  const parts = workflowValue.split(/(\$\{\{[\s\S]*?\}\})/);
  let results = [''];
  try {
    for (const part of parts) {
      const match = /^\$\{\{([\s\S]*)\}\}$/.exec(part);
      const options = match ? new WorkflowExpression(tokenize(match[1]!), name => reference(name, context, depth)).read().map(text) : [part];
      results = [...new Set(results.flatMap(prefix => options.map(option => prefix + option)))];
      if (results.length > MAX_VALUES) throw new Unresolved('too many possible values');
    }
  } catch (error) {
    if (error instanceof Unresolved) return { unresolved: error.message };
    throw error;
  }
  return { values: results.map(item => item.trim()) };
}
