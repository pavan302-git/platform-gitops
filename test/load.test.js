// The program that sends requests in the cluster, against a real server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises';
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

// The same program without its clock: the test says when it sends a request, and when the server answers it.
async function byHand(t) {
  const due = {};
  const { mock } = t.mock.method(globalThis, 'setInterval', (work, every) => { due[every] = work; });
  const server = createServer();
  server.keepAliveTimeout = 0; // however long the test stands still, the connection stays open between two requests
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  let line;
  // timeout: longer than the test may take, so that it never decides a result.
  const stop = startLoad(`http://127.0.0.1:${server.address().port}`, { every: 1, report: 2, timeout: 600_000, log: (text) => { line = JSON.parse(text); } });
  mock.restore();
  t.after(() => { stop(); server.closeAllConnections(); server.close(); });
  const answers = () => { due[2](); return line.answers; };
  const counted = () => Object.values(answers()).reduce((all, each) => all + each, 0);
  // Resolves when the server has the request. answer: resolves when the program has counted the answer.
  const send = async () => {
    const arrived = once(server, 'request', { signal: t.signal });
    due[1]();
    const [incoming, outgoing] = await arrived;
    incoming.resume();
    const answer = async (status) => {
      const before = counted();
      if (status === 'cut') outgoing.writeHead(200, { 'content-length': 9 }).write('x', () => outgoing.destroy());
      else outgoing.writeHead(status).end('x');
      while (counted() === before) { t.signal.throwIfAborted(); await nextTurn(); }
    };
    return { what: `${incoming.method} ${incoming.url}`, answer };
  };
  // The next 20 requests, one after the other. one: the answers for GET /incidents/1, in their order, and the last of them for all others.
  const round = async ({ create = 404, list = 404, one }) => {
    const left = [...one];
    for (let number = 0; number < 20; number += 1) {
      const { what, answer } = await send();
      await answer({ 'POST /incidents': create, 'GET /incidents': list }[what] ?? (left.length > 1 ? left.shift() : left[0]));
    }
  };
  return { answers, send, round };
}

test('a 404 is "lost" only for incident 1, and only after that one was read', { timeout: 60_000 }, async (t) => {
  const load = await byHand(t);
  await load.round({ one: [404] });
  assert.deepEqual(load.answers(), { 404: 20 });
  // Neither the list, nor a new incident, nor an error, nor a part of an answer means that incident 1 was read.
  await load.round({ create: 201, list: 200, one: [503, 'cut', 404] });
  assert.deepEqual(load.answers(), { 200: 10, 201: 1, 404: 27, 503: 1, none: 1 });
  // The first successful read, and then 8 requests that do not find it.
  await load.round({ one: [200, 404] });
  assert.deepEqual(load.answers(), { 200: 11, 201: 1, 404: 38, 503: 1, none: 1, lost: 8 });
  // Everything else is still counted by its status, and one more successful read changes nothing.
  await load.round({ one: [503, 'cut', 429, 404, 200, 404] });
  assert.deepEqual(load.answers(), { 200: 12, 201: 1, 404: 49, 429: 1, 503: 2, none: 2, lost: 13 });

  // A program that starts again knows nothing about the one before. README names this case.
  const next = await byHand(t);
  await next.round({ one: [404] });
  assert.deepEqual(next.answers(), { 404: 20 });
});

test('a 404 is not "lost" if its request is older than the first successful read', { timeout: 60_000 }, async (t) => {
  const load = await byHand(t);
  for (let number = 0; number < 11; number += 1) await (await load.send()).answer(503);
  const [older, first] = [await load.send(), await load.send()];
  assert.deepEqual([older.what, first.what], ['GET /incidents/1', 'GET /incidents/1']);
  await first.answer(200);
  // It may have looked for the incident before that was stored, and only its answer took longer.
  await older.answer(404);
  assert.deepEqual(load.answers(), { 200: 1, 404: 1, 503: 11 });
  await (await load.send()).answer(404);
  assert.deepEqual(load.answers(), { 200: 1, 404: 1, 503: 11, lost: 1 });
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
