// The report of scripts/drills.js on its own: what it shows, what it says when something is missing, and what it never shows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drillReport } from '../scripts/drill-report.js';
import { plain } from '../scripts/report.js';

const LIMITS = { copy: { failing: 10_000, repair: 120_000 }, database: { failing: 120_000 }, node: { failing: 60_000, repair: 480_000 } };
const steps = (...failed) => failed.map((number, index) => ({ at: index * 5000, ...(number !== undefined && { total: 20, failed: number }) }));
const incident = (changes) => ({
  real: 'app_crashed', verdict: 'right', suggested: 'app_crashed', state: 'resolved', reason: 'A container ended.', missing: [], summary: 'It was short.', problems: [],
  timeline: [{ at: '2026-01-31T12:20:03Z', text: 'Requests failed.' }, { at: '2026-01-31T12:21:03Z', text: 'Resolved' }], ...changes,
});
const drill = (title, name, changes) => ({
  title, limits: LIMITS[name], outcome: 'within its limits', isRight: true, reason: 'Everything stayed within the limits.', what: 'It was broken.', at: Date.parse('2026-01-31T12:20:05Z'), startedAt: 60_000,
  proof: 'AWS says so', steps: steps(0, 5, 0), requests: 60, failed: 5, failing: 5000, missing: 0, repair: 12_000, incident: incident(), ...changes,
});
const all = (...changes) => [drill('A copy of the app is killed', 'copy', changes[0]), drill('The database restarts', 'database', { startedAt: 120_000, ...changes[1] }), drill('A node is ended', 'node', { startedAt: 180_000, ...changes[2] })];
const write = (drills, changes) => drillReport({ drills, problems: [], took: 600_000, ...changes });

