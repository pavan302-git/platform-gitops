// Runs scripts/releases.js against a pretend cluster, in which Argo CD, Argo Rollouts, Prometheus and the load program do what a test says.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { render } from '../scripts/charts.js';
import { read, SETTINGS } from '../scripts/check-charts.js';
import { answersOf, createCounter, createReleases, INCIDENT, NEEDS, placeOf, problemOfAnswers, reasonOf, RESERVED, UNTIL, WRONG } from '../scripts/releases.js';

const MINUTE = 60_000;
const START = Date.parse('2026-01-31T12:20:00Z');
const TAG = 'a1'.repeat(20);
const BEFORE = 'b2'.repeat(20);
const IMAGE = 'ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/notes-api';
const GREEN = { sync: { status: 'Synced' }, health: { status: 'Healthy' }, operationState: { phase: 'Succeeded' } };
const charts = read(render('notes-api', SETTINGS));
const CONDITIONS = charts.find(({ kind }) => kind === 'AnalysisTemplate').spec.metrics.map(({ name, successCondition }) => ({ name, successCondition }));
const { steps: STEPS } = charts.find(({ kind }) => kind === 'Rollout').spec.strategy.canary;
const applications = render('applications', SETTINGS);

// good, bad: how each release behaves. errors: the share of 5xx of the new version. slow: the share of its requests that take almost a second.
// lost: the share of requests to the old version that fail during it. gone: the share that does not find a stored incident. ready: whether the new version ever gets ready. goes: what Argo Rollouts
// does, whatever the numbers say. analysis: replaces the answer to one question. asks: false, if Argo Rollouts asks nothing.
// rate: requests in a second. broken: which questions of the script get no answer, and from when to when, in milliseconds.
// tunnels: why the first ones end at once, in their order. All others work. answers: changes what the app says to a request about incidents.
// closing: an error when the tunnel closes. timer: what waits beside the check of the incident. The normal one never ends in a test.
function pretend({ tunnels = [], answers = {}, closing, timer = () => new Promise(() => {}), good = {}, bad = {}, rate = 4.65, broken = [], states = () => GREEN, start = {}, expires = 40 * MINUTE, tag = TAG, before = BEFORE, restores = true, returns = true, comesBack = 'good', other = {}, operations = () => ({}), image } = {}) {
  const behaviour = { first: {}, other, good, bad: { errors: 1, ...bad } };
  const world = { time: 0, applied: [], asked: [], logs: [], text: undefined, open: 0, opened: [], requests: [] };
  const pods = {}; // by version: how many answers of each status, and how many of them were slow
  const load = {};
  let app = { hash: 'first', stable: 'first', phase: 'Healthy', weight: 0, generation: 1, seen: 1, ...start };
  let runs = [];
  const analyse = (hash, atLeast, step) => {
    const { answers = {}, slow = 0 } = pods[hash] ?? {};
    const requests = Math.round(Object.values(answers).reduce((all, each) => all + each, 0));
    const values = { requests, errors: requests ? Math.min(1, (answers[503] ?? 0) / requests) : undefined, slowest: requests ? (slow / requests > 0.05 ? 0.9 : 0.01) : undefined };
    const right = { requests: requests >= Number(atLeast), errors: values.errors <= 0.05, slowest: values.slowest <= 0.5 };
    const metricResults = CONDITIONS.map(({ name }) => ({
      name, phase: right[name] ? 'Successful' : 'Failed', measurements: [{ value: values[name] === undefined ? '[]' : `[${values[name]}]` }], ...behaviour[hash].analysis?.[name],
    }));
    const phase = metricResults.find((each) => each.phase !== 'Successful')?.phase ?? 'Successful';
    runs.push({ hash, item: { metadata: { name: `run-${step}` }, spec: { metrics: CONDITIONS, args: [{ name: 'new-version', value: hash }, { name: 'at-least', value: atLeast }] }, status: { phase, metricResults } } });
    return phase === 'Successful';
  };
  // One second in the cluster.
  function tick() {
    world.time += 1000;
    const { errors = 0, slow = 0, lost = 0, gone = 0, ready = true, goes, asks = true } = behaviour[app.hash];
    const send = (hash, number, failing, late) => {
      if (number <= 0) return;
      const pod = (pods[hash] ??= { answers: {}, slow: 0 });
      const found = number * (1 - failing);
      // For Prometheus, a request that finds nothing is a 404. Only the load program knows that the incident was there.
      for (const [status, part, seen = status] of [[200, found * (1 - gone)], [503, number * failing], [404, found * gone, 'lost']]) {
        if (part === 0) continue;
        pod.answers[status] = (pod.answers[status] ?? 0) + part;
        load[seen] = (load[seen] ?? 0) + part;
      }
      pod.slow += number * late;
    };
    const share = app.stable === app.hash ? 1 : app.weight / 100;
    send(app.hash, rate * share, app.stable === app.hash ? 0 : errors, slow);
    send(app.stable, rate * (1 - share), lost, 0);
    if (app.arrives && world.time >= app.arrives.at) {
      operation = app.arrives;
      if (app.hash === app.stable) app.seen = app.generation;
      delete app.arrives;
    }
    if (app.next && world.time >= app.next.at) {
      const { step } = app.next;
      const last = STEPS[step];
      delete app.next;
      app.seen = app.generation;
      if (!ready) {
        Object.assign(app, { phase: 'Degraded', abort: true, weight: 0, message: 'it took more than 180 seconds' });
        return;
      }
      app.phase = 'Progressing';
      if (last === undefined) Object.assign(app, { stable: app.hash, phase: 'Healthy', weight: 0 });
      else if (last.setWeight) Object.assign(app, { weight: last.setWeight, next: { step: step + 1, at: world.time + 3000 } });
      else if (last.pause) Object.assign(app, { phase: 'Paused', next: { step: step + 1, at: world.time + (goes === 'hangs' ? Infinity : 2 * MINUTE) } });
      else {
        const isGood = !asks || analyse(app.hash, last.analysis.args[1].value, step);
        if (isGood || goes === 'through') app.next = { step: step + 1, at: world.time + 3000 };
        else Object.assign(app, { phase: 'Degraded', abort: true, weight: 0, message: 'metric assessed Failed' });
      }
    }
  }
  // Operations of Argo CD have a time at which they started. Each change starts one, some seconds later. Until then, the old one is still there.
  let operation = { startedAt: 'at first' };
  const release = (application) => {
    const { valuesObject } = application.spec.source.helm;
    const hash = valuesObject.databaseOptions ? 'bad' : valuesObject.release ?? (world.applied.length === 3 ? comesBack : 'good');
    app = { ...app, hash, generation: app.generation + 1, options: valuesObject.databaseOptions, image: `${IMAGE}:${valuesObject.version ?? tag}`, abort: false, message: '' };
    app.arrives = { at: world.time + 5000, startedAt: `after change ${world.applied.length}`, hash };
    // What ran before needs no steps.
    if (hash === app.stable) Object.assign(app, restores ? { phase: 'Healthy', weight: 0 } : { phase: 'Degraded' });
    else if (states(world, hash).operationState?.phase === 'Succeeded') app.next = { step: 0, at: world.time + 40_000 };
  };
  const kubectl = (args, { input, timeout } = {}) => {
    const command = args.join(' ');
    world.asked.push(command);
    assert.ok(timeout >= 1000 && timeout <= 30_000);
    if (broken.some(([part, from = 0, to = Infinity]) => command.includes(part) && world.time >= from && world.time < to)) throw new Error('could not check: kubectl: no route to host');
    if (args[0] === 'apply') {
      const application = JSON.parse(input);
      assert.deepEqual([application.kind, application.metadata.name], ['Application', 'notes-api']);
      world.applied.push(application.spec.source.helm.valuesObject);
      release(application);
      return '';
    }
    if (args[0] === 'delete') {
      assert.equal(command, 'delete configmap releases-over --namespace notes-api --ignore-not-found');
      assert.deepEqual([world.applied, world.requests], [[], []], 'before the first change');
      world.marked = undefined;
      return '';
    }
    if (args[0] === 'create') {
      assert.equal(command, 'create configmap releases-over --namespace notes-api');
      assert.ok(world.text, 'only at the very end');
      world.marked = true;
      return '';
    }
    if (args[0] === 'patch') {
      world.promoted = (world.promoted ?? 0) + 1;
      assert.equal(command, 'patch rollouts.argoproj.io notes-api --namespace notes-api --subresource status --type merge --patch {"status":{"promoteFull":true}}');
      assert.deepEqual([app.hash, app.stable], ['good', 'bad'], 'only for the version that has passed, and only while the bad one runs');
      app.next = { step: STEPS.length, at: returns ? world.time + 20_000 : Infinity };
      app.promoteFull = true;
      return '';
    }
    if (args[0] === 'logs') return `${JSON.stringify({ time: 'x', answers: Object.fromEntries(Object.entries(load).map(([status, number]) => [status, Math.round(number)])) })}\n`;
    if (args[1] === '--raw') {
      // incident-ai has numbers with the same names, and they must not count as those of the old version.
      assert.equal(decodeURIComponent(args[2]).match(/job="notes-api"/g).length, 2);
      const result = Object.entries(pods).flatMap(([hash, { answers, slow }]) => {
        const all = Object.values(answers).reduce((sum, each) => sum + each, 0);
        const metric = { pod: `${hash}-1`, pod_template_hash: hash };
        return [
          ...Object.entries(answers).map(([status, number]) => ({ metric: { ...metric, status }, value: [0, String(Math.round(number))] })),
          ...[['0.01', all - slow], ['0.5', all - slow], ['1', all], ['+Inf', all]].map(([le, number]) => ({ metric: { ...metric, le }, value: [0, String(Math.round(number))] })),
        ];
      });
      return JSON.stringify({ status: 'success', data: { result } });
    }
    const [, kind] = args;
    if (kind === 'rollouts.argoproj.io') {
      return JSON.stringify({
        metadata: { generation: app.generation },
        spec: { strategy: { canary: { steps: STEPS } }, template: { spec: { containers: [{ image: image ?? app.image, env: app.options ? [{ name: 'PGOPTIONS', value: app.options }] : [] }] } } },
        status: { observedGeneration: String(app.seen), currentPodHash: app.hash, stableRS: app.stable, abort: app.abort, promoteFull: app.promoteFull, phase: app.phase, message: app.message, canary: { weights: { canary: { weight: app.weight } } } },
      });
    }
    if (kind === 'analysisruns.argoproj.io') return JSON.stringify({ items: runs.filter(({ hash }) => command.includes(`rollouts-pod-template-hash=${hash} `)).map(({ item }) => item) });
    if (kind === 'httproutes.gateway.networking.k8s.io') return JSON.stringify({ items: [{ metadata: { name: 'incident-ai' }, spec: { rules: [{ backendRefs: [{ name: 'incident-ai', weight: 100 }] }] } }, { metadata: { name: 'notes-api' }, spec: { rules: [{ backendRefs: [{ name: 'notes-api', weight: 100 - app.weight }, { name: 'notes-api-canary', weight: app.weight }] }] } }] });
    assert.equal(kind, 'applications.argoproj.io');
    const status = states(world, operation.hash ?? 'first');
    return JSON.stringify({ status: { ...status, operationState: { ...status.operationState, startedAt: operation.startedAt, ...operations(operation, world) } } });
  };
  kubectl.tunnel = () => {
    const problem = tunnels[world.opened.length];
    world.opened.push(world.time);
    world.open += 1;
    assert.equal(world.open, 1, 'never two at once: they use the same port');
    return { problem: () => problem && 'it ended with code 1', complaint: () => problem ?? '', close: async () => { world.open -= 1; if (closing) throw closing; } };
  };
  // The gateway, and behind it an app with one incident, number 7, like in docs/api.md of notes-api.
  let incident;
  const entries = [];
  const send = async (method, path, { body } = {}) => {
    assert.equal(world.open, 1, 'only through the tunnel');
    if (path === '/') return { status: 404, text: '' };
    assert.deepEqual([app.stable, app.hash, app.phase, app.weight], ['good', 'good', 'Healthy', 0], 'only while the new version has all requests');
    const call = `${method} ${path}`;
    const sent = body && JSON.parse(body);
    world.requests.push({ call, sent, time: world.time });
    let answer = { status: 404, body: { error: 'not_found' } };
    if (call === 'POST /incidents') {
      incident = { id: 7, ...sent, status: 'open', resolvedAt: null };
      answer = { status: 201, body: incident };
    } else if (incident && call === 'POST /incidents/7/entries') {
      entries.push({ id: 3, ...sent });
      answer = { status: 201, body: entries[0] };
    } else if (incident && call === 'POST /incidents/7/resolve') {
      incident = { ...incident, status: 'resolved', resolvedAt: new Date(START + world.time).toISOString().replace('.000Z', 'Z') };
      answer = { status: 200, body: incident };
    } else if (incident && call === 'GET /incidents/7') answer = { status: 200, body: { ...incident, entries } };
    const { status, body: found, text = JSON.stringify(found) } = await (answers[call] ?? ((right) => right))(answer, world);
    return { status, text };
  };
  const { run } = createReleases({
    send, timer,
    account: 'ACCOUNT', kubectl, expiresAt: expires === null ? undefined : new Date(START + expires).toISOString().replace('.000Z', 'Z'),
    aws: () => ({ DBInstances: [{ Endpoint: { Address: 'DATABASE' }, MasterUserSecret: { SecretArn: 'arn:aws:secretsmanager:us-east-2:ACCOUNT:secret:rds!db-some-id-AbC123' } }] }),
    renderChart: (chart, settings) => applications.replace(/^( +)databaseHost: DATABASE$/m, (line, space) => [line, ...Object.entries(settings).filter(([key]) => !(key in SETTINGS)).map(([key, value]) => `${space}${key}: ${JSON.stringify(value)}`)].join('\n')),
    version: () => tag, before: () => before, write: (text) => { world.text = text; },
    clock: () => world.time, now: () => START + world.time, sleep: async (time) => { for (let done = 0; done < time; done += 1000) tick(); }, log: (line) => world.logs.push(line),
  });
  for (let second = 0; second < 60; second += 1) tick(); // the load program runs already
  world.time = 0;
  return { run, world };
}

