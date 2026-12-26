// Runs scripts/stop-terraform.sh with stand-ins for docker, pkill, pgrep and sleep, which write down each call.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));

// states: what `docker ps` answers, one after the other. found: whether there is a process to kill.
function stop(states, found) {
  const folder = mkdtempSync(join(tmpdir(), 'stop-terraform-'));
  const standIn = (name, body) => {
    writeFileSync(join(folder, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(folder, name), 0o755);
  };
  const log = 'echo "${0##*/} $*" >> "${0%/*}/log"';
  try {
    writeFileSync(join(folder, 'states'), states.map((state) => `${state}\n`).join(''));
    standIn('pkill', `${log}; exit ${found ? 0 : 1}`);
    standIn('pgrep', `${log}; exit 1`); // gone
    standIn('sleep', 'exit 0');
    standIn('docker', `[[ $1 = ps ]] || { ${log}; exit 0; }
states="\${0%/*}/states"; head -n 1 "$states"; sed -i 1d "$states"`);
    const env = { ...process.env };
    const path = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
    env[path] = `${folder}${delimiter}${env[path]}`;
    const { status, stderr } = spawnSync('bash', ['scripts/stop-terraform.sh'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(status, 0, stderr);
    return readFileSync(join(folder, 'log'), 'utf8').trim().split('\n')
      .map((line) => line.replace(/^docker stop -t \d+ /, 'docker stop '));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const noNewContainer = [
  'pkill -KILL -f node scripts/environment\\.js',
  'pgrep -f node scripts/environment\\.js',
  'pkill -KILL -f docker run .*--name notes-api-terraform',
];

test('first nothing can start a new container, only then the running one is stopped', () => {
  assert.deepEqual(stop(['running', ''], true), [...noNewContainer, 'docker stop notes-api-terraform']);
});

test('a container that is just being started is also found', () => {
  assert.deepEqual(stop(['created', 'running', ''], true),
    [...noNewContainer, 'docker rm notes-api-terraform', 'docker stop notes-api-terraform']);
  assert.deepEqual(stop(['', 'running', ''], true), [...noNewContainer, 'docker stop notes-api-terraform']);
});

test('after a normal run it does nothing and passes', () => {
  assert.deepEqual(stop([], false), noNewContainer);
});
