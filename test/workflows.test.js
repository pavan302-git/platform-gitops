// The rules for .github/workflows/. actionlint checks the syntax, these tests check the rights.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { UNTIL as BLUE_GREEN } from '../scripts/blue-green.js';
import { UNTIL } from '../scripts/drills.js';
import { UNTIL as RELEASES } from '../scripts/releases.js';

const folder = new URL('../.github/workflows/', import.meta.url);
const workflows = Object.fromEntries(readdirSync(folder)
  .map((file) => [file, parse(readFileSync(new URL(file, folder), 'utf8'))]));
const jobs = Object.entries(workflows)
  .flatMap(([file, { jobs }]) => Object.entries(jobs).map(([name, job]) => ({ file, name, ...job })));

test('only the jobs that sign in may ask for an identity token', () => {
  // Each works in two files: the first starts it, the second does the work.
  const signsIn = jobs.filter(({ permissions }) => permissions).map(({ file, name, permissions }) => ({ file, name, permissions }));
  const permissions = { contents: 'read', 'id-token': 'write' };
  const alsoReadsWorkflows = { actions: 'read', ...permissions }; // "up" asks whether remove-expired is on
  assert.deepEqual(signsIn, [
    { file: 'check-foundation-job.yml', name: 'check', permissions },
    { file: 'check-foundation.yml', name: 'check', permissions },
    { file: 'down.yml', name: 'down', permissions: alsoReadsWorkflows },
    { file: 'drills.yml', name: 'drills', permissions: alsoReadsWorkflows },
    { file: 'environment-job.yml', name: 'look', permissions },
    { file: 'environment-job.yml', name: 'run', permissions: alsoReadsWorkflows },
    { file: 'environment-job.yml', name: 'deploy', permissions },
    { file: 'environment-job.yml', name: 'releases', permissions },
    { file: 'environment-job.yml', name: 'blue-green', permissions },
    { file: 'environment-job.yml', name: 'drills', permissions },
    { file: 'remove-expired.yml', name: 'remove-expired', permissions: alsoReadsWorkflows },
    { file: 'up.yml', name: 'up', permissions: alsoReadsWorkflows },
    { file: 'up.yml', name: 'remove', permissions: alsoReadsWorkflows },
    { file: 'verify-environment-job.yml', name: 'verify-environment', permissions },
    { file: 'verify-environment.yml', name: 'verify-environment', permissions },
  ]);
  for (const [file, { permissions }] of Object.entries(workflows)) {
    assert.ok(permissions, `${file} must set permissions, or its jobs get GitHub's default`);
    for (const [name, value] of Object.entries(permissions)) assert.deepEqual([name, value], ['contents', 'read'], file);
  }
});

test('the jobs that sign in only start by hand or by the schedule, never for a pull request', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(workflows).map(([file, { on }]) => [file, Object.keys(on)])), {
    'check-foundation-job.yml': ['workflow_call'],
    'check-foundation.yml': ['workflow_dispatch'],
    'down.yml': ['workflow_dispatch'],
    'drills.yml': ['workflow_dispatch'],
    'environment-job.yml': ['workflow_call'],
    'remove-expired.yml': ['schedule'],
    'show-ids.yml': ['workflow_dispatch'],
    'up.yml': ['workflow_dispatch'],
    'verify-environment-job.yml': ['workflow_call'],
    'verify-environment.yml': ['workflow_dispatch'],
    'verify.yml': ['pull_request', 'push'],
  });
  const callersOf = (name) => jobs.filter(({ uses }) => uses?.includes(name)).map(({ file }) => file);
  assert.deepEqual(callersOf('/check-foundation-job.yml'), ['check-foundation.yml']);
  assert.deepEqual(callersOf('/environment-job.yml'), ['down.yml', 'drills.yml', 'remove-expired.yml', 'up.yml', 'up.yml']);
  assert.deepEqual(callersOf('/verify-environment-job.yml'), ['verify-environment.yml']);
  // No choice of the time either: it is always 1 hour.
  for (const { on } of Object.values(workflows)) assert.ok(!on.workflow_dispatch, 'a workflow must not ask for input');
});

