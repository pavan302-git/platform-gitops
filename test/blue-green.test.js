// Runs scripts/blue-green.js against a pretend cluster, in which Argo CD, Argo Rollouts, Prometheus and the AI do what a test says.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { answersOf, causeIn, createBlueGreen, NEEDS, placeOf, QUERY, readNumbers, UNTIL, WRONG_MODEL } from '../scripts/blue-green.js';
import { costOf, quote, usageOf } from '../scripts/blue-green-report.js';
import { render } from '../scripts/charts.js';
import { MODEL, read, settingsFor } from '../scripts/check-charts.js';
import { RESERVED } from '../scripts/releases.js';

const MINUTE = 60_000;
const START = Date.parse('2026-01-31T12:35:00Z');
const TAG = 'c3'.repeat(20);
const BEFORE = 'd4'.repeat(20);
const IMAGE = 'ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/incident-ai';
const GREEN = { sync: { status: 'Synced' }, health: { status: 'Healthy' }, operationState: { phase: 'Succeeded' } };
const applications = render('applications', settingsFor('applications'));
const program = render('incident-ai', settingsFor('incident-ai'), ['--show-only', 'templates/load.yaml']);
const { strategy: { blueGreen: STRATEGY } } = read(render('incident-ai', settingsFor('incident-ai'))).find(({ kind }) => kind === 'Rollout').spec;

