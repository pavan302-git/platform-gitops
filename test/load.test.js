// The program that sends requests in the cluster, against a real server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { EVERY, startLoad } from '../cluster/notes-api/files/load.mjs';

async function run(answer, options, enough) {
  const seen = [];
  const server = createServer((incoming, outgoing) => { seen.push(`${incoming.method} ${incoming.url}`); answer(outgoing, seen.length); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const lines = [];
  const stop = startLoad(`http://127.0.0.1:${server.address().port}`, { every: 5, report: 10, log: (line) => lines.push(JSON.parse(line)), ...options });
  try {
    while (!enough(lines.at(-1)?.answers ?? {}, seen)) await pause(5);
  } finally {
    stop();
    server.closeAllConnections();
    server.close();
  }
  return { seen, lines };
}

test('it writes, reads the list and reads one note, and counts every kind of answer', { timeout: 20_000 }, async () => {
  const { seen, lines } = await run((outgoing, number) => { outgoing.writeHead(number % 4 === 0 ? 503 : 200).end('x'); }, {}, (answers) => answers[503] >= 10);
  const round = seen.slice(0, 20);
  assert.deepEqual([...new Set(round)].sort(), ['GET /notes', 'GET /notes/1', 'POST /notes']);
  assert.deepEqual(['POST /notes', 'GET /notes', 'GET /notes/1'].map((each) => round.filter((one) => one === each).length), [1, 10, 9]);
  const { answers } = lines.at(-1);
  assert.deepEqual(Object.keys(answers), ['200', '503']);
  assert.ok(answers[200] >= 28);
});

test('no answer and a broken one count as failed, and it goes on', { timeout: 20_000 }, async () => {
  const { lines } = await run((outgoing, number) => {
    if (number % 3 === 0) outgoing.socket.destroy();
    else if (number % 3 === 1) outgoing.end('x');
  }, { timeout: 60 }, (answers) => answers.none >= 60 && answers[200] >= 20);
  assert.deepEqual(Object.keys(lines.at(-1).answers), ['200', 'none']);
});

test('it stays below the rate limit of the app, with some room', () => {
  const env = /RATE_LIMIT_MAX\n\s+value: "(\d+)"/.exec(readFileSync(new URL('../cluster/notes-api/templates/app.yaml', import.meta.url), 'utf8'));
  const inAMinute = Math.ceil(60_000 / EVERY);
  assert.equal(env[1], '300');
  assert.ok(inAMinute <= 285, `${inAMinute}`);
  // 10 percent of them for 2 minutes are clearly more than the 20 that the first question needs, and at 50 percent more than 100.
  assert.ok(inAMinute * 2 * 0.1 >= 2 * 20 && inAMinute * 2 * 0.6 >= 3 * 100);
});
