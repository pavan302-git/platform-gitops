// Runs scripts/stop-terraform.sh with stand-ins for docker, pkill and pgrep, which write down each call.
// The clock is a stand-in too, so no test waits.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTerraform } from '../scripts/environment.js';

const cwd = fileURLToPath(new URL('..', import.meta.url));

// The command that really starts Terraform. The script must find exactly this container and this process.
let started;
createTerraform('ACCOUNT', {}, (...call) => { started = call.flat().slice(0, -1); return { status: 0 }; })('plan');
const container = started[started.indexOf('--name') + 1];

const FOREVER = 100_000; // seconds

// states: what "docker ps" answers, one after the other, and then always "last". "FAIL" is an error of Docker.
// found: whether there is a process to kill. sleepTakes and stopTakes: seconds on the clock.
// answersLate: "docker ps" answers just before its time is up.
// hangs: the command of docker that never ends by itself.
function stop(states, { found = true, last = '', sleepTakes = 1, stopTakes = 1, answersLate = false, hangs = 'none' } = {}) {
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
    standIn('docker', `${log}; [[ $1 = ps ]] || exit 0
states="\${0%/*}/states"; state='${last}'
if [[ -s $states ]]; then state=$(head -n 1 "$states"); sed -i 1d "$states"; fi
[[ $state != FAIL ]] || exit 1
echo "$state"`);
    // Bash reads this file before the script. SECONDS is its clock, and an assignment moves it.
    writeFileSync(join(folder, 'clock'), `sleep() { SECONDS=$((SECONDS + ${sleepTakes})); }
# "docker ps" runs in a subshell, which cannot move the clock of the script. So it writes the seconds down, and the
# script takes them over before its next command.
pass() { SECONDS=$((SECONDS + $1)); (( BASH_SUBSHELL == 0 )) || echo "$1" > "$AHEAD"; }
trap 'if [[ -s "$AHEAD" ]]; then SECONDS=$((SECONDS + $(<"$AHEAD"))); : > "$AHEAD"; fi' DEBUG
docker() {
  local code=0 before=$SECONDS
  command docker "$@" || code=$?
  if [[ $1 = "${hangs}" ]]; then pass ${FOREVER}; return 1; fi
  if [[ $1 = stop ]]; then echo "$before $3" >> "$CLOCK_LOG"; SECONDS=$((SECONDS + ${stopTakes})); fi
  return $code
}
# Like the program: ends the command after its limit, and for 0 it has no limit.
timeout() {
  local before=$SECONDS code=0
  [[ $1 != -k ]] || shift 2
  local limit=$1
  "\${@:2}" || code=$?
  if (( limit > 0 && SECONDS - before > limit )); then
    SECONDS=$before; pass "$limit"; code=124
  elif [[ $3 = ps && ${answersLate} = true ]]; then
    pass "$limit"
  fi
  return $code
}
trap 'echo "$SECONDS" > "$END_LOG"' EXIT
`);
    writeFileSync(join(folder, 'times'), '');
    const forBash = (name) => join(folder, name).replaceAll('\\', '/');
    const env = { ...process.env, BASH_ENV: forBash('clock'), CLOCK_LOG: forBash('times'), END_LOG: forBash('end'), AHEAD: forBash('ahead') };
    const path = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
    env[path] = `${folder}${delimiter}${env[path]}`;
    const { status, stdout, stderr } = spawnSync('bash', ['scripts/stop-terraform.sh'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    const lines = (name) => readFileSync(join(folder, name), 'utf8').trim().split('\n').filter(Boolean);
    const calls = lines('log');
    const asked = calls.filter((call) => call.startsWith('docker ps'));
    for (const call of asked) assert.equal(call, `docker ps --all --filter name=^${container}$ --format {{.State}}`);
    return {
      status, stdout, stderr, asked: asked.length, end: Number(lines('end')[0]),
      calls: calls.filter((call) => !asked.includes(call)).map((call) => call.replace(/^docker stop -t \d+ /, 'docker stop ')),
      // When each "docker stop" began, and how long it may take.
      stops: lines('times').map((line) => line.split(' ').map(Number)),
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const noNewContainer = [
  'pkill -KILL -f node scripts/environment\\.js',
  'pgrep -f node scripts/environment\\.js',
  'pkill -KILL -f docker run .*--name notes-api-terraform',
];

function passes(states, options, more) {
  const { status, calls, stderr } = stop(states, options);
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls, [...noNewContainer, ...more]);
}

test('first nothing can start a new container, only then the running one is stopped', () => {
  passes(['running'], {}, [`docker stop ${container}`]);
});

test('what it kills is what starts Terraform', () => {
  const [script, , client] = noNewContainer.map((call) => new RegExp(call.split(' -f ')[1]));
  assert.match(started.join(' '), client);
  const workflow = readFileSync(new URL('../.github/workflows/environment-job.yml', import.meta.url), 'utf8');
  assert.match(/- run: (.*"\$OPERATION")/.exec(workflow)[1], script);
});

test('a container that is just being started is also found', () => {
  passes(['created', 'running'], {}, [`docker rm ${container}`, `docker stop ${container}`]);
  passes(['', 'running'], {}, [`docker stop ${container}`]);
});

test('after a normal run it does nothing and passes', () => {
  passes([], { found: false }, []);
});

test('when Docker does not answer once, it asks again, and does not take that for "nothing"', () => {
  passes(['FAIL', 'running'], {}, [`docker stop ${container}`]);
  passes(['', 'FAIL', 'running'], {}, [`docker stop ${container}`]);
  passes(['FAIL', '', 'running'], {}, [`docker stop ${container}`]);
  passes(['', 'FAIL', '', 'running'], {}, [`docker stop ${container}`]);
});

test('when Docker never answers, it is red', () => {
  const { status, stdout, asked } = stop([], { last: 'FAIL', sleepTakes: 40 });
  assert.equal(status, 1);
  assert.match(stdout, /::error::.*README/);
  assert.ok(asked > 1, 'it asked again');
});

// GitHub gives 5 minutes, about 10 seconds are gone before this step, and the message must still get out.
const LIMIT = 240;

test('it is red when Terraform does not stop, and never takes longer than GitHub allows', () => {
  for (const stopTakes of [LIMIT, 50]) {
    const { status, stdout, stops } = stop([], { last: 'running', stopTakes });
    assert.equal(status, 1);
    assert.match(stdout, /::error::Terraform could not be stopped/);
    assert.ok(stops.length > 0);
    for (const [begin, seconds] of stops) {
      assert.ok(seconds > 0 && begin + seconds <= LIMIT, `docker stop -t ${seconds} after ${begin} seconds`);
    }
  }
});

test('"docker stop" only gets the time that is left', () => {
  const { stops: [[begin, seconds]] } = stop(['removing', 'removing', 'running'], { sleepTakes: 90 });
  assert.ok(begin >= 180);
  assert.ok(seconds > 0 && begin + seconds <= LIMIT, `docker stop -t ${seconds} after ${begin} seconds`);
});

test('a docker command that hangs does not hold up the script past the limit', () => {
  for (const [hangs, last] of [['ps', ''], ['stop', 'running'], ['rm', 'created']]) {
    const { status, stdout, end } = stop([], { hangs, last });
    assert.equal(status, 1, hangs);
    assert.match(stdout, /::error::.*README/, hangs);
    assert.ok(end <= LIMIT, `docker ${hangs}: the script ends after ${end} seconds`);
  }
});

test('after a "docker rm" that hangs, there is still time to stop Terraform', () => {
  const { status, stops } = stop(['created', 'running'], { hangs: 'rm' });
  assert.equal(status, 0);
  assert.equal(stops.length, 1);
});

test('without any time left it does not call "docker stop", which would kill Terraform at once or wait forever', () => {
  // The second question starts about 15 seconds before the deadline, and its answer comes exactly at the deadline.
  const { status, stdout, stops, asked } = stop(['removing'], { last: 'running', sleepTakes: 195, answersLate: true });
  assert.equal(asked, 2);
  assert.equal(status, 1);
  assert.match(stdout, /::error::/);
  assert.deepEqual(stops, []);
});