test('remove-expired runs every 30 minutes, not on the hour', () => {
  assert.deepEqual(workflows['remove-expired.yml'].on, { schedule: [{ cron: '13,43 * * * *' }] });
});

test('up, down, remove-expired and drills each run their own operation', () => {
  for (const name of ['up', 'down', 'remove-expired', 'drills']) {
    assert.deepEqual(workflows[`${name}.yml`].jobs[name].with, { operation: name });
  }
  const { look, run, deploy, releases, 'blue-green': blueGreen, drills } = workflows['environment-job.yml'].jobs;
  const commands = ({ steps }) => steps.map((step) => step.run ?? '').filter((command) => command.startsWith('node'));
  assert.deepEqual(commands(look), ['node scripts/environment.js look']);
  assert.deepEqual(commands(run), ['node scripts/environment.js "$OPERATION"']);
  assert.deepEqual(commands(deploy), ['node scripts/deploy.js deploy']);
  assert.deepEqual(commands(releases), ['node scripts/releases.js']);
  assert.deepEqual(commands(blueGreen), ['node scripts/blue-green.js']);
  assert.deepEqual(commands(drills), ['node scripts/drills.js']);
  assert.deepEqual(commands(workflows['verify-environment-job.yml'].jobs['verify-environment']), ['node scripts/environment.js verify', 'node scripts/deploy.js check']);
});

test('up waits until the hour is over, and then removes the environment itself', () => {
  const { jobs } = workflows['up.yml'];
  assert.deepEqual(Object.keys(jobs), ['up', 'wait', 'remove']);
  const { wait, remove } = jobs;
  assert.equal(wait.needs, 'up');
  assert.equal(wait.if, "${{ !cancelled() && (needs.up.result == 'success' || needs.up.outputs.expires-at != '') }}");
  assert.equal(remove.needs, 'wait');
  assert.equal(remove.if, "${{ !cancelled() && needs.wait.result == 'success' }}");
  assert.equal(remove.uses, './.github/workflows/environment-job.yml');
  assert.deepEqual(remove.with, { operation: 'remove-expired' });
});

