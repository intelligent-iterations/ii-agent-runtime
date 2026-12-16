import ts from 'typescript';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Positive dependency allowlist: new dependencies require an explicit boundary review. */
export function importViolations(source: string, filename: string, root: string): string[] {
  const violations: string[] = [];
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const check = (node: ts.Node | undefined) => {
    if (!node || !ts.isStringLiteralLike(node)) {
      violations.push('Computed module loading is unsupported');
      return;
    }
    const violation = dependencyViolation(node.text, filename, root);
    if (violation) violations.push(violation);
  };
  const visit = (node: ts.Node): void => {
    inspectImport(node, check, violations);
    if (ts.isCallExpression(node)) inspectLoader(node, file, { check, violations });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return violations;
}

function dependencyViolation(specifier: string, filename: string, root: string): string | undefined {
  if (specifier.startsWith('node:') || ['ajv', 'yaml'].includes(specifier)) return;
  if (specifier.startsWith('.')) {
    const target = resolve(filename, '..', specifier);
    const rel = relative(root, target);
    if (/\.test\.[cm]?[jt]s$/.test(target)) return `Production source must not import a test: ${specifier}`;
    if (insideRoot(rel)) return;
  }
  return `Disallowed dependency: ${specifier}`;
}

function insideRoot(path: string): boolean {
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep);
}

type CheckImport = (specifier: ts.Node | undefined) => void;

function inspectImport(node: ts.Node, check: CheckImport, violations: string[]): void {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    if (node.moduleSpecifier) check(node.moduleSpecifier);
  }
  if (ts.isImportEqualsDeclaration(node)) violations.push('Import assignment is unsupported');
  if (ts.isImportTypeNode(node)) {
    if (ts.isLiteralTypeNode(node.argument)) check(node.argument.literal);
    else violations.push('Computed import type is unsupported');
  }
}

function inspectLoader(node: ts.CallExpression, file: ts.SourceFile,
  { check, violations }: { check: CheckImport; violations: string[] }): void {
  const expression = node.expression;
  if (expression.kind === ts.SyntaxKind.ImportKeyword) {
    check(node.arguments[0]);
    return;
  }
  if (!ts.isIdentifier(expression) || !['require', 'createRequire', 'eval'].includes(expression.text)) return;
  if (expression.getText(file) === 'require') check(node.arguments[0]);
  else violations.push('Indirect code loading is unsupported');
}

export function checkBoundaries(root: string): string[] {
  const errors: string[] = [];
  const sourceRoot = resolve(root, 'src');
  const paths = readSourcePaths(sourceRoot, errors);
  for (const path of paths) {
    const source = readFileSync(path, 'utf8');
    errors.push(...importViolations(source, path, sourceRoot).map(error => `${path}: ${error}`));
  }
  for (const path of paths.filter(path => isNeutral(sourceRelative(sourceRoot, path)))) {
    checkNeutralImports(path, sourceRoot, errors);
  }
  checkManifest(root, errors);
  return errors;
}

function readSourcePaths(root: string, errors: string[]): string[] {
  const paths: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) errors.push(`Source symlink is unsupported: ${path}`);
      else if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) paths.push(path);
    }
  };
  walk(root);
  return paths;
}

function sourceRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

// Core policy and contracts stay provider-neutral even where they share a capability folder with adapters.
function isNeutral(path: string): boolean {
  return /^(?:admission|configuration|telemetry)\//.test(path) ||
    /^(?:execution\/(?:execution-target|execution-artifacts|worker-resources)|permissions\/(?:authority-graph|credential-bindings|invocation-catalog|preflight-inspection|tool-preflight|tool-session)|model-access\/(?:model-budget|model-session))\.ts$/.test(path);
}

function staticSpecifier(node: ts.Node): string | undefined {
  if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) return;
  if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) return node.moduleSpecifier.text;
}

function checkNeutralImports(path: string, root: string, errors: string[]): void {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  file.forEachChild(function visit(node: ts.Node) {
    const specifier = staticSpecifier(node);
    if (specifier?.startsWith('.')) {
      const target = sourceRelative(root, resolve(path, '..', specifier)).replace(/\.js$/, '.ts');
      if (!isNeutral(target)) errors.push(`${path}: the neutral core must not import the adapter ${specifier}`);
    }
    ts.forEachChild(node, visit);
  });
}

function checkManifest(root: string, errors: string[]): void {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[section] ?? {})) {
      if (!['ajv', 'yaml'].includes(name)) errors.push(`Unreviewed runtime dependency: ${name}`);
    }
  }
  if (manifest.dependencies?.yaml !== '2.9.1') errors.push('Runtime YAML parser must retain its reviewed exact pin');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkBoundaries(resolve(import.meta.dirname, '..'));
  if (errors.length) { process.stderr.write(errors.join('\n') + '\n'); process.exitCode = 1; }
  else process.stdout.write('Runtime dependency boundary passed\n');
}
