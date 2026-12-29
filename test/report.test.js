// The report of scripts/releases.js on its own: what it shows, what it says when something is missing, and what it never shows.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { between, clean, percent, plain, publish, quantile, report, showBeside, stepsOf } from '../scripts/report.js';

const side = (ok, bad = 0) => ({ answers: { 200: ok, 503: bad, 429: 7 }, buckets: { 0.01: ok + bad, '+Inf': ok + bad } });
const sample = (at, weight, old, fresh) => ({ at, weight, numbers: { old: side(...old), ...(fresh && { new: side(...fresh) }) } });
const results = (errors, phase) => [
  { name: 'requests', phase: 'Successful', value: 55, limit: 20 }, { name: 'errors', phase, value: errors, limit: 0.05 }, { name: 'slowest', phase: 'Successful', value: 0.0095, limit: 0.5 },
];
const answers = { what: '', total: 1000, failed: 0, share: 0, limit: 0.01 };
const good = () => ({
  title: 'Good release', outcome: 'went through', isRight: true, reason: 'both times, Prometheus gave good answers', hash: 'new', answers,
  samples: [sample(0, 0, [1000]), sample(30_000, 10, [1140]), sample(150_000, 50, [1640], [55]), sample(270_000, 100, [1920], [335]), sample(300_000, 100, [1920], [475])],
  analyses: [{ step: 10, phase: 'Successful', results: results(0, 'Successful') }, { step: 50, phase: 'Successful', results: results(0, 'Successful') }],
});
const bad = () => ({
  title: 'Bad release', outcome: 'was stopped', isRight: true, reason: 'stopped after 10 percent: the share of errors was 100 %', hash: 'new', answers: { ...answers, what: 'outside the new version' },
  samples: [sample(0, 0, [1000]), sample(30_000, 10, [1140]), sample(150_000, 0, [1640], [0, 55]), sample(170_000, 0, [1730], [0, 55])],
  analyses: [{ step: 10, phase: 'Failed', results: results(1, 'Failed') }],
});
const incident = () => ({ steps: ['opening the tunnel', 'creating it', 'adding an entry', 'resolving it', 'reading it back'].map((name, index) => ({ name, text: `step ${index}` })) });
const write = (changes) => report({ version: 'a1'.repeat(20), before: 'b2'.repeat(20), releases: [good(), bad()], incident: incident(), problems: [], took: 600_000, restored: 'yes', ...changes });
const row = (text, start) => text.split('\n').filter((line) => line.startsWith(`| ${start} |`));

