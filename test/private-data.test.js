// Looks for an email address, an AWS account number and an AWS key: in the files as they are now,
// and in every commit, because what was committed once stays readable. It does not check authors and commit messages: Git and
// Dependabot put addresses there.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 2 ** 28 });

const kinds = {
  'an email address': /[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}\b/i,
  'an account number': /(?<![\w.])(\d{12}|\d{4}-\d{4}-\d{4})(?!\w|\.\d)/,
  'an AWS key': /(?<![A-Z0-9])(AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/,
};
const found = (text) => Object.keys(kinds).filter((kind) => kinds[kind].test(text));

test('finds all three, and not what only looks similar', () => {
  // Put together here, so that this file does not contain them.
  const number = '1234'.repeat(3);
  assert.deepEqual(found(['someone', 'example.com'].join('@')), ['an email address']);
  assert.deepEqual(found(`arn:aws:iam::${number}:role/x`), ['an account number']);
  assert.deepEqual(found(`${number}.dkr.ecr.us-east-2.amazonaws.com/x`), ['an account number']);
  assert.deepEqual(found(`The account is ${number}.`), ['an account number']);
  assert.deepEqual(found(number.match(/..../g).join('-')), ['an account number']);
  assert.deepEqual(found(`AKIA${'A1B2'.repeat(4)}`), ['an AWS key']);
  assert.deepEqual(found(`yaml@2.9.1 x/y@${'0a'.repeat(20)} repo:o@\${Id}/r@\${Id}:ref ${number}5 a${number}`), []);
});

test('no private data in the files', () => {
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  assert.ok(files.length > 0);
  for (const file of files.filter((name) => existsSync(cwd + name))) {
    assert.deepEqual(found(`${file}\n${readFileSync(cwd + file, 'utf8')}`), [], file);
  }
});

test('no private data in the history', () => {
  assert.equal(git('rev-parse', '--is-shallow-repository').trim(), 'false', 'the history is incomplete');
  const commits = git('log', '-p', '--full-history', '--diff-merges=first-parent', '--no-ext-diff', '--format=%x00%h');
  for (const commit of commits.split('\0').slice(1)) {
    assert.deepEqual(found(commit), [], `commit ${commit.slice(0, commit.indexOf('\n'))}`);
  }
});