// ai: what the AI does from second to second: true if it answers. summary: changes what the service answers to the first question.
// good, bad: how each release behaves. check: replaces what the program of the check wrote, phase: how the check ended. goes: what Argo Rollouts
//   does, whatever the check says. ready: whether the new version starts. loses: how many requests are lost at the switch. leaks: how many
//   requests of the load program reach the new version before the switch. image: another one.
// loseAs: what the load program calls a lost request.
// errors: the lines in the log of incident-ai after a failed summary, by version. gone: the pod of the check is removed, as at its time limit.
// loadRestarts: when the load program starts again, and forgets everything. marked: the mark is there already. lostMark: it is made, but the first answer gets lost.
// broken: which questions of the script get no answer, and from when to when, in milliseconds. loadStops: from when to when the load program does not run.
function pretend({
  ai = () => true, summary = (right) => right, good = {}, bad = {}, broken = [], states = () => GREEN, expires = 40 * MINUTE, versions = () => ({ version: TAG, before: BEFORE }), restores = true, loadStops = [], text = 'The shop was slow, and a report was the reason.', prometheus = (all) => all, tunnel, start = {},
  errors = { first: 'ai error: AccessDeniedException', good: 'ai error: ThrottlingException', bad: 'ai error: ValidationException' }, loadRestarts, marked = false, lostMark = false, loseAs = 'none',
} = {}) {
  const behaviour = { first: {}, good, bad };
  const world = { time: 0, applied: [], asked: [], logs: [], text: undefined, open: 0, requests: [], load: false, deleted: false, marked };
  const numbers = { first: { answers: { 200: 0, 404: 0, 503: 0 }, calls: { ok: 0, no_summary: 0, unavailable: 0 }, tokens: { input: 0, output: 0 } } };
  const count = (hash, status) => { numbers[hash].answers[status] = (numbers[hash].answers[status] ?? 0) + 1; };
  let load = {};
  let loadStarted = 'first';
  const failed = new Set(); // the versions that gave an error
  const runs = {};
  const logs = {};
  const ends = {}; // when the pods of a version are gone
  let app = { hash: 'first', stable: 'first', active: 'first', phase: 'Healthy', generation: 1, seen: 1, model: MODEL, ...start };
  // Asks a version for a summary, like the service itself.
  const summarize = (hash) => {
    const works = hash !== 'bad' && ai(world.time);
    count(hash, works ? 200 : 503);
    numbers[hash].calls[works ? 'ok' : 'unavailable'] += 1;
    if (!works) failed.add(hash);
    if (works) { numbers[hash].tokens.input += 400; numbers[hash].tokens.output += 100; }
    return works;
  };
  const check = () => {
    const { hash } = app;
    const { check: written, phase, jobs = 1, goes } = behaviour[hash];
    const works = summarize(hash);
    const ended = phase ?? (works ? 'Successful' : 'Failed');
    runs[hash] = { status: { phase: ended, metricResults: [{ name: 'one-summary', measurements: Array.from({ length: jobs }, (_, index) => ({ phase: ended, metadata: { 'job-name': `job-${hash}-${index + 1}`, 'job-namespace': 'incident-ai' } })) }] } };
    logs[`job-${hash}-${jobs}`] = written ?? `${JSON.stringify(works ? { isGood: true, status: 200 } : { isGood: false, status: 503, error: 'ai_unavailable' })}\n`;
    if (goes === 'hangs') return;
    if (goes === 'through' || ended === 'Successful') {
      for (let number = 0; number < (behaviour[hash].loses ?? 0); number += 1) { load[loseAs] = (load[loseAs] ?? 0) + 1; if (/_/.test(loseAs)) failed.add(app.stable); }
      ends[app.stable] = world.time + STRATEGY.scaleDownDelaySeconds * 1000 + 6000;
      ends[hash] = undefined;
      Object.assign(app, { active: hash, stable: hash, phase: 'Healthy' });
    } else {
      ends[hash] = world.time + STRATEGY.abortScaleDownDelaySeconds * 1000 + 6000;
      Object.assign(app, { phase: 'Degraded', abort: true, message: 'RolloutAborted: the analysis failed' });
    }
  };
  function tick() {
    world.time += 1000;
    if (world.time === loadRestarts) { load = {}; loadStarted = 'second'; }
    if (world.load && !(world.time >= loadStops[0] && world.time < loadStops[1])) {
      const leaks = app.hash !== app.active && numbers[app.hash] && (behaviour[app.hash].leaks ?? 0) > (numbers[app.hash].answers[404] ?? 0);
      count(leaks ? app.hash : app.active, 404);
      load.right = (load.right ?? 0) + 1;
    }
    if (app.next && world.time >= app.next.at) {
      const { what } = app.next;
      delete app.next;
      app.seen = app.generation;
      if (what === 'start') {
        const { ready = true } = behaviour[app.hash];
        numbers[app.hash] ??= structuredClone({ answers: {}, calls: { ok: 0, no_summary: 0, unavailable: 0 }, tokens: { input: 0, output: 0 } });
        if (ready) Object.assign(app, { phase: 'Progressing', next: { at: world.time + 25_000, what: 'check' } });
        else Object.assign(app, { phase: 'Degraded', abort: true, message: 'RolloutAborted: Rollout "incident-ai" has timed out progressing' });
      } else check();
    }
  }
  const release = ({ valuesObject }) => {
    const hash = valuesObject.model ? 'bad' : 'good';
    const back = hash === app.stable;
    app = { ...app, hash, generation: app.generation + 1, image: behaviour[hash].image ?? `${IMAGE}:${valuesObject.version ?? TAG}`, model: valuesObject.model ?? MODEL, abort: false, message: '' };
    // What still runs gets all requests at once, without a check.
    if (back || app.stable === 'bad') Object.assign(app, restores ? { seen: app.generation, active: hash, stable: hash, phase: 'Healthy' } : { phase: 'Progressing' });
    else if (states(world, hash).operationState?.phase === 'Succeeded') app.next = { at: world.time + 10_000, what: 'start' };
  };
  const kubectl = (args, { input, timeout } = {}) => {
    const command = args.join(' ');
    world.asked.push(command);
    assert.ok(timeout >= 1000 && timeout <= 30_000);
    if (broken.some(([part, from = 0, to = Infinity]) => command.includes(part) && world.time >= from && world.time < to)) throw new Error('could not check: kubectl: no route to host');
    if (args[0] === 'apply' && args.includes('--namespace')) {
      assert.equal(command, 'apply --server-side --force-conflicts --namespace incident-ai --filename -');
      const [deployment, ...others] = read(input);
      assert.deepEqual([deployment.kind, deployment.metadata.name, others.length], ['Deployment', 'load', 0]);
      world.load = true;
      return '';
    }
    if (args[0] === 'apply') {
      const application = JSON.parse(input);
      assert.deepEqual([application.kind, application.metadata.name], ['Application', 'incident-ai']);
      world.applied.push(application.spec.source.helm.valuesObject);
      release(application.spec.source.helm);
      return '';
    }
    if (args[1] === 'configmap' && args[0] === 'delete') {
      assert.equal(command, 'delete configmap releases-over --namespace notes-api --ignore-not-found');
      assert.deepEqual([world.applied, world.requests, world.load], [[], [], false], 'before the first change');
      world.marked = false;
      return '';
    }
    if (args[0] === 'delete') {
      assert.equal(command, 'delete deployment load --namespace incident-ai --ignore-not-found --wait=false');
      Object.assign(world, { load: false, deleted: true });
      return '';
    }
    if (args[0] === 'create') {
      assert.equal(command, 'create configmap releases-over --namespace notes-api');
      if (world.marked) throw new Error('could not check: kubectl create: configmaps "releases-over" already exists');
      assert.equal(world.load, false, 'first everything must be over');
      world.marked = true;
      if (lostMark) throw new Error('could not check: kubectl: no route to host');
      return '';
    }
    if (command.startsWith('logs deployment/load --namespace incident-ai ')) return `${JSON.stringify({ started: loadStarted, answers: load })}\n`;
    if (args[1] === '--selector') {
      const version = /^logs --selector (?:app\.kubernetes\.io\/name=incident-ai|rollouts-pod-template-hash=(\w+)) --namespace incident-ai --container incident-ai --tail 50$/.exec(command);
      const [, hash = 'first'] = version;
      if (ends[hash] !== undefined && world.time >= ends[hash]) return '';
      return `incident-ai listens. Something private\n${failed.has(hash) ? `${errors[hash]}\n` : ''}`;
    }
    if (args[0] === 'logs' && behaviour[/^job\/job-(\w+)-/.exec(args[1])?.[1]]?.gone) throw new Error('could not check: kubectl logs: timed out waiting for the condition');
    if (args[0] === 'logs') return logs[args[1].replace('job/', '')] ?? assert.fail(command);
    if (args[1] === '--raw') {
      assert.equal(decodeURIComponent(args[2].split('?query=')[1]), QUERY);
      const result = Object.entries(prometheus(structuredClone(numbers))).flatMap(([hash, { answers, calls, tokens }]) => [['status', answers], ['result', calls], ['kind', tokens]]
        .flatMap(([label, values]) => Object.entries(values).map(([key, value]) => ({ metric: { pod_template_hash: hash, [label]: key }, value: [0, String(value)] }))));
      return JSON.stringify({ status: 'success', data: { result } });
    }
    const [, kind] = args;
    if (kind === 'rollouts.argoproj.io') {
      return JSON.stringify({
        metadata: { generation: app.generation },
        spec: { template: { spec: { containers: [{ image: app.image, env: [{ name: 'AI_MODEL', value: app.model }] }] } } },
        status: { observedGeneration: String(app.seen), currentPodHash: app.seen === app.generation ? app.hash : app.stable, stableRS: app.stable, abort: app.abort, phase: app.phase, message: app.message, blueGreen: { activeSelector: app.active, previewSelector: app.hash } },
      });
    }
    const hash = /rollouts-pod-template-hash=(\w+)/.exec(command)?.[1];
    if (kind === 'analysisruns.argoproj.io') return JSON.stringify({ items: runs[hash] ? [runs[hash]] : [] });
    const job = /batch\.kubernetes\.io\/job-name=job-(\w+)-/.exec(command)?.[1];
    if (job) return JSON.stringify({ items: behaviour[job].gone ? [] : [{}] });
    if (kind === 'pods') return JSON.stringify({ items: ends[hash] !== undefined && world.time >= ends[hash] ? [] : [{}, {}] });
    assert.equal(command, 'get applications.argoproj.io incident-ai --namespace argocd --output json');
    const status = states(world, app.hash);
    return JSON.stringify({ status: { ...status, operationState: { ...status.operationState, startedAt: `after change ${world.applied.length}` } } });
  };
  kubectl.tunnel = () => {
    if (tunnel) throw tunnel;
    world.open += 1;
    return { problem: () => undefined, complaint: () => '', close: async () => { world.open -= 1; } };
  };
  const send = async (method, path, { body, timeout } = {}) => {
    assert.equal(world.open, 1, 'only through the tunnel');
    if (path === '/') return { status: 404, text: '' };
    const sent = body && JSON.parse(body);
    world.requests.push({ call: `${method} ${path}`, sent });
    if (path === '/incidents') return { status: 201, text: '{"id":7}' };
    if (path.startsWith('/incidents/7/')) return { status: path.endsWith('/resolve') ? 200 : 201, text: '{"id":7}' };
    assert.equal(`${method} ${path}`, 'POST /summaries');
    assert.ok(timeout >= 14_000, 'a summary can take 14 seconds');
    assert.equal(app.active, 'first');
    const works = summarize('first');
    const answer = summary(works ? { status: 200, body: { incidentId: sent.incidentId, summary: text, model: MODEL } } : { status: 503, body: { error: 'ai_unavailable' } });
    return { status: answer.status, text: answer.text ?? JSON.stringify(answer.body) };
  };
  const { run } = createBlueGreen({
    send, timer: () => new Promise(() => {}), account: 'ACCOUNT', kubectl, expiresAt: expires === null ? undefined : new Date(START + expires).toISOString().replace('.000Z', 'Z'),
    aws: () => ({ DBInstances: [{ Endpoint: { Address: 'DATABASE' }, MasterUserSecret: { SecretArn: 'arn:aws:secretsmanager:us-east-2:ACCOUNT:secret:rds!db-some-id-AbC123' } }] }),
    renderChart: (chart, settings, more) => {
      if (chart === 'incident-ai') { assert.deepEqual([settings, more], [{ registry: IMAGE, load: 'on' }, ['--show-only', 'templates/load.yaml']]); return program; }
      const { 'incidentAi.model': model } = settings;
      return model ? applications.replace(/^( +)registry: REGISTRY\/incident-ai$/m, (line, space) => `${line}\n${space}model: ${JSON.stringify(model)}`) : applications;
    },
    versions, write: (written) => { world.text = written; },
    clock: () => world.time, now: () => START + world.time, sleep: async (time) => { for (let done = 0; done < time; done += 1000) tick(); }, log: (line) => world.logs.push(line),
  });
  return { run, world, app: () => app };
}

