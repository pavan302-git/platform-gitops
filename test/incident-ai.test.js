// The two programs that ask incident-ai in the cluster, against a real server: ask.mjs before a switch, and load.mjs during the job "blue-green".
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { askForSummary } from '../cluster/incident-ai/files/ask.mjs';
import { startLoad } from '../cluster/incident-ai/files/load.mjs';

// answer gets the response and the number of the request.
async function serve(t, answer) {
  const seen = [];
  const server = createServer(async (incoming, outgoing) => {
    let body = '';
    for await (const part of incoming) body += part;
    seen.push([`${incoming.method} ${incoming.url}`, incoming.headers['content-type'], body]);
    answer(outgoing, seen.length);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${server.address().port}` };
}
const SUMMARY = { incidentId: 1, summary: 'Something private happened.', model: 'amazon.nova-lite-v1:0' };

test('one real summary is good, and nothing else is', { timeout: 20_000 }, async (t) => {
  for (const [name, status, body, expected] of [
    ['a summary', 200, SUMMARY, { isGood: true, status: 200 }],
    ['the pretend AI', 200, { ...SUMMARY, model: 'pretend' }, { isGood: false, status: 200 }],
    ['an empty summary', 200, { ...SUMMARY, summary: ' ' }, { isGood: false, status: 200 }],
    ['another incident', 200, { ...SUMMARY, incidentId: 2 }, { isGood: false, status: 200 }],
    ['a wrong model', 503, { error: 'ai_unavailable' }, { isGood: false, status: 503, error: 'ai_unavailable' }],
    ['a text instead of an error', 500, { error: 'Something private' }, { isGood: false, status: 500 }],
    ['no JSON', 502, 'x', { isGood: false, status: 502 }],
    ['null', 200, 'null', { isGood: false, status: 200 }],
  ]) {
    const { seen, url } = await serve(t, (outgoing) => outgoing.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body)));
    assert.deepEqual(await askForSummary(url), expected, name);
    assert.deepEqual(seen, [['POST /summaries', 'application/json', '{"incidentId":1}']], 'never a second request');
  }
  const { seen, url } = await serve(t, () => {});
  assert.deepEqual(await askForSummary(url, { timeout: 100 }), { isGood: false, error: 'no_answer' });
  assert.equal(seen.length, 1);
});

test('the check ends with 0 only after a summary, and never writes its text', { timeout: 60_000 }, async (t) => {
  for (const [status, body, code, line] of [[200, SUMMARY, 0, { isGood: true, status: 200 }], [503, { error: 'ai_unavailable' }, 1, { isGood: false, status: 503, error: 'ai_unavailable' }]]) {
    const { url } = await serve(t, (outgoing) => outgoing.writeHead(status).end(JSON.stringify(body)));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../cluster/incident-ai/files/ask.mjs', import.meta.url))], { env: { ...process.env, TARGET: url } });
    let written = '';
    child.stdout.on('data', (part) => { written += part; });
    child.stderr.on('data', (part) => { written += part; });
    assert.equal(await new Promise((resolve) => { child.on('close', resolve); }), code);
    assert.deepEqual(JSON.parse(written), line);
  }
});

test('only the 404 of the service itself is a right answer', { timeout: 20_000 }, async (t) => {
  const answers = [
    (outgoing) => outgoing.writeHead(404).end('{"error":"not_found"}'), (outgoing) => outgoing.writeHead(404).end(),
    (outgoing) => outgoing.writeHead(503).end('{"error":"ai_unavailable"}'), (outgoing) => outgoing.socket.destroy(), () => {},
  ];
  const { seen, url } = await serve(t, (outgoing, number) => answers[number % answers.length](outgoing));
  const lines = [];
  const stop = startLoad(url, { every: 5, report: 10, timeout: 60, log: (line) => lines.push(JSON.parse(line)) });
  t.after(stop);
  while (!(lines.at(-1)?.answers.none >= 10)) await pause(5);
  stop();
  const { answers: counted } = lines.at(-1);
  assert.deepEqual(Object.keys(counted).sort(), ['503', 'lost', 'none', 'right']);
  assert.ok(Object.values(counted).every((each) => each >= 3), JSON.stringify(counted));
  // An incident that does not exist never costs an AI call.
  assert.ok(seen.every((each) => each.join() === 'POST /summaries,application/json,{"incidentId":2147483647}'));
});

test('it asks once per second, and says every 5 seconds what came back', (t) => {
  const due = [];
  t.mock.method(globalThis, 'setInterval', (work, every) => { due.push(every); });
  startLoad('http://127.0.0.1:1')();
  assert.deepEqual(due, [1000, 5000]);
});
