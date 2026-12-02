import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent } from './agent-grants.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const grantsSource = readFileSync(join(root, 'fixtures/functions/agents/broad.ts'), 'utf8');

test('grants modules must export subject, tools and grants', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'boundary-agent-'));
  try {
    writeFileSync(join(directory, 'bad.mjs'), 'export default { subject: "agent:x" };\n');
    await assert.rejects(loadAgent(join(directory, 'bad.mjs')), /must export \{ subject, tools, grants \}/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('grants files outside this folder, globs and directories fail in plain words', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'boundary-outside-'));
  // Inside the checker folder, so the runtime import resolves.
  const inside = mkdtempSync(join(root, 'src', 'grants', '.grants-'));
  try {
    writeFileSync(join(outside, 'coder.ts'), grantsSource);
    await assert.rejects(loadAgent(join(outside, 'coder.ts')), /^Error: Grants files must be inside this checker folder \(for example agents\/coder\.ts\) so they use the checker's runtime\. Move .*coder\.ts there\.$/);
    writeFileSync(join(inside, 'glob.ts'), grantsSource.replace("'docs/guide.md'", "'scripts/**'"));
    await assert.rejects(loadAgent(join(inside, 'glob.ts')),
      /glob\.ts: createGrant rejected 'scripts\/\*\*' \(TOOL_INVALID_CONSTRAINT\)\. Grant paths are exact file paths, up to 256 per grant: no globs \(\*\) and no directories\./);
    writeFileSync(join(inside, 'folder.ts'), grantsSource.replace("'docs/guide.md'", "'scripts/'"));
    await assert.rejects(loadAgent(join(inside, 'folder.ts')), /folder\.ts: grant path 'scripts\/' is a directory\./);
    await assert.rejects(loadAgent(join(inside, 'missing.ts')), /^Error: Grants file .*missing\.ts not found\.$/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(inside, { recursive: true, force: true });
  }
});