const red = async (options, expected) => {
  const { run, world } = pretend(options);
  await assert.rejects(run(), (error) => {
    assert.match(error.message, expected);
    assert.match(error.message, /The environment stays until its hour is over/);
    return true;
  });
  assert.match(world.text, /^# Releases: red/, 'the report also appears');
  if (!options.broken?.some(([part, from]) => part === 'create' || (part === '' && !from))) assert.equal(world.marked, true, 'blue-green never starts, so nothing else says that everything is over');
  assert.ok(world.time <= UNTIL.end, `${world.time}`);
  return world;
};

test('green: the good release goes through, the bad one is stopped by its numbers, and the setting is taken back', async () => {
  const { run, world } = pretend();
  await run();
  assert.deepEqual(world.applied, [{ ...SETTINGS }, { ...SETTINGS, databaseOptions: WRONG }, { ...SETTINGS }]);
  assert.match(world.text, /^# Releases: green/);
  assert.equal(world.marked, undefined, 'blue-green follows');
  assert.match(world.text, /## 1\. Good release: went through/);
  assert.match(world.text, /## 2\. Bad release: was stopped/);
  assert.match(world.text, /stopped after 10 percent: the share of errors was 100 %, allowed is at most 5 %/);
  assert.match(world.text, /The wrong setting: taken back, and everything is healthy/);
  for (const share of ['10 %', '50 %', '100 %', '0 %, taken back']) assert.match(world.text, new RegExp(`^\\| ${share} \\|`, 'm'));
  assert.ok(world.time > 7 * MINUTE && world.time < 13 * MINUTE, `${world.time}`);
  assert.ok(world.asked.every((command) => /^(get|logs|apply) |^delete configmap releases-over /.test(command) && !/secret/i.test(command)));
});

test('the mark of an earlier try goes before the first change, and without that nothing is changed or marked', async () => {
  const { run, world } = pretend();
  world.marked = 'earlier';
  await run();
  assert.equal(world.marked, undefined, 'blue-green follows');
  for (const marked of ['earlier', undefined]) {
    const stuck = pretend({ broken: [['delete configmap']] });
    stuck.world.marked = marked;
    await assert.rejects(stuck.run(), /removing the mark of an earlier try took too long: could not check/);
    assert.match(stuck.world.text, /^# Releases: red/);
    assert.deepEqual([stuck.world.applied, stuck.world.marked], [[], marked]);
    assert.ok(stuck.world.asked.every((command) => command.startsWith('delete configmap ')), 'nothing else is asked or changed');
  }
});

// The steps of the incident in the report, as "name: result".
const stepsIn = ({ text }) => [...text.matchAll(/^\| (opening the tunnel|creating it|adding an entry|resolving it|reading it back) \| (.*) \|$/gm)].map(([, name, result]) => `${name}: ${result.replaceAll('\\', '')}`);

test('between the releases, an incident is created, gets an entry, is resolved and read back', async () => {
  const { run, world } = pretend();
  await run();
  assert.deepEqual(world.requests.map(({ call, sent }) => [call, sent]), [
    ['POST /incidents', { title: 'Test by the job releases', severity: 'low', startedAt: world.requests[0].sent.startedAt }],
    ['POST /incidents/7/entries', { text: 'Written through the gateway', at: world.requests[1].sent.at }],
    ['POST /incidents/7/resolve', undefined], ['GET /incidents/7', undefined],
  ]);
  const { sent: { startedAt }, time } = world.requests[0];
  const { at } = world.requests[1].sent;
  assert.deepEqual([START + time - Date.parse(startedAt), START + time - Date.parse(at)], [2 * MINUTE, MINUTE]);
  assert.deepEqual([world.opened.length, world.open], [1, 0]);
  // The requests of scripts/deploy.js ended before this script started, and the app counts them for one minute.
  assert.ok(time > 2 * MINUTE, `${time}`);
  assert.deepEqual(stepsIn(world), [
    'opening the tunnel: the gateway answers', `creating it: number 7, "Test by the job releases", severity low, started at ${startedAt}`,
    `adding an entry: "Written through the gateway", at ${at}`, `resolving it: at ${new Date(START + time).toISOString().replace('.000Z', 'Z')}`,
    'reading it back: title, severity, status, times and entry are the same',
  ]);
  assert.match(world.text, /## 1\. Good release: went through[^]*## Incident: created, resolved and read back\n\n\*\*As it should be[^]*## 2\. Bad release: was stopped/);
});

const CALLS = { 'creating it': 'POST /incidents', 'adding an entry': 'POST /incidents/7/entries', 'resolving it': 'POST /incidents/7/resolve', 'reading it back': 'GET /incidents/7' };
const wrong = (changes) => ({ status, body }) => ({ status, body: { ...body, ...changes } });
const everywhere = [
  ['a wrong status', () => ({ status: 404, body: { error: 'not_found' } }), /the answer was 404 \{"error":"not_found"\}, not 20[01]/],
  ['the limit', () => ({ status: 429, body: { error: 'rate_limited' } }), /the answer was 429/],
  ['no database', () => ({ status: 503, body: { error: 'database_unavailable' } }), /the answer was 503/],
  ['the 404 of the gateway', () => ({ status: 404, text: '' }), /the answer was 404, not 20[01]/],
  ['no answer', () => { throw new Error('socket hang up'); }, /no answer: socket hang up/],
  ['no JSON', ({ status }) => ({ status, text: '<html>' }), /the answer is no JSON: <html>/],
  ['nothing', ({ status }) => ({ status, text: '' }), /the answer is no JSON: nothing/],
  ['null', ({ status }) => ({ status, text: 'null' }), /the id is missing/],
];
const special = {
  'creating it': [
    ['no id', wrong({ id: undefined }), /the id is missing, not a number/], ['another title', wrong({ title: 'x' }), /title is "x", not "Test by the job releases"/],
    ['another severity', wrong({ severity: 'high' }), /severity is "high", not "low"/], ['a wrong state', wrong({ status: 'resolved' }), /status is "resolved", not "open"/],
    ['another start', wrong({ startedAt: '2026-01-31T00:00:00Z' }), /startedAt is "2026-01-31T00:00:00Z", not "2026/], ['an end', wrong({ resolvedAt: '2026-01-31T00:00:00Z' }), /resolvedAt is .*, not null/],
  ],
  'adding an entry': [['another text', wrong({ text: 'x' }), /text is "x", not "Written/], ['another time', wrong({ at: null }), /at is null, not "2026/]],
  'resolving it': [
    ['still open', wrong({ status: 'open' }), /status is "open", not "resolved"/], ['no end', wrong({ resolvedAt: null }), /resolvedAt is null, and the time is 2026/],
    ['an end with another form', wrong({ resolvedAt: '2026-01-31 12:26:00' }), /resolvedAt is "2026-01-31 12:26:00"/], ['an end long ago', wrong({ resolvedAt: '2026-01-31T12:00:00Z' }), /resolvedAt is "2026-01-31T12:00:00Z"/],
    ['another incident', wrong({ id: 8 }), /id is 8, not 7/],
  ],
  'reading it back': [
    ['another incident', wrong({ id: 8 }), /id is 8, not 7/], ['another title', wrong({ title: 'x' }), /title is "x"/], ['another severity', wrong({ severity: 'high' }), /severity is "high"/],
    ['open again', wrong({ status: 'open' }), /status is "open", not "resolved"/], ['another start', wrong({ startedAt: null }), /startedAt is null/],
    ['another end', wrong({ resolvedAt: '2026-01-31T12:00:00Z' }), /resolvedAt is "2026-01-31T12:00:00Z", not "2026/],
    ['no timeline', wrong({ entries: undefined }), /entries is missing, not \[\{/], ['an empty timeline', wrong({ entries: [] }), /entries is \[\], not \[\{/],
    ['another entry', ({ status, body }) => ({ status, body: { ...body, entries: [{ ...body.entries[0], text: 'x' }] } }), /entries is \[\{.*"text":"x"/],
    ['the entry twice', ({ status, body }) => ({ status, body: { ...body, entries: [...body.entries, ...body.entries] } }), /entries is \[\{/],
  ],
};
const names = Object.keys(CALLS);
for (const [index, name] of names.entries()) {
  test(`red if the incident fails at "${name}", with the reason, and the bad release still shows whether it is stopped`, async () => {
    for (const [what, change, expected] of [...everywhere, ...special[name]]) {
      const world = await red({ answers: { [CALLS[name]]: change } }, new RegExp(`^The incident: ${name} failed: ${expected.source}`));
      assert.deepEqual(world.requests.map(({ call }) => call), Object.values(CALLS).slice(0, index + 1), `${what}: nothing is asked twice, and nothing after it`);
      assert.equal(world.open, 0, what);
      const steps = stepsIn(world);
      assert.equal(steps[index + 1], `${name}: **failed**`, what);
      assert.ok(steps.slice(0, index + 1).every((step) => !/failed|not tried/.test(step)) && steps.slice(index + 2).every((step) => /: not tried$/.test(step)), `${what}: ${steps}`);
      assert.match(world.text, new RegExp(`## Incident: ${name} failed\n\n\\*\\*Not as it should be\\.\\*\\* `), what);
      assert.match(world.text, /## 2\. Bad release: was stopped\n\n\*\*As it should be/, what);
      assert.equal(world.applied.length, 3, what);
    }
  });
}

test('red if no tunnel leads to the incident, if it breaks, or if it does not close', async () => {
  const none = await red({ tunnels: Array(99).fill('error: lost connection to pod') }, /^The incident: opening the tunnel failed: no tunnel to the gateway: it ended with code 1\. error: lost connection to pod/);
  assert.deepEqual([none.open, none.requests], [0, []]);
  assert.ok(none.opened.length > 5 && none.opened.at(-1) - none.opened[0] <= INCIDENT.longest);
  assert.deepEqual(stepsIn(none), ['opening the tunnel: **failed**', ...names.map((name) => `${name}: not tried`)]);
  assert.match(none.text, /## 2\. Bad release: was stopped/);

  const second = pretend({ tunnels: ['error: lost connection to pod'] });
  await second.run();
  assert.deepEqual([second.world.opened.length, second.world.open], [2, 0]);

  const stuck = await red({ closing: new Error('docker does not answer') }, /^The incident: closing the tunnel failed: docker does not answer/);
  assert.match(stuck.text, /## Incident: closing the tunnel failed/);
});

test('red if the check of the incident hangs, and the tunnel is closed all the same', async () => {
  const waited = [];
  // Only waits as long as the request that never ends has begun: no real time.
  let begun;
  const hanging = new Promise((resolve) => { begun = resolve; });
  const world = await red({
    answers: { 'POST /incidents/7/entries': () => { begun(); return new Promise(() => {}); } },
    timer: async (time) => { waited.push(time); await hanging; },
  }, /^The incident: adding an entry failed: the check took too long/);
  assert.equal(world.open, 0);
  assert.ok(waited.length === 1 && waited[0] > MINUTE && waited[0] <= INCIDENT.longest, `${waited}`);
  assert.match(world.text, /## 2\. Bad release: was stopped/);
});

test('the check of the incident never takes the time of the bad release', async () => {
  // Argo CD refuses the change for so long that the good release ends just before its limit, and then no tunnel works.
  const late = [['apply', 0, 2 * MINUTE + 50_000]];
  const world = await red({ broken: late, tunnels: Array(99).fill('x') }, /^The incident: opening the tunnel failed/);
  assert.ok(world.opened[0] > UNTIL.good - 30_000 && world.opened[0] <= UNTIL.good, `${world.opened[0]}`);
  assert.match(world.text, /## 2\. Bad release: was stopped/);
  const fine = pretend({ broken: late });
  await fine.run();
});

test('the incident is not checked if the good release fails, or without enough time, and the report says so', async () => {
  const failed = await red({ good: { errors: 0.2 } }, /^Good release: stopped/);
  const short = await red({ expires: 14 * MINUTE + 30_000 }, /nearly over: no time for the check of the incident\..*no time for the bad release/);
  for (const world of [failed, short]) {
    assert.deepEqual([world.opened, world.requests], [[], []]);
    assert.match(world.text, /## Incident: not checked/);
  }
});

test('both versions may be the same, and the report says so', async () => {
  const { run, world } = pretend({ before: TAG });
  await run();
  assert.match(world.text, /Both are the same, so the good release brought nothing new/);
});

test('red if the bad release goes through', async () => {
  const world = await red({ bad: { errors: 0 } }, /Bad release: the bad version went through/);
  assert.equal(world.applied.length, 3, 'the wrong setting is taken back');
  assert.equal(world.promoted, 1, 'the good version comes back without steps');
  assert.match(world.text, /The wrong setting: taken back, and everything is healthy/);
  assert.match(world.text, /Until it is taken back, every request gets a 503/);
  assert.ok(world.time < UNTIL.end);
  await red({ bad: { goes: 'through' } }, /Bad release: the bad version went through/);
});

test('red if the bad release stops for another reason than its numbers', async () => {
  for (const [bad, expected] of [
    [{ ready: false }, /not because of its numbers: it was not stopped by a question to Prometheus.*180 seconds/],
    [{ analysis: { errors: { phase: 'Error', measurements: [{ phase: 'Error', message: 'connection refused' }] } } }, /no usable answer after 10 percent to the question "errors"\. connection refused/],
    [{ analysis: { errors: { phase: 'Failed', measurements: [{ value: '[]' }] } } }, /no usable answer/],
    [{ analysis: { errors: { phase: 'Failed', measurements: [{ value: '[NaN]' }] } } }, /no usable answer/],
    [{ analysis: { requests: { phase: 'Failed', measurements: [{ value: '[7]' }] } } }, /not because of its numbers: too few requests after 10 percent: 7, at least 20 are needed/],
  ]) {
    const world = await red({ bad }, expected);
    assert.equal(world.applied.length, 3);
    assert.match(world.text, /taken back, and everything is healthy/);
  }
});

test('red if the good release does not go through, and then the bad one does not start', async () => {
  for (const [good, expected] of [
    [{ errors: 0.2 }, /Good release: stopped after 10 percent: the share of errors was/],
    [{ slow: 0.2 }, /Good release: stopped after 10 percent: the time that 95 percent stay below was 900 ms, allowed is at most 500 ms/],
    [{ ready: false }, /Good release: it was not stopped by a question/],
    [{ asks: false }, /it went through with 0 good analyses, not 2/],
  ]) {
    const world = await red({ good }, expected);
    assert.equal(world.applied.length, 1);
    assert.match(world.text, /The wrong setting: never used/);
  }
  await red({ image: `${IMAGE}:other` }, /another version was released/);
});

test('red with "too few requests" if the load program sends too little', async () => {
  const world = await red({ rate: 1 }, /Good release: too few requests after 10 percent: \d+, at least 20 are needed/);
  assert.match(world.text, /\*\*no\*\*/);
  await red({ rate: 0 }, /the first measurement took too long/);
});

test('red if the old version loses requests while the bad one is taken back', async () => {
  const world = await red({ bad: { lost: 0.03 } }, /Bad release: stopped after 10 percent.*But too many requests failed outside the new version: [23][\d.]* %, at most 1 %/);
  assert.equal(world.applied.length, 3);
  await red({ good: { lost: 0.05 } }, /Good release: too many requests failed/);
});

test('red if a stored incident disappears during a release, although Prometheus sees no error', async () => {
  const good = await red({ good: { gone: 0.45 } }, /Good release: too many requests failed: 4\d[\d.]* %, at most 1 % are allowed/);
  assert.match(good.text, /Requests that failed: (\d+) of \d+, \1 of them lost, so 4/);
  assert.equal(good.applied.length, 1, 'the bad release does not start');
  const bad = await red({ bad: { gone: 0.03 } }, /Bad release: stopped after 10 percent.*But too many requests failed outside the new version: [23][\d.]* %, at most 1 %/);
  assert.match(bad.text, /Requests that failed outside the new version: (\d+) of \d+, \1 of them lost/);
  // The limit is the same as for every other failure.
  const { run, world } = pretend({ good: { gone: 0.005 } });
  await run();
  assert.match(world.text, /Requests that failed: (\d+) of \d+, \1 of them lost, so 0\.\d %/);
});

test('red if a release hangs, with the last state in the report, and the wrong setting is taken back', async () => {
  const good = await red({ good: { goes: 'hangs' } }, /Good release: it took too long\. The last state: running, 10 percent/);
  assert.ok(good.time <= UNTIL.good + 30_000);
  const bad = await red({ bad: { goes: 'hangs' } }, /Bad release: it took too long/);
  assert.equal(bad.applied.length, 3);
  assert.match(bad.text, /broken off/);
  assert.match(bad.text, /taken back, and everything is healthy/);
  const waiting = await red({ states: () => ({ ...GREEN, operationState: { phase: 'Running', message: 'waiting for the migrations' } }) }, /The last state: waiting, 0 percent.*Argo CD: .*waiting for the migrations/);
  assert.ok(waiting.time <= UNTIL.good);
});

test('red if Argo CD cannot install the new version, for example because the migrations failed', async () => {
  const world = await red({ states: (_, hash) => (hash === 'first' ? GREEN : { operationState: { phase: 'Failed', message: 'migrations failed' } }) }, /Argo CD could not install it, so no release started:.*migrations failed/);
  assert.ok(world.time < 2 * MINUTE);
});

test('red if the wrong setting cannot be taken back, and the report says so', async () => {
  const world = await red({ restores: false }, /taking the wrong setting back took too long: the app is Degraded/);
  assert.match(world.text, /no longer in the application in Argo CD, but the app was not healthy in time.*the old version gets all requests/);
});

test('red if the bad version went through and the good one does not come back in time, and the report says what a client sees', async () => {
  const world = await red({ bad: { errors: 0 }, returns: false }, /went through.*taking the wrong setting back took too long/);
  assert.equal(world.promoted, 1);
  assert.match(world.text, /no longer in the application in Argo CD, but the app was not healthy in time.*the bad version gets all requests, so every request gets a 503.*down ends it/);
  // Another version, because main has changed meanwhile, has not passed. So it does not come back at once.
  const other = await red({ bad: { errors: 0 }, comesBack: 'other' }, /taking the wrong setting back took too long/);
  assert.equal(other.promoted, undefined);
  // If the change back never arrives, that is something else.
  const refused = await red({ bad: { errors: 0 }, broken: [['apply', 8 * MINUTE]] }, /changing the application in Argo CD took too long/);
  assert.match(refused.text, /perhaps still in the application in Argo CD.*the bad version gets all requests/);
  const hanging = await red({ bad: { goes: 'hangs' }, broken: [['apply', 8 * MINUTE]] }, /changing the application/);
  assert.match(hanging.text, /perhaps still in the application in Argo CD.*a part of the requests/);
  const silent = await red({ broken: [['apply', 8 * MINUTE], ['rollouts', 6 * MINUTE + 30_000]] }, /it took too long/);
  // The last look showed the old version, but the bad one had already started. Since then, nobody knows.
  assert.match(silent.text, /perhaps still in the application in Argo CD.*nobody knows which version answers/);
});

test('another version, because main has changed, is not called the bad one', async () => {
  for (const other of [{}, { goes: 'hangs' }]) { // it goes through, or stays at 10 percent
    const world = await red({ comesBack: 'other', other }, /taking the wrong setting back took too long/);
    assert.match(world.text, /no longer in the application in Argo CD.*nobody knows which version answers/);
    assert.doesNotMatch(world.text, /the bad version (still )?gets/);
  }
});

test('an operation of Argo CD that failed before the change says nothing about the change', async () => {
  // The one of the bad release fails late, and is still what Argo CD shows when the change back begins. The next one is fine.
  const { run, world } = pretend({ operations: ({ startedAt }, { applied }) => (startedAt === 'after change 2' && applied.length === 3 ? { phase: 'Failed', message: 'an old problem' } : { phase: 'Succeeded' }) });
  await run();
  assert.match(world.text, /^# Releases: green/);
  const first = pretend({ operations: ({ startedAt }) => ({ phase: startedAt === 'at first' ? 'Failed' : 'Succeeded' }) });
  await first.run();
  // But the one of the change itself counts.
  await red({ operations: ({ startedAt }) => ({ phase: startedAt === 'after change 3' ? 'Failed' : 'Succeeded', message: 'a new problem' }) }, /taking the wrong setting back: .*a new problem/);
});

test('it never runs into the last 5 minutes of the hour', async () => {
  for (let left = 0; left <= 26; left += 1) {
    const { run, world } = pretend({ expires: left * MINUTE, good: { goes: left % 2 ? 'hangs' : undefined }, bad: { goes: 'hangs' } });
    await assert.rejects(run());
    if (left > 5) assert.ok(world.time <= left * MINUTE - RESERVED, `${left}: ${world.time}`);
    assert.ok(world.applied.length !== 2, `${left}: the wrong setting is never left without a try to take it back`);
    if (left < 14) assert.deepEqual(world.applied, [], `${left}`);
  }
  await red({ expires: 10 * MINUTE }, /nearly over: no time for the good release/);
  await red({ expires: null }, /the time when the hour is over is missing/);
});

test('missing numbers do not stop a release that is fine, but the first and the last must be there', async () => {
  const gap = pretend({ broken: [['--raw', 2 * MINUTE, 3 * MINUTE]] });
  await gap.run();
  assert.match(gap.world.text, /measurements are missing, so the charts leave them out/);
  await red({ broken: [['--raw', 2 * MINUTE]] }, /the last measurement took too long.*no route to host/);
  await red({ broken: [['logs']] }, /the first measurement took too long.*no route to host/);
  await red({ broken: [['analysisruns']] }, /the answers of Prometheus took too long/);
  await red({ broken: [['apply']] }, /changing the application in Argo CD took too long/);
  await red({ broken: [['rollouts']] }, /the app before the release took too long/);
  const late = pretend({ broken: [['apply', 0, MINUTE]] });
  await late.run();
});

test('it does not start from an app that is not healthy', async () => {
  const world = await red({ start: { phase: 'Degraded' } }, /the app before the release took too long: it is Degraded/);
  assert.deepEqual(world.applied, []);
});

test('requests that nobody counted, or too few of them, never pass', () => {
  const numbers = (errors) => ({ new: { answers: { 503: errors }, buckets: {} } });
  const samples = [{ load: { 200: 10 }, numbers: {} }, { load: { 200: 510, 503: 60, none: 2 }, numbers: numbers(60) }];
  const all = answersOf({ samples, isBad: true, hash: 'new' });
  assert.deepEqual([all.total, all.failed, problemOfAnswers(all)], [502, 2, undefined]);
  assert.match(problemOfAnswers(answersOf({ samples, isBad: false })), /too many requests failed: 11 %/);
  // The last measurement has no numbers of the load program, or none of Prometheus.
  for (const last of [{ numbers: numbers(60) }, { load: { 200: 510 } }]) {
    assert.match(problemOfAnswers(answersOf({ samples: [...samples, last], isBad: true, hash: 'new' })), /nobody knows how many requests failed/);
  }
  assert.match(problemOfAnswers(answersOf({ samples: [], isBad: false })), /nobody knows/);
  assert.match(problemOfAnswers(answersOf({ samples: [{ load: { 200: 1 } }, { load: { 200: 100 } }], isBad: false })), /too few requests: the load program sent only 99/);
  assert.equal(problemOfAnswers(answersOf({ samples: [{ load: { 200: 1 } }, { load: { 200: 101 } }], isBad: false })), undefined);
});

test('a lost incident counts from its first appearance on, and errors of the bad version never hide it', () => {
  const samples = (first, last, errors = 0) => [{ load: first, numbers: {} }, { load: last, numbers: { new: { answers: { 503: errors }, buckets: {} } } }];
  const numbersOf = (list, isBad = false) => { const { total, failed, lost } = answersOf({ samples: list, isBad, hash: 'new' }); return { total, failed, lost }; };
  assert.deepEqual(numbersOf(samples({ 200: 10 }, { 200: 510, lost: 6 })), { total: 506, failed: 6, lost: 6 });
  assert.match(problemOfAnswers(answersOf({ samples: samples({ 200: 10 }, { 200: 510, lost: 6 }), isBad: false })), /too many requests failed: 1\.2 %/);
  // What was lost before the release does not belong to it, and a 404 that is not "lost" is no failure.
  assert.deepEqual(numbersOf(samples({ 200: 10, lost: 4, 404: 3 }, { 200: 510, lost: 6, 404: 9 })), { total: 508, failed: 2, lost: 2 });
  assert.deepEqual(numbersOf(samples({ 200: 10 }, { 200: 510 })), { total: 500, failed: 0, lost: 0 });
  // Prometheus can have counted a few more errors than the load program has seen.
  assert.deepEqual(numbersOf(samples({ 200: 10 }, { 200: 510, 503: 60, lost: 9 }, 62), true), { total: 507, failed: 9, lost: 9 });
  assert.deepEqual(numbersOf(samples({ 200: 10 }, { 200: 510, 503: 60, none: 2, lost: 9 }, 60), true), { total: 511, failed: 11, lost: 9 });
});

test('the bad release does not start without enough time, although the good one was fine', async () => {
  // Argo CD refuses the change at first, so the good release ends late.
  const world = await red({ expires: 14 * MINUTE + 30_000, broken: [['apply', 0, 20_000]] }, /nearly over: no time for the bad release/);
  assert.equal(world.applied.length, 1);
  assert.match(world.text, /## 1\. Good release: went through/);
});

test('a counter that starts again at 0 goes on, and one that is gone stays', () => {
  const add = createCounter();
  [5, 9, 2, 3].forEach((value) => add('a', value));
  assert.equal(add('b', 1).get('a'), 12);
});

test('a state that Argo Rollouts has not looked at yet says nothing about the new version', () => {
  const rollout = (generation, status) => ({ metadata: { generation }, status: { observedGeneration: '2', currentPodHash: 'new', stableRS: 'new', phase: 'Healthy', ...status } });
  assert.equal(placeOf(rollout(3), 'old').place, 'waiting');
  assert.equal(placeOf(rollout(2), 'old').place, 'through');
  assert.equal(placeOf(rollout(2), 'new').place, 'waiting');
  assert.equal(placeOf({ metadata: { generation: 1 } }, 'new').place, 'waiting');
  assert.equal(placeOf(rollout(2, { stableRS: 'old', abort: true, canary: { weights: { canary: { weight: 10 } } } }), 'old').place, 'running', 'not before the old one has all requests');
  assert.equal(reasonOf([], undefined).byNumbers, false);
});

test('the limits fit into the job, into the sign-in, and to the steps in the chart', () => {
  const workflow = readFileSync(new URL('../.github/workflows/environment-job.yml', import.meta.url), 'utf8');
  const [, job] = /^ {2}releases:[^]*?timeout-minutes: (\d+)/m.exec(workflow);
  // Also if every step before the script uses all its time.
  const { steps } = parse(workflow).jobs.releases;
  const [upload, script, ...earlier] = steps.toReversed();
  assert.equal(script.run, 'node scripts/releases.js');
  assert.ok(earlier.length === 3 && earlier.every((step) => step['timeout-minutes'] > 0), 'every step has a limit, so a late start does not delay "wait"');
  assert.ok([upload, ...earlier].reduce((all, step) => all + step['timeout-minutes'], 0) * MINUTE + UNTIL.end <= Number(job) * MINUTE);
  assert.ok(earlier.reduce((all, step) => all + step['timeout-minutes'], 0) * MINUTE < RESERVED);
  assert.ok(UNTIL.good < UNTIL.bad && UNTIL.bad < UNTIL.restore && UNTIL.restore < UNTIL.end);
  const pauses = STEPS.filter(({ pause }) => pause).map(({ pause: { duration } }) => Number(/^(\d+)m$/.exec(duration)[1]) * MINUTE);
  assert.deepEqual(pauses, [2 * MINUTE, 2 * MINUTE]);
  assert.ok(NEEDS.good >= pauses[0] + pauses[1] + 90_000 && NEEDS.bad >= pauses[0] + 90_000);
  assert.ok(UNTIL.bad - UNTIL.good >= NEEDS.bad && UNTIL.restore - UNTIL.bad >= 2 * MINUTE);
  // After the latest end of the good release, the incident still has its time, and then the bad one. 11 seconds for a last try to open the tunnel, 30 to close it.
  assert.ok(UNTIL.good + NEEDS.incident + INCIDENT.before + NEEDS.bad <= UNTIL.bad && INCIDENT.before >= 41_000);
});
