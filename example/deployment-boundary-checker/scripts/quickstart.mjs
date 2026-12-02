import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const [runner, ...demoArgs] = scripts.demo.split(' ');
if (runner !== 'tsx') throw Error('The recorded demo expects the TypeScript CLI.');
const environment = { ...process.env, GITHUB_TOKEN: 'recorded-responses-need-no-token' };
delete environment.GITHUB_RECORD;
delete environment.GITHUB_REQUEST_LOG;
console.log('Using recorded GitHub responses.');
const demoProcess = spawnSync(process.execPath, ['--import', 'tsx', '--import', './test/recorded-github.mjs', ...demoArgs], {
  cwd: root, env: environment, stdio: 'inherit', timeout: 120000,
});
if (demoProcess.error) throw demoProcess.error;
process.exitCode = demoProcess.status ?? 1;