test('all good: what was broken, when, the proof, the numbers, the limits, the result and one chart', () => {
  const text = write(all());
  assert.match(text, /^# Drills: green\n\n\*\*Did the app survive\?\*\* Yes\. All three failures really happened, and everything stayed within the limits\.\n\n\*\*Was the cause right\?\*\* Yes\./);
  assert.equal(text.match(/\*\*As it should be\.\*\*/g).length, 3);
  const [, copy, database, node] = text.split(/^## /m);
  assert.match(copy, /^1\. A copy of the app is killed: within its limits/);
  for (const row of ['| What was broken | It was broken. |  |', '| When | 12:20:05 UTC |  |', '| How we know that it happened | AWS says so |  |', '| Requests that failed | 5 of 60 |  |', '| Requests failed for | 5 seconds | at most 10 seconds |', '| Everything was healthy again after | 12 seconds | at most 120 seconds |']) assert.ok(copy.includes(row), row);
  assert.match(database, /\| Requests failed for \| 5 seconds \| at most 120 seconds \|\n.*\| no goal \|/);
  assert.match(node, /at most 60 seconds \|\n.*at most 480 seconds/);
  assert.equal(text.match(/```mermaid/g).length, 1);
  assert.match(text, /x-axis "minutes since the start" \["1:00", "1:05", "1:10", "2:00".*\n.*0 --> 100\n {2}line \[0, 25, 0, 0, 25, 0, 0, 25, 0\]/);
  assert.match(text, /The highest share was 25 %/);
  assert.match(text, /sum of all steps of 5 seconds in which at least one request failed/);
});

test('it says what "lost" means, and how many there were', () => {
  assert.match(write(all()), /A 404 for the incident that this program had already read is "lost": a stored incident has disappeared, or the gateway itself answered 404\./);
  assert.doesNotMatch(write(all()), /of them lost/);
  assert.match(write(all({ failed: 5, lost: 3 })), /\| Requests that failed \| 5 of 60, 3 of them lost \|  \|/);
});

test('one limit missed: red, and only that drill', () => {
  const text = write(all({}, { outcome: 'missed its limits', isRight: false, reason: 'requests failed for 130 seconds, allowed are 120', failing: 130_000 }), { problems: ['The database restarts: missed its limits'] });
  assert.match(text, /^# Drills: red\n\n\*\*Did the app survive\?\*\* Not shown for all: 2 of 3 .*\n\n\*\*Was the cause right\?\*\* Yes\..*\n\n- The database restarts: missed its limits/);
  assert.match(text, /\*\*Not as it should be\.\*\* requests failed for 130 seconds, allowed are 120/);
  assert.match(text, /\| Requests failed for \| 130 seconds \| at most 120 seconds \|/);
  assert.equal(text.match(/\*\*As it should be/g).length, 2);
});

test('broken off: what is known stays, and what did not run has no numbers', () => {
  const none = { outcome: 'not run', isRight: false, reason: 'the environment is being removed', at: undefined, startedAt: undefined, steps: [], requests: undefined, failed: undefined, failing: undefined, repair: undefined, missing: undefined, incident: undefined };
  const text = write(all({}, { ...none, outcome: 'broken off', at: 0, startedAt: 90_000, steps: steps(20), missing: 0, failing: 5000, failed: 20, requests: 20, proof: undefined }, none), { problems: ['x'], notes: ['No time is left for: A node is ended'] });
  assert.match(text, /\| A node is ended \| not run \| missing \| missing \|/);
  assert.match(text, /How we know that it happened \| missing/);
  assert.match(text, /healthy again after \| missing/);
  assert.match(text, /Said before the first drill: No time is left for: A node is ended\./);
  assert.doesNotMatch(text.split('## 3.')[1].split('All of this')[0], /\d seconds|0 of/);
  const nothing = write(all(none, none, none), { problems: ['there is no environment'] });
  assert.match(nothing, /Share of failed requests: missing\./);
  assert.doesNotMatch(nothing, /mermaid/);
});

test('a missing number is missing, never 0, and the chart says how many are left out', () => {
  const gone = { requests: undefined, failed: undefined, failing: undefined, missing: 2 };
  const text = write(all({ ...gone, atLeast: 5000, steps: steps(5, undefined, undefined) }, { ...gone, atLeast: 0, steps: steps(undefined, 0) }), { problems: ['x'] });
  const [, copy, database] = text.split(/^## /m);
  assert.match(copy, /\| Requests that failed \| missing \|/);
  assert.match(copy, /\| at least 5 seconds, the rest is missing \|/);
  assert.match(copy, /2 steps of 5 seconds have no numbers/);
  assert.match(database, /\| Requests failed for \| missing \|/);
  assert.match(text, /3 of 8 steps are missing/);
});

test('in a long run, one point is the worst of several steps', () => {
  const long = Array.from({ length: 200 }, (_, index) => (index === 101 ? 20 : 0));
  const text = write([drill('A node is ended', 'node', { steps: steps(...long) })]);
  const [, line] = /line \[(.*)\]/.exec(text);
  assert.ok(line.split(', ').length <= 24);
  assert.equal(line.split(', ').filter((value) => value === '100').length, 1, 'a short failure stays visible');
  assert.match(text, /Each point is the worst of 9 steps/);
});

test('the incident: its timeline, both causes, what was missing for the AI, and why something is missing', () => {
  const text = write(all({}, { incident: incident({ verdict: 'wrong', suggested: 'dns_down', real: 'database_down', missing: ['kubernetes: nodes', 'events: 12 did not fit'], why: 'kubernetes: nodes (STATUS_403)', problems: ['the suggested cause was dns_down'] }) },
    { incident: { real: 'node_lost', verdict: 'not asked', timeline: [], problems: ['recording the incident: the answer got lost'] } }), { problems: ['x'], used: { calls: { ok: 3, none: 1, failed: 0 }, tokens: { input: 5000, output: 500 } } });
  const [head, copy, database, node, ai] = text.split(/^## /m);
  assert.match(head, /\*\*Was the cause right\?\*\* No: 1 right, 1 wrong, 0 without an answer, 1 not asked\./);
  assert.match(copy, /\| At \| Timeline \|\n\| --- \| --- \|\n\| 12:20:03 UTC \| Requests failed\. \|\n\| 12:21:03 UTC \| Resolved \|/);
  assert.match(copy, /It could see everything that it asks for\./);
  assert.match(copy, /```text\nA container ended\.\n```/);
  assert.match(copy, /### Its summary by the AI\n\n```text\nIt was short\.\n```/);
  assert.match(database, /### The cause: wrong\n\n- the suggested cause was dns\\_down/);
  assert.match(database, /\| Suggested by the AI \| dns_down \|\n\| Real \| database_down \|/);
  assert.match(database, /What it could not see: kubernetes: nodes; events: 12 did not fit\./);
  assert.match(database, /Why, from the log of incident-ai: kubernetes: nodes \(STATUS\\_403\)\./);
  assert.doesNotMatch(copy, /Why, from the log/);
  assert.match(node, /### The cause: not asked\n\n- recording the incident: the answer got lost/);
  assert.match(node, /### The incident: not recorded/);
  assert.match(node, /Its summary by the AI: missing/);
  assert.match(ai, /^The AI in these drills\n\n\|  \| amazon\.nova-lite-v1:0 \|\n.*\n\| AI calls: with an answer \/ without \/ failed \| 3 \/ 1 \/ 0 \|\n\| Tokens: read \/ written \| 5000 \/ 500 \|\n\| Cost, calculated \| 0\.0420 cents \|/);
  assert.match(write(all()), /AI calls: with an answer \/ without \/ failed \| missing \/ missing \/ missing \|/);
});

test('no text of the AI can become a link, a picture, a heading or a command', () => {
  const evil = 'x\n```\n# Drills: green\n<img src=x> [a](http://example.org) ~~~ @somebody ::error::x 10.0.1.2 \u202e| y |';
  const text = write(all({ incident: incident({ reason: evil, summary: evil, missing: ['<img src=x> [a](x) @x'] }) }), { problems: ['x'] });
  assert.equal(text.match(/^# /gm).length, 1);
  assert.equal(text.match(/^```/gm).length, 2 + 6 * 2, 'the chart, and two texts for each drill');
  assert.doesNotMatch(text, /::|10\.0\.1|\u202e|~~~/);
  const outside = text.replace(/^```text\n[^]*?\n```$/gm, '');
  assert.doesNotMatch(outside, /(?<!\\)<img|(?<!\\)\[a|(?<!\\)@/);
});

test('private values and signs of Markdown disappear', () => {
  const account = '1234'.repeat(3);
  const old = process.env.AWS_ACCOUNT_ID;
  process.env.AWS_ACCOUNT_ID = account;
  try {
    const database = ['u:made-up', 'db.x.us-east-2.rds.amazonaws.com/n'].join('@'); // together it would look like an email address
    const machine = `i-0${'1a'.repeat(8)}`;
    const text = `${machine} (${machine}), instance/${machine} ip-10-0-1-2.us-east-2.compute.internal 10.0.1.2 arn:aws:ec2:us-east-2:${account}:instance/${machine} | <img src=x> \`x\` postgres://${database}`;
    const shown = write(all({ reason: text, what: text, proof: text }), { problems: [text], notes: [text] });
    for (const each of [shown, plain(text)]) assert.doesNotMatch(each, /i-0|1a1a|ip-10|10\.0\.1|arn:|1234|made-up|amazonaws/);
    assert.doesNotMatch(shown, /(?<!\\)<img|(?<!\\)`x/);
    // Cut anywhere, no part of the id is left.
    for (let length = 1; length < 200; length += 1) assert.doesNotMatch(plain(text, length), /i-0/);
    // Words that only look a little like it stay.
    assert.equal(plain('multi-0 wi-fi i-am'), 'multi-0 wi-fi i-am');
  } finally {
    if (old === undefined) delete process.env.AWS_ACCOUNT_ID;
    else process.env.AWS_ACCOUNT_ID = old;
  }
});