// Works out the "if" of a job like GitHub, for the few words that these use.
function runs(condition, { cancelled = false, inputs = {}, ...needs }) {
  const script = /^\$\{\{ (.*) \}\}$/.exec(condition)[1].replaceAll('.expires-at', "['expires-at']");
  assert.doesNotMatch(script, /always|success\(|failure\(/);
  return new Function('cancelled', 'needs', 'inputs', `return ${script}`)(() => cancelled, needs, inputs);
}

// A pretend GitHub: runs up.yml with the results that a test gives for the jobs, and works out everything else itself.
// time: what "run" passes on. Returns the result of each job, and of the whole run.
function runUp({ run, deploy = 'success', releases = 'success', blueGreen = 'success', time, wait = 'success', remove = 'success' }) {
  const results = {};
  const call = (caller, operation, result) => {
    const { look, run: work, deploy: install, releases: release, 'blue-green': beside } = workflows['environment-job.yml'].jobs;
    const inputs = { operation };
    const step = (name, job, needs, outcome) => { results[`${caller} / ${name}`] = runs(job.if, { inputs, ...needs }) ? outcome : 'skipped'; return results[`${caller} / ${name}`]; };
    const looked = step('look', look, {}, 'success');
    const worked = step('run', work, { look: { result: looked, outputs: { expired: 'true' } } }, result);
    const installed = step('deploy', install, { run: { result: worked } }, deploy);
    const released = step('releases', release, { run: { result: worked }, deploy: { result: installed } }, releases);
    const switched = step('blue-green', beside, { run: { result: worked }, releases: { result: released } }, blueGreen);
    // Like GitHub: one bad job makes the whole call bad.
    return [looked, worked, installed, released, switched].find((each) => ['failure', 'cancelled'].includes(each)) ?? 'success';
  };
  const { jobs } = workflows['up.yml'];
  const up = { result: call('up', jobs.up.with.operation, run), outputs: { 'expires-at': time } };
  results.wait = runs(jobs.wait.if, { up }) ? wait : 'skipped';
  if (runs(jobs.remove.if, { wait: { result: results.wait } })) call('remove', jobs.remove.with.operation, remove);
  results.all = Object.values(results).every((each) => ['success', 'skipped'].includes(each)) ? 'success' : 'failure';
  return results;
}

test('after a red deploy, red releases or a red blue-green, wait and remove run as always, and the run stays red', () => {
  const time = '2026-01-31T13:00:00Z';
  const removed = { wait: 'success', 'remove / look': 'success', 'remove / run': 'success', 'remove / deploy': 'skipped', 'remove / releases': 'skipped', 'remove / blue-green': 'skipped' };
  const upRan = { 'up / look': 'skipped', 'up / run': 'success' };
  assert.deepEqual(runUp({ run: 'success', time }), { ...upRan, 'up / deploy': 'success', 'up / releases': 'success', 'up / blue-green': 'success', ...removed, all: 'success' });
  // GitHub calls a job that ran out of time cancelled, although nobody cancelled the run.
  for (const deploy of ['failure', 'cancelled']) assert.deepEqual(runUp({ run: 'success', deploy, time }), { ...upRan, 'up / deploy': deploy, 'up / releases': 'skipped', 'up / blue-green': 'skipped', ...removed, all: 'failure' });
  for (const releases of ['failure', 'cancelled']) assert.deepEqual(runUp({ run: 'success', releases, time }), { ...upRan, 'up / deploy': 'success', 'up / releases': releases, 'up / blue-green': 'skipped', ...removed, all: 'failure' });
  for (const blueGreen of ['failure', 'cancelled']) assert.deepEqual(runUp({ run: 'success', blueGreen, time }), { ...upRan, 'up / deploy': 'success', 'up / releases': 'success', 'up / blue-green': blueGreen, ...removed, all: 'failure' });
  // Without an environment there is nothing to install.
  assert.deepEqual(runUp({ run: 'failure', time: '' }), { 'up / look': 'skipped', 'up / run': 'failure', 'up / deploy': 'skipped', 'up / releases': 'skipped', 'up / blue-green': 'skipped', wait: 'skipped', all: 'failure' });
  assert.deepEqual(runUp({ run: 'failure', time }), { 'up / look': 'skipped', 'up / run': 'failure', 'up / deploy': 'skipped', 'up / releases': 'skipped', 'up / blue-green': 'skipped', ...removed, all: 'failure' });
  // If the removal fails, the run is red too.
  assert.equal(runUp({ run: 'success', time, remove: 'failure' }).all, 'failure');
});

test('deploy only installs for up, has its own sign-in, and nothing waits for it', () => {
  const { deploy, releases, ...others } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(Object.keys(deploy), ['needs', 'if', 'runs-on', 'timeout-minutes', 'permissions', 'env', 'steps'], 'no queue: "down" must work in the meantime');
  assert.equal(deploy.needs, 'run');
  assert.equal(deploy['timeout-minutes'], 20);
  const inputs = { operation: 'up' };
  assert.equal(runs(deploy.if, { inputs, run: { result: 'success' } }), true);
  assert.equal(runs(deploy.if, { inputs, cancelled: true, run: { result: 'success' } }), false);
  for (const operation of ['down', 'remove-expired']) assert.equal(runs(deploy.if, { inputs: { operation }, run: { result: 'success' } }), false, operation);
  for (const { needs } of Object.values(others)) assert.notEqual([needs].flat().includes('deploy'), true);
  const { with: signIn } = deploy.steps.find(({ id }) => id === 'sign-in');
  assert.ok(signIn['role-duration-seconds'] >= 20 * 60 + 300, 'the rights must not end in the middle');
  // It gets no password, and not the identity of the human either.
  assert.deepEqual(deploy.env, { AWS_ACCOUNT_ID: '${{ secrets.AWS_ACCOUNT_ID }}' });
});

test('releases only runs after a green deploy, has its own sign-in, and only blue-green waits for it', () => {
  const { deploy, releases, 'blue-green': blueGreen, ...others } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(Object.keys(releases), Object.keys(deploy), 'no queue: "down" must work in the meantime');
  assert.deepEqual(releases.needs, ['run', 'deploy']);
  assert.equal(releases['timeout-minutes'], 21);
  const ready = { inputs: { operation: 'up' }, run: { result: 'success' }, deploy: { result: 'success' } };
  assert.equal(runs(releases.if, ready), true);
  assert.equal(runs(releases.if, { ...ready, cancelled: true }), false);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(runs(releases.if, { ...ready, deploy: { result } }), false, result);
  for (const operation of ['down', 'remove-expired']) assert.equal(runs(releases.if, { ...ready, inputs: { operation } }), false, operation);
  for (const { needs } of [deploy, ...Object.values(others)]) assert.ok(![needs].flat().includes('releases'));
  assert.ok(releases.steps.find(({ id }) => id === 'sign-in').with['role-duration-seconds'] >= 21 * 60 + 300);
  assert.deepEqual(releases.env, { AWS_ACCOUNT_ID: '${{ secrets.AWS_ACCOUNT_ID }}' });
  // The time is data, and never part of the command.
  assert.deepEqual(releases.steps.at(-2), { run: 'node scripts/releases.js', env: { EXPIRES_AT: '${{ needs.run.outputs.expires-at }}', REPORT_FILE: '${{ runner.temp }}/report-releases.md' } });
});

test('blue-green only runs after green releases, has its own sign-in and limits, and nothing waits for it', () => {
  const { releases, 'blue-green': blueGreen, ...others } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(Object.keys(blueGreen), Object.keys(releases), 'no queue: "down" must work in the meantime');
  assert.deepEqual(blueGreen.needs, ['run', 'releases']);
  const ready = { inputs: { operation: 'up' }, run: { result: 'success' }, releases: { result: 'success' } };
  assert.equal(runs(blueGreen.if, ready), true);
  assert.equal(runs(blueGreen.if, { ...ready, cancelled: true }), false);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(runs(blueGreen.if, { ...ready, releases: { result } }), false, result);
  for (const operation of ['down', 'remove-expired', 'drills']) assert.equal(runs(blueGreen.if, { ...ready, inputs: { operation } }), false, operation);
  for (const { needs } of [releases, ...Object.values(others)]) assert.ok(![needs].flat().includes('blue-green'));
  assert.deepEqual(blueGreen.env, { AWS_ACCOUNT_ID: '${{ secrets.AWS_ACCOUNT_ID }}' });
  assert.deepEqual(blueGreen.steps.slice(0, -2), releases.steps.slice(0, -2), 'the same way in, with the same limits');
  assert.deepEqual(blueGreen.steps.at(-2), { run: 'node scripts/blue-green.js', env: { EXPIRES_AT: '${{ needs.run.outputs.expires-at }}', REPORT_FILE: '${{ runner.temp }}/report-blue-green.md' } });
  // What the other steps may take, the script and 1 minute more fit into the job, and the sign-in lasts longer than the job.
  const beside = blueGreen.steps.reduce((sum, step) => sum + (step['timeout-minutes'] ?? 0), 0);
  assert.equal(beside, 4);
  assert.ok(beside * 60_000 + BLUE_GREEN.end + 60_000 <= blueGreen['timeout-minutes'] * 60_000);
  assert.ok(blueGreen.steps.find(({ id }) => id === 'sign-in').with['role-duration-seconds'] >= blueGreen['timeout-minutes'] * 60 + 300);
});

// With the most dangerous answers for each operation: an environment is expired, and everything before a job was green.
test('each operation runs exactly its jobs, and drills never one that creates or removes', () => {
  const all = workflows['environment-job.yml'].jobs;
  assert.deepEqual(Object.keys(all), ['look', 'run', 'deploy', 'releases', 'blue-green', 'drills']);
  const green = { result: 'success', outputs: { expired: 'true', 'expires-at': '2026-01-31T13:00:00Z' } };
  const started = (operation, look = green, cancelled = false) => Object.keys(all).filter((name) => runs(all[name].if, { cancelled, inputs: { operation }, look, run: green, deploy: green, releases: green }));
  assert.deepEqual(started('up'), ['run', 'deploy', 'releases', 'blue-green']);
  assert.deepEqual(started('down'), ['run']);
  assert.deepEqual(started('remove-expired'), ['look', 'run']);
  assert.deepEqual(started('remove-expired', { result: 'success', outputs: { expired: 'false' } }), ['look']);
  assert.deepEqual(started('drills'), ['drills']);
  assert.deepEqual(started('drills', { result: 'skipped', outputs: {} }), ['drills']);
  for (const operation of ['up', 'down', 'remove-expired', 'drills']) assert.deepEqual(started(operation, green, true), [], 'cancelled');
});

test('drills waits for nothing, nothing waits for it, and "down" works in the meantime', () => {
  const { drills, releases, ...others } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(Object.keys(drills), Object.keys(releases).filter((key) => key !== 'needs'), 'no queue, and no need of another job');
  for (const { needs } of [releases, ...Object.values(others)]) assert.ok(![needs].flat().includes('drills'));
  assert.deepEqual(drills.env, { AWS_ACCOUNT_ID: '${{ secrets.AWS_ACCOUNT_ID }}' });
  assert.deepEqual(drills.steps.at(-2), { run: 'node scripts/drills.js', env: { REPORT_FILE: '${{ runner.temp }}/report-drills.md' } });
  // What the other steps may take, the script and 1 minute more fit into the job, and the sign-in lasts longer than the job.
  const beside = drills.steps.reduce((sum, step) => sum + (step['timeout-minutes'] ?? 0), 0);
  assert.equal(beside, 4);
  assert.ok(beside * 60_000 + UNTIL.end + 60_000 <= drills['timeout-minutes'] * 60_000);
  assert.ok(drills.steps.find(({ id }) => id === 'sign-in').with['role-duration-seconds'] >= drills['timeout-minutes'] * 60 + 300);
});

test('each report is uploaded as one file of its own, also after a red script, and nothing else ever is', () => {
  const uploads = jobs.flatMap(({ name, steps = [] }) => steps.flatMap((step, index) => (step.uses?.includes('artifact') ? [[name, step, steps[index - 1], steps.length - index]] : [])));
  assert.deepEqual(uploads.map(([name]) => name), ['releases', 'blue-green', 'drills']);
  for (const [name, { uses, ...step }, script, fromEnd] of uploads) {
    assert.match(uses, /^actions\/upload-artifact@/);
    assert.deepEqual(step, {
      // After a red script too, but not if somebody cancelled the run. A failed upload is no reason to make a green job red.
      if: '${{ !cancelled() }}', 'continue-on-error': true, 'timeout-minutes': 1,
      with: { name: `report-${name}`, path: script.env.REPORT_FILE, 'retention-days': 30, 'if-no-files-found': 'warn', overwrite: true },
    });
    assert.deepEqual([script.run, script.env.REPORT_FILE, fromEnd], [`node scripts/${name}.js`, `\${{ runner.temp }}/report-${name}.md`, 1]);
    assert.ok(!('continue-on-error' in script), 'the script itself decides whether the job is red');
  }
  // Nothing else may fail unseen.
  assert.equal(jobs.flatMap(({ steps = [] }) => steps).filter((step) => 'continue-on-error' in step).length, uploads.length);
  assert.ok(4 * 60_000 + RELEASES.end <= 21 * 60_000);
});

test('who starts another file gives it at least the rights that each of its jobs asks for', () => {
  // GitHub checks this before the start, also for jobs that would be skipped.
  for (const { file, name, uses, permissions } of jobs.filter((job) => job.uses)) {
    for (const { permissions: asked = {} } of Object.values(workflows[uses.split('/').at(-1)].jobs)) {
      for (const [right, value] of Object.entries(asked)) assert.equal(permissions[right], value, `${file} ${name}: ${right}`);
    }
  }
});

test('wait and remove also run when up breaks off, but not when up refused, removed everything itself, or was cancelled', () => {
  const { wait, remove } = workflows['up.yml'].jobs;
  const up = (result, time, cancelled) => runs(wait.if, { cancelled, up: { result, outputs: { 'expires-at': time } } });
  const TIME = '2026-01-31T13:00:00Z';
  for (const [name, answer, expected] of [
    ['up is green', up('success', TIME), true],
    ['up is green without a time: "wait" says so in red', up('success', ''), true],
    ['up failed or ran out of time, and something can be left', up('failure', TIME), true],
    ['GitHub calls a job that ran out of time cancelled', up('cancelled', TIME), true],
    ['up refused, or removed what it created', up('failure', ''), false],
    ['you cancelled the run', up('cancelled', TIME, true), false],
  ]) assert.equal(answer, expected, name);
  assert.equal(runs(remove.if, { wait: { result: 'success' } }), true);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(runs(remove.if, { wait: { result } }), false, result);
  // Only a job that is allowed to fail would turn the run green again.
  for (const job of jobs) assert.ok(!('continue-on-error' in job), `${job.file} ${job.name}`);
});

test('wait has no access to AWS, does not join the queue, and has enough time', () => {
  const { wait } = workflows['up.yml'].jobs;
  // Without permissions of its own, it gets those of the file: only reading the code. The first test checks them.
  assert.deepEqual(Object.keys(wait), ['needs', 'if', 'runs-on', 'timeout-minutes', 'steps']);
  assert.ok(wait['timeout-minutes'] >= 65, 'the hour, 1 minute more, and the start of the machine');
  assert.ok(wait['timeout-minutes'] <= 360, 'GitHub stops every job after 6 hours');
  const [checkout, sleep, ...others] = wait.steps;
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.deepEqual(checkout.with, { 'persist-credentials': false });
  // The time comes from another job, so it is data and never part of the command.
  assert.deepEqual(sleep, {
    run: 'node scripts/environment.js wait',
    env: { EXPIRES_AT: '${{ needs.up.outputs.expires-at }}' },
  });
  assert.deepEqual(others, []);
});

test('the time travels from the script to the workflow that calls', () => {
  const { on, jobs: { run } } = workflows['environment-job.yml'];
  assert.equal(on.workflow_call.outputs['expires-at'].value, '${{ jobs.run.outputs.expires-at }}');
  assert.deepEqual(run.outputs, { 'expires-at': '${{ steps.environment.outputs.expires-at }}' });
  assert.equal(run.steps.find(({ id }) => id === 'environment').run, 'node scripts/environment.js "$OPERATION"');
});

test('up and removal share one queue, and nothing cancels a running one', () => {
  const { look, run } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(run.concurrency, { group: 'environment', 'cancel-in-progress': false });
  // GitHub keeps only one waiting run. So the schedule looks at the time first, outside the queue.
  assert.equal(look.if, "${{ !cancelled() && inputs.operation == 'remove-expired' }}");
  assert.equal(run.needs, 'look');
  assert.equal(run.if, "${{ !cancelled() && inputs.operation != 'drills' && (inputs.operation != 'remove-expired' || needs.look.outputs.expired == 'true') }}");
  for (const { file, name, concurrency } of jobs) {
    if (name !== 'run') assert.equal(concurrency, undefined, `${file} ${name}`);
  }
  for (const [file, { concurrency }] of Object.entries(workflows)) assert.equal(concurrency, undefined, file);
});

test('a cancelled run stops Terraform in an orderly way, so that it saves the state and releases the lock', () => {
  const { steps } = workflows['environment-job.yml'].jobs.run;
  const last = steps.at(-1);
  // After a failure or a cancel in any later step too. Before the checkout there is no script, and nothing to stop.
  assert.equal(last.if, "always() && steps.checkout.outcome == 'success'");
  assert.match(steps.find(({ id }) => id === 'checkout').uses, /^actions\/checkout@/);
  assert.equal(last.run, 'bash scripts/stop-terraform.sh'); // test/stop-terraform.test.js runs it
});

test('each job signs in with its own role', () => {
  const roles = jobs.flatMap(({ file, name, steps = [] }) => steps.filter((step) => step.with?.['role-to-assume'])
    .map((step) => [`${file} ${name}`, step.with['role-to-assume'].split('/')[1]]));
  assert.deepEqual(roles, [
    ['check-foundation-job.yml check', 'notes-api-check'],
    ['environment-job.yml look', 'notes-api-environment'],
    ['environment-job.yml run', 'notes-api-environment'],
    ['environment-job.yml deploy', 'notes-api-environment'],
    ['environment-job.yml releases', 'notes-api-environment'],
    ['environment-job.yml blue-green', 'notes-api-environment'],
    ['environment-job.yml drills', 'notes-api-environment'],
    ['verify-environment-job.yml verify-environment', 'notes-api-check'],
  ]);
});

test('the account number only travels as a secret, so GitHub masks it', () => {
  const starters = ['check-foundation.yml', 'down.yml', 'drills.yml', 'remove-expired.yml', 'up.yml', 'verify-environment.yml'];
  for (const file of readdirSync(folder)) {
    const uses = readFileSync(new URL(file, folder), 'utf8').match(/vars\.\w+/g) ?? [];
    const number = file === 'up.yml' ? 2 : 1; // "up" and "remove"
    assert.deepEqual(uses, starters.includes(file) ? Array(number).fill('vars.AWS_ACCOUNT_ID') : [], file);
  }
  for (const file of starters) {
    for (const [name, { uses, secrets }] of Object.entries(workflows[file].jobs)) {
      const expected = `${file} ${name}` === 'up.yml wait' ? undefined : {
        AWS_ACCOUNT_ID: '${{ vars.AWS_ACCOUNT_ID }}',
        ...(!['check-foundation.yml', 'drills.yml'].includes(file) && { AWS_READER_ARN: '${{ secrets.AWS_READER_ARN }}' }),
      };
      assert.deepEqual(secrets, expected, `${file} ${name}`);
      assert.equal(uses !== undefined, expected !== undefined, `${file} ${name}`);
    }
  }
});

test('the identity of the human is a secret, not required, and only goes to the steps that run Terraform', () => {
  for (const file of readdirSync(folder)) {
    const text = readFileSync(new URL(file, folder), 'utf8');
    assert.doesNotMatch(text, /inputs\.\w*reader|vars\.\w*READER/i, file);
    const { on } = workflows[file];
    if (!on.workflow_call || file === 'check-foundation-job.yml') continue;
    assert.deepEqual(on.workflow_call.secrets, { AWS_ACCOUNT_ID: { required: true }, AWS_READER_ARN: { required: false } }, file);
  }
  const receives = jobs.filter(({ env }) => env?.TF_VAR_reader_arn).map(({ file, name, env }) => [file, name, env.TF_VAR_reader_arn]);
  assert.deepEqual(receives, [
    ['environment-job.yml', 'run', '${{ secrets.AWS_READER_ARN }}'],
    ['verify-environment-job.yml', 'verify-environment', '${{ secrets.AWS_READER_ARN }}'],
  ]);
});

test('every action is pinned by its full commit', () => {
  const uses = jobs.flatMap((job) => [job.uses, ...(job.steps ?? []).map((step) => step.uses)]).filter(Boolean);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^(\.\/|[\w.-]+\/[\w./-]+@[0-9a-f]{40}$)/);
});

test('Terraform and its AWS provider are pinned, and Dependabot updates them after 14 days', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(read('../.github/tools/Dockerfile'), /^FROM hashicorp\/terraform:[\d.]+@sha256:[0-9a-f]{64} AS terraform$/m);
  const [, version] = /source {2}= "hashicorp\/aws"\n\s+version = "(\d+\.\d+\.\d+)"/.exec(read('../environment/main.tf'));
  const lock = read('../environment/.terraform.lock.hcl');
  assert.deepEqual(lock.match(/^provider ".*"/gm), ['provider "registry.terraform.io/hashicorp/aws"']);
  assert.equal(/version\s+= "(.*)"/.exec(lock)[1], version);
  assert.match(lock, /"zh:[0-9a-f]{64}"/);

  const { updates } = parse(read('../.github/dependabot.yml'));
  for (const update of updates) assert.equal(update.cooldown['default-days'], 14, update['package-ecosystem']);
  const folders = Object.fromEntries(updates.map((update) => [update['package-ecosystem'], update.directories ?? [update.directory]]));
  assert.deepEqual(folders.terraform, ['/environment']);
  assert.ok(folders.docker.includes('/.github/tools'));
  assert.deepEqual(folders['github-actions'], ['/']);
});
