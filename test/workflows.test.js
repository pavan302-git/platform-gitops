// The rules for .github/workflows/. actionlint checks the syntax, these tests check the rights.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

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
    { file: 'environment-job.yml', name: 'look', permissions },
    { file: 'environment-job.yml', name: 'run', permissions: alsoReadsWorkflows },
    { file: 'remove-expired.yml', name: 'remove-expired', permissions: alsoReadsWorkflows },
    { file: 'up.yml', name: 'up', permissions: alsoReadsWorkflows },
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
  assert.deepEqual(callersOf('/environment-job.yml'), ['down.yml', 'remove-expired.yml', 'up.yml']);
  assert.deepEqual(callersOf('/verify-environment-job.yml'), ['verify-environment.yml']);
  // No choice of the time either: it is always 1 hour.
  for (const { on } of Object.values(workflows)) assert.ok(!on.workflow_dispatch, 'a workflow must not ask for input');
});

test('remove-expired runs every 30 minutes, not on the hour', () => {
  assert.deepEqual(workflows['remove-expired.yml'].on, { schedule: [{ cron: '13,43 * * * *' }] });
});

test('up, down and remove-expired each run their own operation', () => {
  for (const name of ['up', 'down', 'remove-expired']) {
    assert.deepEqual(workflows[`${name}.yml`].jobs[name].with, { operation: name });
  }
  const { look, run } = workflows['environment-job.yml'].jobs;
  const commands = ({ steps }) => steps.map((step) => step.run ?? '').filter((command) => command.startsWith('node'));
  assert.deepEqual(commands(look), ['node scripts/environment.js look']);
  assert.deepEqual(commands(run), ['node scripts/environment.js "$OPERATION"']);
  assert.deepEqual(commands(workflows['verify-environment-job.yml'].jobs['verify-environment']), ['node scripts/environment.js verify']);
});

test('up and removal share one queue, and nothing cancels a running one', () => {
  const { look, run } = workflows['environment-job.yml'].jobs;
  assert.deepEqual(run.concurrency, { group: 'environment', 'cancel-in-progress': false });
  // GitHub keeps only one waiting run. So the schedule looks at the time first, outside the queue.
  assert.equal(look.if, "inputs.operation == 'remove-expired'");
  assert.equal(run.needs, 'look');
  assert.equal(run.if, "${{ !cancelled() && (inputs.operation != 'remove-expired' || needs.look.outputs.expired == 'true') }}");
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
    ['verify-environment-job.yml verify-environment', 'notes-api-check'],
  ]);
});

test('the account number only travels as a secret, so GitHub masks it', () => {
  const starters = ['check-foundation.yml', 'down.yml', 'remove-expired.yml', 'up.yml', 'verify-environment.yml'];
  for (const file of readdirSync(folder)) {
    const uses = readFileSync(new URL(file, folder), 'utf8').match(/vars\.\w+/g) ?? [];
    assert.deepEqual(uses, starters.includes(file) ? ['vars.AWS_ACCOUNT_ID'] : [], file);
  }
  for (const file of starters) {
    const [{ secrets }] = Object.values(workflows[file].jobs);
    assert.deepEqual(secrets, { AWS_ACCOUNT_ID: '${{ vars.AWS_ACCOUNT_ID }}' }, file);
  }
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