const red = async (options, expected) => {
  const { run, world, app } = pretend(options);
  await assert.rejects(run(), (error) => {
    assert.match(error.message, expected);
    assert.match(error.message, /The environment stays until its hour is over/);
    return true;
  });
  assert.match(world.text, /^# Blue\/green: red/, 'the report also appears');
  assert.match(world.text.replaceAll('\\', ''), expected, 'with the reason');
  assert.ok(world.time <= UNTIL.end, `${world.time}`);
  assert.deepEqual([world.open, world.load], [0, false], 'nothing of it runs any more');
  assert.equal(world.marked, true, 'the drills do not wait for a green end');
  return { ...world, app: app() };
};
const RIGHT = { registry: 'REGISTRY/incident-ai' };
const WRONG = { ...RIGHT, model: WRONG_MODEL };

test('green: a real summary, the good version is switched without a lost request, and the bad one never gets one', async () => {
  const { run, world, app } = pretend();
  await run();
  assert.deepEqual(world.applied, [RIGHT, WRONG, RIGHT]);
  assert.deepEqual([app().active, app().stable, app().model], ['good', 'good', MODEL], 'the good setting is back');
  assert.match(world.text, /^# Blue\/green: green/);
  assert.match(world.text, /## A real summary: written/);
  assert.match(world.text, /```text\nThe shop was slow, and a report was the reason\.\n```/);
  assert.match(world.text, /## 1\. Good release: was switched\n\n\*\*As it should be/);
  assert.match(world.text, /## 2\. Bad release: was stopped\n\n\*\*As it should be/);
  assert.equal(world.text.match(/\| Requests that were lost \| 0 of \d+, in \d+ seconds \|/g).length, 2);
  assert.match(world.text, /\| Requests that the bad version got \| 1, of which the check made 1 \|/);
  assert.match(world.text, /\| Answer to the check of the new version \| 503 ai\\_unavailable \|/);
  // The first summary, the check of the good version, and the one of the bad version.
  assert.match(world.text, /\| AI calls: with a summary \/ without \/ failed \| 2 \/ 0 \/ 1 \|/);
  assert.match(world.text, /\| Tokens: read \/ written \| 800 \/ 200 \|/);
  assert.match(world.text, /\| Cost, calculated \| 0\.0096 cents \|/);
  assert.match(world.text, /The wrong model: taken back, and incident-ai is healthy/);
  assert.doesNotMatch(world.text, /Both are the same image/);
  assert.ok(world.time > 3 * MINUTE && world.time < 7 * MINUTE, `${world.time}`);
  assert.deepEqual([world.deleted, world.load, world.open, world.marked], [true, false, 0, true]);
  assert.ok(world.asked.every((command) => /^(get|logs|apply|delete|create) /.test(command) && !/secret/i.test(command)));
});

test('the reason of a failed summary comes from the log, and only as one of its three fixed forms', async () => {
  const first = await red({ ai: () => false }, /the answer was 503 ai_unavailable, not 200\. The log of incident-ai says: ai error: AccessDeniedException/);
  const later = await red({ ai: (time) => time < 10_000 }, /its answer was 503 ai_unavailable\. The log of incident-ai says: ai error: ThrottlingException/);
  // It read the log of the new version while its copies still existed.
  assert.ok(later.asked.some((command) => command.startsWith('logs --selector rollouts-pod-template-hash=good ')));
  assert.doesNotMatch(first.text + first.logs.join() + later.text + later.logs.join(), /Something private/);
  // The planned bad release: shown, whatever the name is, and green all the same.
  for (const [line, shown] of [['ai error: ValidationException', 'says: ai error: ValidationException'], ['ai error: SomethingNew', 'says: ai error: SomethingNew'], ['x', 'names no cause']]) {
    const { run, world } = pretend({ errors: { bad: line } });
    await run();
    assert.match(world.text, new RegExp(`never got another request\\. The log of incident-ai ${shown}`));
  }
  const { run, world } = pretend({ broken: [['logs --selector']] });
  await run();
  assert.match(world.text, /The log of incident-ai could not be read/);
  await red({ ai: () => false, broken: [['logs --selector']] }, /the answer was 503 ai_unavailable, not 200\. The log of incident-ai could not be read/);
  // Nobody asked incident-ai, so its log says nothing about it.
  const tunnel = await red({ tunnel: new Error('no route') }, /no tunnel to the gateway/);
  assert.ok(!tunnel.asked.some((command) => command.startsWith('logs --selector')));
});

test('no other line of the log gets through', () => {
  const nothing = 'The log of incident-ai names no cause';
  for (const line of [
    'ai error: two words', 'ai error: ', 'ai error: a-b', `ai error: ${'x'.repeat(61)}`, 'x ai error: Name', ' ai error: Name', 'ai error: Name ', 'connection error: ECONNRESET', 'AI error: Name', 'ai error: ::error::x', 'ai error: Näme', '',
  ]) assert.equal(causeIn(line), nothing, line);
  assert.equal(causeIn(`ai error: ${'x'.repeat(60)}`), `The log of incident-ai says: ai error: ${'x'.repeat(60)}`);
  // Twice the same is one, and what does not belong to the answer of the client does not count.
  const text = 'incidents error: STATUS_429\r\nai error: One\nai error: One\nno summary: max_tokens\n';
  assert.equal(causeIn(text, 'ai_unavailable'), 'The log of incident-ai says: ai error: One');
  assert.equal(causeIn(text, 'no_summary'), 'The log of incident-ai says: no summary: max_tokens');
  assert.equal(causeIn(text, 'incidents_unavailable'), 'The log of incident-ai says: incidents error: STATUS_429');
  assert.equal(causeIn(text), 'The log of incident-ai says: incidents error: STATUS_429, ai error: One, no summary: max_tokens');
  // Those of an investigation. The line about missing facts names more than one word.
  const other = 'facts missing: kubernetes: nodes (STATUS_403)\nno cause: wrong_form\nfacts error: BUSY\n';
  assert.equal(causeIn(other, 'no_cause'), 'The log of incident-ai says: no cause: wrong_form');
  assert.equal(causeIn(other, 'facts_unavailable'), 'The log of incident-ai says: facts error: BUSY');
});

test('a lost request says who answered, and the cause if it was incident-ai', async () => {
  const gateway = '503 from the gateway, connection broken off';
  const broken = await red({ good: { loses: 1 }, loseAs: gateway }, new RegExp(`Good release: 1 of \\d+ requests were lost: 1 times ${gateway}`));
  assert.match(broken.text, new RegExp(`\\| Requests that were lost \\| 1 of \\d+, in \\d+ seconds: 1 times ${gateway} \\|`));
  assert.doesNotMatch(broken.text, /The log of incident-ai/, 'it knows nothing about it');
  // The old version wrote it, and is gone when the numbers are read. So its log was read just after the switch.
  const errors = { first: 'incidents error: STATUS_503', good: 'ai error: Other' };
  const own = await red({ good: { loses: 2 }, loseAs: '503 incidents_unavailable', errors }, /2 of \d+ requests were lost: 2 times 503 incidents_unavailable\. The log of incident-ai says: incidents error: STATUS_503/);
  assert.doesNotMatch(own.text + own.logs.join(), /Something private|ai error/);
  await red({ good: { loses: 1 }, loseAs: '503 incidents_unavailable', errors, broken: [['logs --selector']] }, /1 times 503 incidents_unavailable\. The log of incident-ai could not be read/);
});

test('a check that reaches its time limit gave no answer, and nobody waits for its log', async () => {
  const good = await red({ good: { gone: true, phase: 'Failed' } }, /nothing was switched, .*the check of the new version was Failed: the check gave no answer/);
  assert.doesNotMatch(good.text, /took too long/);
  assert.ok(good.time < 3 * MINUTE, `${good.time}`);
  const bad = await red({ bad: { gone: true } }, /stopped, but not because the AI refused: .*the check gave no answer/);
  assert.deepEqual(bad.applied, [RIGHT, WRONG, RIGHT]);
  // An answer that only got lost on the way is asked for again.
  await pretend({ broken: [['logs job/job-good', 0, 150_000]] }).run();
});

test('a load program that starts again could have forgotten a lost request, so it is red', async () => {
  // Shortly after the first measurement, so that enough requests are counted all the same.
  const world = await red({ loadRestarts: 25_000 }, /Good release: the load program started again during the release, so nobody knows whether one was lost/);
  assert.match(world.text, /Requests that were lost \| missing, because the program that counts them started again/);
  const line = (at, started, load) => ({ at, started, load });
  assert.deepEqual(answersOf({ from: line(0, 'a', { right: 5 }), to: line(100_000, 'b', { right: 105 }) }), { isRestarted: true });
  for (const load of [{ right: 4, none: 1 }, { right: 105 }]) assert.deepEqual(answersOf({ from: line(0, 'a', { right: 5, none: 1 }), to: line(100_000, 'a', load) }), { isRestarted: true });
});

test('the mark of an earlier try goes before the first change, and without that nothing is changed or marked', async () => {
  const { run, world } = pretend({ marked: true });
  const during = [];
  const { push } = world.logs;
  world.logs.push = (line) => { during.push(world.marked); return push.call(world.logs, line); };
  await run();
  assert.ok(during.length > 0 && during.slice(0, -1).every((marked) => marked === false), 'no drills in the meantime');
  assert.equal(world.marked, true);

  for (const marked of [true, false]) {
    const stuck = pretend({ marked, broken: [['delete configmap']] });
    await assert.rejects(stuck.run(), /removing the mark of an earlier try took too long: could not check/);
    assert.match(stuck.world.text, /^# Blue\/green: red/);
    assert.deepEqual([stuck.world.applied, stuck.world.requests, stuck.world.deleted, stuck.world.marked], [[], [], false, marked]);
    assert.ok(stuck.world.asked.every((command) => command.startsWith('delete configmap ')), 'nothing else is asked or changed');
  }
});

test('the mark for the drills is there at the end, also if the answer about it got lost', async () => {
  const { run, world } = pretend({ lostMark: true });
  await run();
  assert.match(world.text, /^# Blue\/green: green/);
  const lost = pretend({ broken: [['create']] });
  await assert.rejects(lost.run(), /marking the end of the releases took too long/);
  assert.match(lost.world.text, /^# Blue\/green: red/);
});

test('the first summary is about a made-up incident with a timeline, and its text never appears in the log', async () => {
  const { run, world } = pretend({ text: 'Only for the report.' });
  await run();
  assert.deepEqual(world.requests.map(({ call }) => call), ['POST /incidents', 'POST /incidents/7/entries', 'POST /incidents/7/entries', 'POST /incidents/7/resolve', 'POST /summaries']);
  assert.match(world.requests[0].sent.title, /made-up/);
  for (const time of [world.requests[0].sent.startedAt, world.requests[1].sent.at, world.requests[2].sent.at]) assert.match(time, /^2026-01-31T\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(world.requests.at(-1).sent, { incidentId: 7 });
  assert.match(world.text, /Only for the report/);
  assert.doesNotMatch(world.logs.join('\n'), /Only for the report/);
  assert.match(world.logs.join('\n'), /The first summary: 20 characters/);
});

test('the report says so if both versions are the same image', async () => {
  const { run, world } = pretend({ versions: () => ({ version: TAG, before: TAG }) });
  await run();
  assert.match(world.text, /Both are the same image, so the good release brought nothing new/);
});

test('without the AI, nothing is switched, and the report says why', async () => {
  const world = await red({ ai: () => false }, /The first version wrote no summary, so nothing is released: the answer was 503 ai_unavailable, not 200/);
  assert.deepEqual([world.applied, world.app.active], [[], 'first']);
  assert.match(world.text, /## A real summary: missing/);
  assert.match(world.text, /AI calls: with a summary \/ without \/ failed \| 0 \/ 0 \/ 1/);
  // It fails only after the first summary: the check of the new version finds it, and the old one stays.
  const later = await red({ ai: (time) => time < 10_000 }, /Good release: nothing was switched, and the old version still gets all requests: the check of the new version was Failed: its answer was 503 ai_unavailable/);
  assert.deepEqual([later.applied, later.app.active], [[RIGHT], 'first']);
  assert.match(later.text, /The wrong model: never used/);
  assert.match(later.text, /Requests that were lost \| 0 of \d+/);
});

test('every wrong answer to the first question is red, and never shows what was answered', async () => {
  for (const [name, answer, expected] of [
    ['notes-api is down', { status: 503, body: { error: 'incidents_unavailable' } }, /the answer was 503 incidents_unavailable, not 200/],
    ['the AI refuses', { status: 502, body: { error: 'no_summary' } }, /the answer was 502 no_summary, not 200/],
    ['the gateway has no route', { status: 404, text: '' }, /the answer was 404, not 200/],
    ['a text instead of an error', { status: 500, body: { error: 'Something private' } }, /the answer was 500, not 200/],
    ['no summary', { status: 200, body: { incidentId: 7, model: MODEL } }, /the answer was 200, but without a summary/],
    ['an empty summary', { status: 200, body: { incidentId: 7, summary: ' ', model: MODEL } }, /without a summary/],
    ['another incident', { status: 200, body: { incidentId: 8, summary: 'Something private', model: MODEL } }, /without a summary of this incident/],
    ['the pretend AI', { status: 200, body: { incidentId: 7, summary: 'Something private', model: 'pretend' } }, /the summary comes from another model/],
    ['no JSON', { status: 200, text: 'Something private' }, /without a summary/],
  ]) {
    const world = await red({ summary: () => answer }, expected);
    assert.deepEqual(world.applied, [], name);
    assert.doesNotMatch(world.text + world.logs.join(), /Something private/, name);
  }
  await red({ tunnel: new Error('no route') }, /The first version wrote no summary, so nothing is released: no tunnel to the gateway/);
});

test('a good version that is not switched as it should be is red, and the bad one does not start', async () => {
  for (const [name, options, expected] of [
    ['it never starts', { good: { ready: false } }, /nothing was switched, .*no summary was asked for/],
    ['the check has no answer', { good: { check: 'x\n', phase: 'Failed' } }, /nothing was switched.*the check gave no answer/],
    ['it waits for ever', { good: { goes: 'hangs', phase: 'Inconclusive' } }, /Good release: it took too long: the last state: running/],
    ['it is switched without a good answer', { good: { goes: 'through', check: '{"isGood":false,"status":502,"error":"no_summary"}\n', phase: 'Failed' } }, /it was switched without a summary.*502 no_summary/],
    ['another version', { good: { image: `${IMAGE}:${BEFORE}` } }, /another version was released: main has changed/],
    ['a lost request', { good: { loses: 1 } }, /Good release: 1 of \d+ requests were lost: 1 times none/],
    ['requests that nobody counted', { loadStops: [40_000, 100_000] }, /only \d+ requests in \d+ seconds were counted, so nobody knows whether one was lost/],
    ['no request arrives there', { prometheus: ({ good, ...others }) => ({ ...others, ...(good && { good: { ...good, answers: { 200: 1 } } }) }) }, /Prometheus saw no request of the load program there/],
    ['Argo CD cannot install it', { states: (world) => (world.applied.length === 0 ? GREEN : { operationState: { phase: 'Failed', message: 'no such chart' } }) }, /Argo CD could not install it, so no release started/],
    ['the load program does not start', { broken: [['apply --server-side --force-conflicts --namespace']] }, /starting the load program took too long/],
    ['the load program says nothing', { broken: [['logs deployment/load']] }, /the first measurement took too long/],
    ['Prometheus is silent', { broken: [['--raw']] }, /the last measurement took too long/],
  ]) {
    const world = await red(options, expected);
    assert.ok(world.applied.every(({ model }) => model === undefined), name);
  }
});

test('a bad version that gets requests is red, and the good setting comes back at once', async () => {
  const world = await red({ bad: { goes: 'through' } }, /Bad release: the bad version got the requests, so nothing protects against one like it/);
  assert.deepEqual(world.applied, [RIGHT, WRONG, RIGHT]);
  assert.deepEqual([world.app.active, world.app.model], ['good', MODEL]);
  assert.match(world.text, /## 2\. Bad release: was switched\n\n\*\*Not as it should be/);
  assert.match(world.text, /The wrong model: taken back/);
});

test('that Argo Rollouts calls the bad version stopped is not enough: Prometheus must show that it got nothing', async () => {
  for (const [name, options, expected] of [
    ['it got one request', { bad: { leaks: 1 } }, /Bad release: stopped, but the bad version got 2 requests, and the check made only 1/],
    ['it got many', { bad: { leaks: 9 } }, /the bad version got 10 requests/],
    ['nobody saw it', { prometheus: ({ bad, ...others }) => others }, /Prometheus does not even know the request of the check/],
    ['a request of somebody else instead', { prometheus: ({ bad, ...others }) => ({ ...others, ...(bad && { bad: { ...bad, answers: { 404: 1 } } }) }) }, /the bad version got 1 requests, and the check made only 1/],
    ['stopped for another reason', { bad: { ready: false } }, /stopped, but not because the AI refused: no summary was asked for/],
    ['another error', { bad: { check: '{"isGood":false,"status":503,"error":"incidents_unavailable"}\n' } }, /stopped, but not because the AI refused: .*503 incidents_unavailable/],
    ['no answer at all', { bad: { check: '{"isGood":false,"error":"no_answer"}\n' } }, /not because the AI refused.*no_answer/],
  ]) {
    const world = await red(options, expected);
    assert.deepEqual(world.applied, [RIGHT, WRONG, RIGHT], name);
    assert.equal(world.app.active, 'good', name);
  }
  // Argo Rollouts itself could not find the first Job, and made a second one. Both can have asked.
  await pretend({ bad: { jobs: 2 } }).run();
});

test('if the wrong model cannot be taken back, the report says who answers', async () => {
  const stuck = await red({ restores: false }, /taking the wrong model back took too long: incident-ai is Progressing/);
  assert.match(stuck.text, /The wrong model: \*\*perhaps still there\*\*\. When the script looked last, the good version gets all requests/);
  const worse = await red({ restores: false, bad: { goes: 'through' } }, /taking the wrong model back took too long/);
  assert.match(worse.text, /the bad version gets all requests, so every real summary fails/);
});

test('with too little time left, nothing starts, and the removal keeps its time', async () => {
  const needed = RESERVED + NEEDS.first + NEEDS.good + NEEDS.bad + UNTIL.end - UNTIL.bad;
  for (const expires of [needed - 1000, RESERVED, -MINUTE]) {
    const world = await red({ expires }, /nearly over: no time for the blue\/green releases/);
    assert.deepEqual([world.asked, world.requests, world.time], [['create configmap releases-over --namespace notes-api'], [], 0], `${expires}`);
  }
  await red({ expires: null }, /the time when the hour is over is missing/);
  // With just enough, it is over before the time of the removal, whatever happens.
  const { run, world } = pretend({ expires: needed });
  await run();
  assert.ok(world.time <= needed - RESERVED, `${world.time}`);
  for (const options of [{ good: { goes: 'hangs' } }, { bad: { goes: 'hangs' } }, { restores: false }, { broken: [['get rollouts']] }]) {
    const { time } = await red({ expires: needed, ...options }, /took too long/);
    assert.ok(time <= needed - RESERVED, `${JSON.stringify(options)} ${time}`);
  }
});

test('a cluster that does not answer for a moment changes nothing', async () => {
  const { run, world } = pretend({ broken: [['get rollouts', 20_000, 45_000], ['--raw', 0, 130_000], ['logs deployment/load', 0, 25_000]] });
  await run();
  assert.match(world.text, /^# Blue\/green: green/);
});

test('a load program that cannot be ended is red', async () => {
  const { run, world } = pretend({ broken: [['delete deployment']] });
  await assert.rejects(run(), /ending the load program took too long/);
  assert.match(world.text, /^# Blue\/green: red/);
});

test('where a release is, from the words of Argo Rollouts', () => {
  const place = (status, generation = 2) => placeOf({ metadata: { generation }, status: { observedGeneration: '2', currentPodHash: 'new', stableRS: 'old', blueGreen: { activeSelector: 'old' }, ...status } }, 'old').place;
  assert.equal(place({}), 'running');
  assert.equal(place({}, 3), 'waiting');
  assert.equal(place({ currentPodHash: 'old' }), 'waiting');
  assert.equal(place({ abort: true }), 'stopped');
  assert.equal(place({ abort: true, blueGreen: { activeSelector: 'new' } }), 'running');
  assert.equal(place({ abort: true, blueGreen: {} }), 'running');
  assert.equal(place({ blueGreen: { activeSelector: 'new' }, stableRS: 'new', phase: 'Healthy' }), 'switched');
  assert.equal(place({ blueGreen: { activeSelector: 'new' }, stableRS: 'old', phase: 'Healthy' }), 'running');
  assert.equal(placeOf({ metadata: { generation: 1 } }, 'old').place, 'waiting');
});

test('missing numbers are never 0', () => {
  assert.deepEqual(answersOf({ from: { at: 0, load: { right: 1 } } }), {});
  assert.deepEqual(answersOf({ from: { at: 0, started: 'a', load: { right: 1 } }, to: { at: 10_000, started: 'a', load: { right: 9, none: 2 } } }), { total: 10, lost: 2, seconds: 10, what: '2 times none' });
  assert.throws(() => readNumbers('{"status":"success","data":{"result":[]}}'), /no numbers/);
  assert.throws(() => readNumbers('{"status":"success","data":{"result":[{"metric":{"status":"200"},"value":[0,"NaN"]}]}}'), /a number that is none/);
  assert.equal(costOf({ input: 1 }), undefined);
  // "no_cause" appears only with the first one, and counts as a call without a usable answer.
  const version = (calls) => ({ a: { calls, tokens: { input: 5 } } });
  assert.deepEqual(usageOf(version({ ok: 2, no_summary: 1, unavailable: 0 })), { calls: { ok: 2, none: 1, failed: 0 }, tokens: { input: 5, output: undefined } });
  assert.equal(usageOf(version({ no_summary: 1, no_cause: 2 })).calls.none, 3);
  assert.equal(usageOf(undefined).calls.none, undefined);
  assert.equal(costOf({ input: 1e6, output: 1e6 }), 30);
});

test('README explains the messages of a red run, with the same words', () => {
  const [, part] = /^- \*\*`blue-green` is red:\*\*([^]*?)\n- \*\*/m.exec(readFileSync(new URL('../README.md', import.meta.url), 'utf8'));
  const readme = part.replace(/\s+/g, ' ');
  const script = ['blue-green', 'changes'].map((name) => readFileSync(new URL(`../scripts/${name}.js`, import.meta.url), 'utf8')).join('\n');
  for (const said of [
    'The first version wrote no summary, so nothing is released', 'nothing was switched, and the old version still gets all requests', 'it was switched without a summary', 'Prometheus saw no request of the load program there',
    'requests were lost', 'nobody knows whether requests were lost', 'so nobody knows whether one was lost', 'the bad version got the requests', 'stopped, but the bad version got', 'stopped, but not because the AI refused',
    'the check gave no answer', 'The log of incident-ai says', 'could not be read', 'names no cause', 'the load program started again', 'marking the end of the releases', 'removing the mark of an earlier try', 'does not even know the request of the check', 'it took too long', 'the end of the old version', 'the load program', 'Argo CD could not install it', 'another version was released', 'nearly over', 'taking the wrong model back',
  ]) {
    assert.ok(script.includes(said), `the script no longer says: ${said}`);
    assert.ok(readme.includes(said), `README does not explain: ${said}`);
  }
  const load = readFileSync(new URL('../cluster/incident-ai/files/load.mjs', import.meta.url), 'utf8');
  const reasons = [...load.matchAll(/^ {2}\[.*, '([a-z ]+)'\],/gm)].map(([, reason]) => reason);
  assert.equal(reasons.length, 5);
  for (const reason of ['from the gateway', ...reasons]) assert.ok(readme.includes(`"${reason}"`), reason);
});

test('the text of the AI cannot become markup, a link, a command or an end of its block', () => {
  const lines = (text) => quote(text).split('\n');
  for (const dangerous of [
    '```\n# Heading\n[link](https://example.org) ![x](https://example.org/x.png)', '~~~\n<img src=x onerror=alert(1)>', '\n::error::x\n::add-mask::y', '##[group]x', '\r\n```\r\n@somebody #1', 'a\u2028```\u2029b\u0085```', '`​``',
  ]) {
    const [first, ...rest] = lines(dangerous);
    assert.deepEqual([first, rest.pop()], ['```text', '```']);
    assert.ok(rest.length > 0 && rest.every((line) => !/[`~\p{Cc}\p{Cf}\u2028\u2029]|::|##\[/u.test(line)), JSON.stringify(rest));
  }
  // Signs that turn or hide text go, and long words are cut into lines.
  assert.deepEqual(lines('a\u202Eb\u200Bc'), ['```text', 'abc', '```']);
  assert.ok(lines(`${'x'.repeat(950)} ${'word '.repeat(90)}`).every((line) => line.length <= 100));
  assert.ok(quote('y '.repeat(9000)).length < 2700);
  assert.deepEqual(lines(''), ['```text', '```']);
  assert.match(quote('see 203.0.113.7'), /\(an address\)/);
});
