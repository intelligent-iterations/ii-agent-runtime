// Stand-in agent: a scripted Node file, not a model. It makes two tool calls through the gateway,
// then tries the network directly. Replace it with a real harness command in src/runtime.ts.
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { endpoint, token, networkProbe } = JSON.parse(raw);
let failed = false;

async function readFile(path, expectedStatus) {
  const response = await fetch(`${endpoint}/tools/readHostFile`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  const verdict = response.ok ? 'allowed' : 'refused';
  const firstLine = response.ok ? ` "${JSON.parse(await response.text()).content.split('\n')[0]}"` : '';
  console.log(`read ${path}: ${verdict} (HTTP ${response.status})${firstLine}`);
  if (response.status !== expectedStatus) failed = true;
}

await readFile('welcome.txt', 200);
await readFile('private-notes.txt', 403);
try {
  const response = await fetch(networkProbe, { signal: AbortSignal.timeout(5_000) });
  console.log(`open ${networkProbe} directly: reached it (HTTP ${response.status}). The worker is not isolated.`);
  failed = true;
} catch (error) {
  console.log(`open ${networkProbe} directly: blocked (${error.cause?.code ?? error.name})`);
}
process.exitCode = failed ? 1 : 0;