test('a good and a bad release: versions, steps, numbers of both sides, limits, decision and charts', () => {
  const text = write();
  assert.match(text, /^# Releases: green/);
  assert.match(text, /\| Before \| (b2){20} \|\n\| Released \| (a1){20} \|/);
  assert.deepEqual(row(text, '10 %').slice(0, 3), [
    '| 10 % | 0:30 | 2:00 | 55 / 500 | 0 % / 0 % | 10 ms / 10 ms |',
    '| 10 % | Requests to the new version | 55 | at least 20 | yes |',
    '| 10 % | Share of answers with 5xx | 0 % | at most 5 % | yes |',
  ]);
  assert.deepEqual(row(text, '100 %'), ['| 100 % | 4:30 | 0:30 | 140 / 0 | 0 % / - | 10 ms / - |']);
  assert.deepEqual(row(text, '10 %').at(-2), '| 10 % | Share of answers with 5xx | 100 % | at most 5 % | **no** (Failed) |');
  assert.deepEqual(row(text, '0 %, taken back'), ['| 0 %, taken back | 2:30 | 0:20 | 0 / 90 | - / 0 % | - / 10 ms |']);
  assert.match(text, /## 2\. Bad release: was stopped\n\n\*\*As it should be\.\*\* stopped after 10 percent/);
  assert.match(text, /Requests that failed outside the new version: 0 of 1000, so 0 %\. The limit is 1 %\./);
  assert.equal(text.match(/```mermaid\nxychart-beta\n/g).length, 4);
  // What the new version got in each part, and what the gateway was told to give it.
  assert.match(text, /x-axis "minutes since the start" \["0:30", "2:30", "4:30", "5:00"\]\n {2}y-axis "percent" 0 --> 100\n {2}bar \[0, 9\.9, 50, 100\]\n {2}line \[0, 10, 50, 100\]/);
  assert.match(text, /title "Share of errors"\n {2}x-axis .*\["2:30"\]\n.*\n {2}bar \[100\]\n {2}line \[0\]/);
});

test('it says what "lost" means, and how many there were', () => {
  const explained = /A 404 for the incident that this program had already read is "lost": a stored incident has disappeared, or the gateway itself answered 404\./;
  assert.match(write(), explained);
  assert.doesNotMatch(write(), /of them lost/);
  const one = good();
  one.answers = { ...answers, failed: 30, lost: 20, share: 0.03 };
  assert.match(write({ releases: [one], problems: ['x'] }), /Requests that failed: 30 of 1000, 20 of them lost, so 3 %\. The limit is 1 %\./);
});

test('a missing number is shown as missing, never as 0', () => {
  const one = good();
  delete one.samples[1].numbers;
  one.samples[3].weight = undefined;
  one.answers = { what: '', limit: 0.01 };
  one.analyses[1].results[1] = { name: 'errors', phase: 'Error', value: undefined, limit: 0.05 };
  const text = write({ releases: [one], problems: ['it broke'], version: undefined, restored: 'no', left: { isOut: false, serving: 'unknown' } });
  assert.match(text, /^# Releases: red\n\n- it broke/);
  assert.match(text, /\| Released \| missing \|/);
  assert.deepEqual(row(text, '10 %')[0], '| 10 % | 0:30 | 2:00 | missing / missing | missing / missing | missing / missing |');
  assert.match(text, /Requests that failed: missing of missing, so missing/);
  assert.match(text, /\| 50 % \| Share of answers with 5xx \| missing \| at most 5 % \| \*\*no\*\* \(Error\) \|/);
  assert.match(text, /2 of 4 measurements are missing/);
  assert.match(text, /perhaps still in the application.*nobody knows which version answers/);

  const nothing = write({ releases: [{ ...good(), analyses: [], samples: [{ at: 0 }], outcome: 'broken off', isRight: false, answers: undefined }], problems: ['x'] });
  assert.match(nothing, /Good release: broken off\n\n\*\*Not as it should be/);
  assert.match(nothing, /Questions to Prometheus: missing/);
  assert.match(nothing, /Share of the requests: missing\./);
  assert.match(write({ releases: [], problems: ['the hour is nearly over'], restored: 'unused' }), /- the hour is nearly over[^]*never used/);
  assert.match(write({ restored: 'no' }), /nobody knows which version answers/);
  for (const nobody of [undefined, Number.NaN, null]) assert.equal(percent(nobody), 'missing');
});

test('the incident: what each step did, which one failed, or that nobody checked it', () => {
  const head = '| Step | Result |\n| --- | --- |\n';
  assert.ok(write().includes(`## Incident: created, resolved and read back\n\n**As it should be.** All of it through the gateway, after the good release.\n\n${head}| opening the tunnel | step 0 |\n| creating it | step 1 |\n| adding an entry | step 2 |\n| resolving it | step 3 |\n| reading it back | step 4 |\n\n## 2. Bad release`));
  const failed = write({ incident: { steps: incident().steps.slice(0, 2), failed: 'adding an entry', reason: 'the answer was 503' }, problems: ['x'] });
  assert.ok(failed.includes(`## Incident: adding an entry failed\n\n**Not as it should be.** the answer was 503.\n\n${head}| opening the tunnel | step 0 |\n| creating it | step 1 |\n| adding an entry | **failed** |\n| resolving it | not tried |\n| reading it back | not tried |\n\n`));
  for (const releases of [[], [good()]]) {
    const never = write({ incident: undefined, releases, problems: ['x'] });
    assert.match(never, /## Incident: not checked\n\nNobody knows whether incidents work/);
    assert.doesNotMatch(never, /created, resolved|As it should be\.\*\* All/);
  }
});

test('both versions are the same: the report says so', () => {
  assert.match(write({ before: 'a1'.repeat(20) }), /Both are the same/);
  assert.doesNotMatch(write(), /Both are the same/);
});

test('private values and signs of Markdown disappear, wherever a text comes from the cluster', () => {
  const account = '1234'.repeat(3);
  const old = process.env.AWS_ACCOUNT_ID;
  process.env.AWS_ACCOUNT_ID = account;
  try {
    const database = ['notes:made-up', 'db.abc.us-east-2.rds.amazonaws.com:5432/notes'].join('@'); // together it would look like an email address
    const text = `pull ${account}.dkr.ecr.us-east-2.amazonaws.com/notes-api:x failed at postgres://${database} for arn:aws:iam::${account}:role/x\n::error::y | <img src=x> [a](http://x) \`code\` # z ${account.slice(0, 7)}`;
    const one = good();
    Object.assign(one, { reason: text, isRight: false });
    one.analyses[0].phase = text;
    one.analyses[0].results[0] = { name: text, phase: text, value: 1, limit: 2 };
    const { steps: [opened, created] } = incident();
    const strange = { steps: [opened, { ...created, text }], failed: 'adding an entry', reason: text };
    for (const shown of [clean(text), write({ releases: [one], problems: [text], version: text, before: text }), write({ incident: strange })]) {
      assert.doesNotMatch(shown, /1234|made-up|amazonaws|arn:|::|(?<!\\)<|(?<!\\)\[a|(?<!\\)`code/);
      assert.match(shown, /\(an address in AWS\)/);
    }
    // Cut anywhere, no part of the number is left.
    for (let length = 1; length < 200; length += 1) assert.doesNotMatch(clean(text, length), /1234/);
  } finally {
    if (old === undefined) delete process.env.AWS_ACCOUNT_ID; else process.env.AWS_ACCOUNT_ID = old;
  }
});

test('no address is left in the report, also of one that would be cut in the middle', () => {
  const name = 'https://A1B2C3.gr7.us-east-2.eks.amazonaws.com:443/api';
  for (const before of [150, 270, 290, 380, 395, 570, 590]) {
    const text = `${'y'.repeat(before)} ${name} dial tcp 203.0.113.7:443: i/o timeout, [2600:1f16::7]:443`;
    const shown = write({ problems: [text], releases: [{ ...good(), isRight: false, reason: text }] });
    assert.doesNotMatch(shown, /A1B2|gr7|203|113|1f16/, `${before}`);
    assert.doesNotMatch(plain(text), /A1B2|gr7|203|113|1f16/, `${before}`);
  }
  assert.equal(plain('x'.repeat(900), 800).length, 800);
  // Also the name of a role, which follows the number of the account.
  assert.equal(plain('refused for arn:aws:sts::***:assumed-role/some-role/name today'), 'refused for (an address in AWS) today');
  assert.match(write({ took: 9 * 60_000 }), /took 9:00 minutes/);
});

test('nothing after the ? of a signed link to AWS is in the report', () => {
  const link = 'https://bucket.s3.us-east-2.amazonaws.com/layer?X-Amz-Security-Token=made-up-one&X-Amz-Credential=made-up-two&X-Amz-Signature=made-up-three';
  const text = `Get "${link}": i/o timeout`;
  assert.equal(plain(text), 'Get "(an address)": i/o timeout');
  assert.match(clean(text), /an address.*i\/o timeout/);
  for (const shown of [clean(text), write({ problems: [text], releases: [{ ...good(), isRight: false, reason: text }] })]) assert.doesNotMatch(shown, /made-|amz/i);
  for (let length = 1; length < text.length; length += 1) assert.doesNotMatch(plain(text, length) + clean(text.slice(0, length)), /made-/, `${length}`);
});

test('a number that is just over the limit does not look like the limit', () => {
  assert.deepEqual([0.0504, 0.05, 0.050004, 0.051, 0.0496, 1].map((value) => showBeside('errors', value, 0.05)), ['5.04 %', '5 %', '5.0004 %', '5.1 %', '4.96 %', '100 %']);
  assert.deepEqual([0.5004, 0.5, 0.51, 0.0095].map((value) => showBeside('slowest', value, 0.5)), ['500.4 ms', '500 ms', '510 ms', '10 ms']);
  assert.equal(showBeside('errors', undefined, 0.05), 'missing');
  const one = good();
  one.analyses[0].results = results(0.0504, 'Failed');
  one.answers = { ...answers, failed: 1004, total: 100_000, share: 0.01004 };
  const text = write({ releases: [one], problems: ['x'] });
  assert.match(text, /\| 5\.04 % \| at most 5 % \| \*\*no\*\*/);
  assert.match(text, /so 1\.004 %\. The limit is 1 %/);
});

test('if the wrong setting is not taken back, the report says what a client sees, and what ends it', () => {
  const line = (isOut, serving) => /^The wrong setting: .*$/m.exec(write({ problems: ['x'], restored: 'no', left: { isOut, serving } }))[0];
  assert.match(line(false, 'old'), /perhaps still in the application in Argo CD.*the old version gets all requests.*down ends it/);
  assert.match(line(false, 'part'), /a part of the requests.*503/);
  assert.match(line(true, 'bad'), /no longer in the application in Argo CD, but the app was not healthy in time.*the bad version gets all requests, so every request gets a 503/);
  assert.match(line(true, 'unknown'), /nobody knows which version answers/);
  assert.match(line(true, 'old'), /no longer in the application.*the old version gets all requests/);
});

test('the report stays far below the limit of GitHub, 1 MiB, also after the longest release', () => {
  const long = { ...good(), reason: '|'.repeat(5000), samples: Array.from({ length: 120 }, (_, index) => sample(index * 10_000, index % 2 ? 10 : 50, [index * 40], [index * 5, index])) };
  const text = write({ releases: [long, long], problems: ['<'.repeat(5000)] });
  assert.ok(Buffer.byteLength(text) < 100_000, `${Buffer.byteLength(text)}`);
  for (const [, list] of text.matchAll(/ {2}bar \[(.*)\]/g)) assert.ok(list.split(',').length <= 25);
});

test('the page and the file get the same text, and without the file the page still does', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'platform-gitops-report-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const logs = [];
  const env = { GITHUB_STEP_SUMMARY: join(folder, 'page'), REPORT_FILE: join(folder, 'report.md') };
  const read = (name) => readFileSync(join(folder, name), 'utf8');
  publish('# Something the AI wrote\n', { env, log: (line) => logs.push(line) });
  assert.deepEqual([read('page'), read('report.md'), logs], ['# Something the AI wrote\n', '# Something the AI wrote\n', []], 'and nothing in the log');
  for (const REPORT_FILE of [join(folder, 'missing', 'report.md'), undefined]) publish('second\n', { env: { ...env, REPORT_FILE }, log: (line) => logs.push(line) });
  assert.equal(read('page'), '# Something the AI wrote\nsecond\nsecond\n');
  assert.equal(logs.length, 2);
  for (const line of logs) assert.match(line, /^The report is not saved as a file: (?!.*second)/);
  assert.deepEqual(readdirSync(folder).sort(), ['page', 'report.md']);
  // If the page refuses, the script says so, and the file is there all the same.
  assert.throws(() => publish('third\n', { env: { ...env, GITHUB_STEP_SUMMARY: folder } }));
  assert.equal(read('report.md'), 'third\n');
  // All three scripts use it, and none writes a report in another way.
  for (const name of ['releases', 'blue-green', 'drills']) {
    const script = readFileSync(new URL(`../scripts/${name}.js`, import.meta.url), 'utf8');
    assert.match(script, /write: publish\b/, name);
    assert.doesNotMatch(script, /(?:write|append)FileSync|GITHUB_STEP_SUMMARY/, name);
  }
});

test('the numbers of a step belong to it alone, and are worked out like in Prometheus', () => {
  const [one] = [good()];
  assert.deepEqual(stepsOf(one).map(({ weight, from, to }) => [weight, from.at, to.at]), [[0, 0, 30_000], [10, 30_000, 150_000], [50, 150_000, 270_000], [100, 270_000, 300_000]]);
  const { requests, errors, share } = between(sample(0, 0, [100, 5]), sample(1, 0, [190, 15]), (each) => each === 'old');
  assert.deepEqual([requests, errors, share], [100, 10, 0.1]);
  assert.equal(between({}, sample(0, 0, [1]), () => true), undefined);
  // The same as in test/analysis.test.js, where the real Prometheus gave these answers.
  assert.equal(quantile({ '+Inf': 50, 0.005: 45, 0.5: 45, 1: 50 }), 0.75);
  assert.equal(Math.round(quantile({ 0.005: 55, 0.5: 55, 1: 55, '+Inf': 55 }) * 1e5), 475);
  assert.equal(quantile({ 0.005: 0, 10: 1, '+Inf': 50 }), 10, 'nobody knows more than that it is slower');
  for (const none of [{}, { '+Inf': 0 }, { 1: 5 }]) assert.equal(quantile(none), undefined);
});
