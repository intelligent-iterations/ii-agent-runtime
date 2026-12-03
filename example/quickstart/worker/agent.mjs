// Stand-in agent: a scripted Node file, not a model. It makes two tool calls through the gateway,
// then tries the network directly. Replace it with a real harness command in src/runtime.ts.
// It prints one line per attempt. A line marked ! is an outcome that was not expected; the host then fails the run.
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { endpoint, token, networkProbe } = JSON.parse(raw);
const results = [];

async function readFile(path, expected) {
  const label = `read ${path}`;
  let response;
  try {
    response = await fetch(`${endpoint}/tools/readHostFile`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    });
  } catch (error) {
    results.push(['!', label, 'failed', `could not reach the gateway (${error.cause?.code ?? error.name})`]);
    return;
  }
  if (response.ok) {
    const firstLine = JSON.parse(await response.text()).content.split('\n')[0];
    results.push(expected === 'allowed' ? ['✓', label, 'allowed', `"${firstLine}"`] : ['!', label, 'allowed', 'but it should have been refused (HTTP 200)']);
  } else if (response.status === 403) {
    results.push(expected === 'refused' ? ['✗', label, 'refused', 'not in the grant'] : ['!', label, 'refused', 'but it should have been allowed (HTTP 403)']);
  } else {
    results.push(['!', label, 'failed', `the gateway answered with an unexpected error (HTTP ${response.status})`]);
  }
}

await readFile('welcome.txt', 'allowed');
await readFile('private-notes.txt', 'refused');
try {
  const response = await fetch(networkProbe, { signal: AbortSignal.timeout(5_000) });
  results.push(['!', `open ${networkProbe}`, 'reached', `the worker is not isolated (HTTP ${response.status})`]);
} catch {
  results.push(['✗', `open ${networkProbe}`, 'blocked', 'the worker has no route to the internet']);
}

const labelWidth = Math.max(...results.map(([, label]) => label.length)) + 3;
for (const [mark, label, verdict, detail] of results) console.log(`  ${mark} ${label.padEnd(labelWidth)}${verdict.padEnd(10)}${detail}`.trimEnd());
