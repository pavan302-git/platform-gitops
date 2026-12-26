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

test('only the job that signs in may ask for an identity token', () => {
  // One job in two files: the first starts it by hand, the second does the work.
  const signsIn = jobs.filter(({ permissions }) => permissions).map(({ file, name, permissions }) => ({ file, name, permissions }));
  const permissions = { contents: 'read', 'id-token': 'write' };
  assert.deepEqual(signsIn, [
    { file: 'check-foundation-job.yml', name: 'check', permissions },
    { file: 'check-foundation.yml', name: 'check', permissions },
  ]);
  for (const [file, { permissions }] of Object.entries(workflows)) {
    assert.ok(permissions, `${file} must set permissions, or its jobs get GitHub's default`);
    for (const [name, value] of Object.entries(permissions)) assert.deepEqual([name, value], ['contents', 'read'], file);
  }
});

test('the job that signs in only starts by hand, never for a pull request', () => {
  assert.deepEqual(Object.keys(workflows['check-foundation.yml'].on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflows['check-foundation-job.yml'].on), ['workflow_call']);
  const callers = jobs.filter(({ uses }) => uses?.includes('check-foundation-job')).map(({ file }) => file);
  assert.deepEqual(callers, ['check-foundation.yml']);
});

test('the account number only travels as a secret, so GitHub masks it', () => {
  for (const file of readdirSync(folder)) {
    const uses = readFileSync(new URL(file, folder), 'utf8').match(/vars\.\w+/g) ?? [];
    assert.deepEqual(uses, file === 'check-foundation.yml' ? ['vars.AWS_ACCOUNT_ID'] : [], file);
  }
  assert.deepEqual(workflows['check-foundation.yml'].jobs.check.secrets, { AWS_ACCOUNT_ID: '${{ vars.AWS_ACCOUNT_ID }}' });
});

test('every action is pinned by its full commit', () => {
  const uses = jobs.flatMap((job) => [job.uses, ...(job.steps ?? []).map((step) => step.uses)]).filter(Boolean);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^(\.\/|[\w.-]+\/[\w./-]+@[0-9a-f]{40}$)/);
});
