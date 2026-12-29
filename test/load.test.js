// The program that sends requests in the cluster, against a real server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { EVERY, startLoad } from '../cluster/notes-api/files/load.mjs';

async function run(answer, options, enough) {
  const seen = [];
  const bodies = [];
  const server = createServer((incoming, outgoing) => {
    seen.push(`${incoming.method} ${incoming.url}`);
    if (incoming.method === 'POST') {
      let body = '';
      incoming.on('data', (part) => { body += part; }).on('end', () => bodies.push([incoming.headers['content-type'], body]));
    }
    answer(outgoing, seen.length);
  });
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
  return { seen, bodies, lines };
}

test('it creates an incident, reads the list and reads one incident, and counts every kind of answer', { timeout: 20_000 }, async () => {
  const { seen, bodies, lines } = await run((outgoing, number) => { outgoing.writeHead(number % 4 === 0 ? 503 : 200).end('x'); }, {}, (answers) => answers[503] >= 10);
  const round = seen.slice(0, 20);
  assert.deepEqual([...new Set(round)].sort(), ['GET /incidents', 'GET /incidents/1', 'POST /incidents']);
  assert.deepEqual(['POST /incidents', 'GET /incidents', 'GET /incidents/1'].map((each) => round.filter((one) => one === each).length), [1, 10, 9]);
  // Exactly what docs/api.md in notes-api asks for. With anything else, every one of these would be a 400, and nobody would count it as failed.
  assert.equal(bodies[0][0], 'application/json');
  assert.deepEqual(JSON.parse(bodies[0][1]), { title: 'From the load program', severity: 'low' });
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

test('it starts as a program from a ConfigMap, where every file is a link', { timeout: 60_000 }, async (t) => {
  // Like Kubernetes: load.mjs -> ..data/load.mjs, and ..data -> a folder with a time as its name.
  const folder = mkdtempSync(join(tmpdir(), 'platform-gitops-load-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const real = join(folder, '..2026_01_31');
  mkdirSync(real);
  copyFileSync(fileURLToPath(new URL('../cluster/notes-api/files/load.mjs', import.meta.url)), join(real, 'load.mjs'));
  symlinkSync(real, join(folder, '..data'), 'junction'); // the only kind of link that Windows allows everybody
  let program = join(folder, 'load.mjs');
  if (process.platform === 'win32') program = join(folder, '..data', 'load.mjs'); // so here only the folder is a link
  else symlinkSync(join('..data', 'load.mjs'), program);

  let arrived;
  const request = new Promise((resolve) => { arrived = resolve; });
  const server = createServer((incoming, outgoing) => { outgoing.end('x'); arrived(`${incoming.method} ${incoming.url}`); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const child = spawn(process.execPath, [program], { env: { ...process.env, TARGET: `http://127.0.0.1:${server.address().port}` }, stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); server.closeAllConnections(); server.close(); });
  const ended = new Promise((resolve) => { child.on('exit', (code) => resolve(`it ended with code ${code}`)); });
  assert.equal(await Promise.race([request, ended]), 'POST /incidents');
});

test('it stays below the rate limit of the app, with some room', () => {
  const env = /RATE_LIMIT_MAX\n\s+value: "(\d+)"/.exec(readFileSync(new URL('../cluster/notes-api/templates/app.yaml', import.meta.url), 'utf8'));
  const inAMinute = Math.ceil(60_000 / EVERY);
  assert.equal(env[1], '300');
  assert.ok(inAMinute <= 285, `${inAMinute}`);
  // 10 percent of them for 2 minutes are clearly more than the 20 that the first question needs, and at 50 percent more than 100.
  assert.ok(inAMinute * 2 * 0.1 >= 2 * 20 && inAMinute * 2 * 0.6 >= 3 * 100);
});
