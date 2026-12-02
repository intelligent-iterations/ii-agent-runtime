# Contributing

## The Coding Law

A reader should be able to tell what a folder owns, what a file does, and what
a value means from where they encounter it.

### Folder structure

- Name each folder for the capability it owns. Keep that capability's implementation
  and focused tests together.
- Keep reusable infrastructure and execution adapters in `src/`. Keep each example
  focused on the capability it demonstrates. Dependencies flow from the examples
  to the SDK's public exports. Software Factory owns the GitHub issue-to-PR
  workflow in `example/software-factory/`.

### File structure and naming

- Give each file one coherent responsibility. Keep code that changes together in
  the same file, and put types with the code that owns their meaning.
- Use descriptive, lowercase, hyphenated JavaScript and TypeScript filenames,
  such as `workflow-evidence.ts`. A filename should make sense in an editor tab.
  Follow tooling conventions for `package.json`, `tsconfig.json`, and `Dockerfile`.
  [Angular naming guide](https://angular.dev/style-guide#naming)
- Give each example a dedicated `src/runtime.ts` for its runtime definition and
  put its tool definitions in dedicated `*-tool.ts` files.
- Match a focused test's basename to its source, as in `workflow-evidence.test.ts`.
  Name tests that span several modules for the behavior they cover.
- Default to imports, types, constants, public entry points, then private helpers.

### Methods and file ownership

- Give each function one job. Let the caller read as a sequence of meaningful steps.
- Keep private helpers beside their caller when they serve the same responsibility.
  Move a helper when it owns a distinct responsibility, changes independently, or
  has independent callers.
- Keep parsing, policy decisions, provider calls, execution, and cleanup with the
  code that owns each operation.
- Review functions above 40 lines, 3 parameters, 10 local bindings, cyclomatic
  complexity of 10, cognitive complexity of 15, or nesting depth of 3. Let cohesion
  decide the split.

### Parameters and variables

- Name values for what they represent at the point of use. Use `parentDirectory`
  for a filesystem path, `authorizationResult` for an authorization decision,
  and `settings: CloudLoggingSettings` for Cloud Logging settings.
- Make distinctions visible when they matter. Use `rawConfiguration`,
  `validatedResources`, and `timeoutMs` to convey validation state or units.
- Declare variables close to their first use, prefer immutable bindings, and give
  each variable one purpose.
- Use a named options object when related arguments would be easy to confuse at
  the call site.

## Runtime checks

```sh
npm ci
npm run check
npm run quickstart:sdk
```

## Examples

```sh
npm run check:examples
npm run test:examples:package
```

The first command installs the examples, checks types and tests, and runs each
`quickstart`. The second checks installed copies with a shared runtime tarball.
The Cloud Logging quickstart and its package check require a local Docker daemon
for the Logging emulator. The quickstarts need no cloud credentials or model keys.

To work on one example, run `npm ci` at the repository root and in its directory,
then run `npm run check`, `npm run quickstart`, and `npm run test:package` there.

## Release checks

Run `scripts/check-sast.sh` with Semgrep CE 1.136.0 for the security audit.
Run `python3 -I scripts/test-sast.py` to verify the scanner regression rules.
The audit includes first-party tests and fails on findings or scan errors.
Run `python3 -I scripts/check-dependencies.py` with OSV-Scanner 2.7.0 to
check npm and Go dependencies, including nested test modules, for known vulnerabilities.
Run `python3 -I scripts/test-dependencies.py` to verify vulnerable dependencies fail.
The dependency check queries OSV and fails on findings, scan errors or missing manifests.

Describe the behavior changed, verification performed, and remaining limits.
Keep credentials and private installation state out of changes and reports.
