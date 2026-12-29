// Runs scripts/deploy.js against a pretend AWS, a pretend cluster and a pretend gateway.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { render } from '../scripts/charts.js';
import { read } from '../scripts/check-charts.js';
import { ask, createDeploy, createKubectl, isRunning, safe, stateOf, testGateway, UNTIL } from '../scripts/deploy.js';
import { checkImage, readBefore, readIncidentAi, readVersion } from '../scripts/version.js';

const MINUTE = 60_000;
const TAG = 'a1'.repeat(20);
const AI_TAG = 'c3'.repeat(20);
const AI_IMAGE = `ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/incident-ai:${AI_TAG}`;
const GREEN = { sync: { status: 'Synced' }, health: { status: 'Healthy' }, operationState: { phase: 'Succeeded' } };
const refusal = (code) => Object.assign(new Error(`could not check: An error occurred (${code})`), { code });
const items = (list) => JSON.stringify({ items: list });
const pod = (name, namespace, status, image = `ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/notes-api:${TAG}`) =>
  ({ metadata: { name, namespace }, spec: { containers: [{ image }] }, status });
const gateway = (status, message) => [{ metadata: { name: 'notes-api' }, status: { conditions: [{ type: 'Accepted', status: 'True' }, { type: 'Programmed', status, message }] } }];
const route = (weight) => [{ metadata: { name: 'incident-ai' }, spec: { rules: [{ backendRefs: [{ name: 'incident-ai', weight: 100 }] }] } }, { metadata: { name: 'notes-api' }, spec: { rules: [{ backendRefs: [{ name: 'notes-api', weight: 100 - weight }, { name: 'notes-api-canary', weight }] }] } }];
const READY = { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] };

// states: what Argo CD says about an application, once it is installed. answers: what else the cluster says, by kind.
// refuses: a kubectl command that fails, as often as the number says. Time only passes while the script sleeps.
function pretend({ states = {}, answers = {}, refuses = {}, database = {}, image = {}, tunnels = [], send, test: through = async () => {}, version = () => TAG, before = version, incidentAi = () => ({ version: AI_TAG, before: AI_TAG }) } = {}) {
  const world = { time: 0, applied: [], asked: [], asks: [], logs: [], open: 0, opened: [], tested: 0 };
  const installed = new Set();
  const aws = (service, command, ...args) => {
    world.asked.push([service, command, ...args].join(' '));
    if (command === 'describe-images') {
      if (image instanceof Error) throw image;
      return { imageDetails: [image] };
    }
    assert.equal(command, 'describe-db-instances');
    return { DBInstances: [{ Endpoint: { Address: 'DATABASE' }, MasterUserSecret: { SecretArn: 'arn:aws:secretsmanager:us-east-2:ACCOUNT:secret:rds!db-some-id-AbC123' }, ...database }] };
  };
  const kubectl = (args, { input, timeout } = {}) => {
    const command = args.join(' ');
    world.asked.push(command);
    world.asks.push({ command, time: world.time, timeout });
    const [name] = Object.entries(refuses).find(([part, number]) => command.includes(part) && number > 0) ?? [];
    if (name) {
      refuses[name] -= 1;
      throw new Error('could not check: kubectl: Unauthorized');
    }
    if (args[0] === 'apply') {
      world.applied.push(input);
      for (const [, app] of input.matchAll(/"kind":"Application","metadata":\{"name":"([\w-]+)"/g)) installed.add(app);
      return '';
    }
    if (args[0] === 'logs') return answers.logs ?? '';
    const [, kind] = args;
    if (kind === 'applications.argoproj.io') return items([...installed].map((app) => ({ metadata: { name: app }, status: states[app] ?? GREEN })));
    const normal = { pods: [pod('app-1', 'notes-api', READY), pod('app-2', 'notes-api', READY)], 'gateways.gateway.networking.k8s.io': gateway('True'), 'httproutes.gateway.networking.k8s.io': route(0) };
    // The copies of incident-ai are asked for on their own.
    if (command.startsWith('get pods') && args.includes('incident-ai')) return items(answers.ai ?? [pod('ai-1', 'incident-ai', READY, AI_IMAGE), pod('ai-2', 'incident-ai', READY, AI_IMAGE)]);
    const answer = answers[kind] ?? normal[kind] ?? [];
    return items(typeof answer === 'function' ? answer(world) : answer);
  };
  // tunnels: why the first ones end at once, in their order. All others work.
  kubectl.tunnel = () => {
    const problem = tunnels[world.opened.length];
    world.opened.push(world.time);
    if (problem instanceof Error) throw problem;
    world.open += 1;
    assert.equal(world.open, 1, 'never two at once: they use the same port');
    return { problem: () => problem && 'it ended with code 1', complaint: () => problem ?? '', close: async () => { world.open -= 1; } };
  };
  const applications = ['external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus', 'notes-api', 'incident-ai'].map((name) => JSON.stringify({ kind: 'Application', metadata: { name } }));
  const operations = createDeploy({
    account: 'ACCOUNT', aws, kubectl, version, before, incidentAi,
    renderChart: (chart, settings) => {
      if (settings) world.settings = settings;
      return chart === 'applications' ? ['{"kind":"AppProject","metadata":{"name":"notes-api"}}', ...applications].join('\n---\n') : `chart ${chart}`;
    },
    send: send ?? (async () => ({ status: 404, text: '' })), test: async (...args) => { world.tested += 1; return through(...args); },
    sleep: async (time) => { world.time += time; }, clock: () => world.time, log: (line) => world.logs.push(line),
  });
  const log = () => world.logs.join('\n');
  return { ...operations, world, log, installed };
}

test('deploy installs in the right order and tests through the gateway', async () => {
  const { deploy, world, log } = pretend();
  await deploy();
  assert.deepEqual(world.applied.map((text) => text.match(/chart [\w-]+|(?<="name":")[\w-]+/g)), [
    ['chart base'], ['chart argo-cd'], ['notes-api', 'external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus'], ['notes-api'], ['incident-ai'],
  ]);
  assert.deepEqual(world.settings, { registry: 'ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/notes-api', databaseHost: 'DATABASE', databaseSecret: 'rds!db-some-id', version: TAG, release: 'first', 'incidentAi.version': AI_TAG, 'incidentAi.release': 'first' });
  assert.match(world.asked[0], new RegExp(`^ecr describe-images --repository-name notes-api --image-ids imageTag=${TAG}$`));
  assert.match(world.asked[1], new RegExp(`^ecr describe-images --repository-name incident-ai --image-ids imageTag=${AI_TAG}$`));
  assert.deepEqual([world.tested, world.opened.length, world.open], [1, 1, 0]);
  assert.match(log(), /The test through the gateway passed/);
  assert.ok(world.asked.every((command) => !/secret/i.test(command)), 'nothing asks the cluster for a secret');
});

test('deploy refuses at once if nobody has chosen a version', async () => {
  const text = (version) => `version: "${version}"\n`;
  assert.equal(readVersion(text(TAG)), TAG);
  assert.throws(() => readVersion(text('0'.repeat(40))), /nobody has chosen a version/);
  for (const wrong of [text('main'), text('a1b2c3'), 'version: 1\n', '', text(TAG.toUpperCase()), `# ${text(TAG)}`, text(TAG) + text(TAG)]) assert.throws(() => readVersion(wrong), /not a full commit id/, wrong);
  const { deploy, world } = pretend({ version: () => readVersion(text('0'.repeat(40))) });
  await assert.rejects(deploy(), /nobody has chosen a version.*README/);
  assert.deepEqual([world.applied, world.time], [[], 0]);
});

test('deploy installs the version before, and refuses if one of the two is not there', async () => {
  const BEFORE = 'b2'.repeat(20);
  const image = `ACCOUNT.dkr.ecr.us-east-2.amazonaws.com/notes-api:${BEFORE}`;
  const { deploy, world, log } = pretend({ before: () => BEFORE, answers: { pods: [pod('app-1', 'notes-api', READY, image)] } });
  await deploy();
  assert.deepEqual(world.asked.filter((each) => each.startsWith('ecr')).map((each) => each.split('=')[1]), [TAG, BEFORE, AI_TAG]);
  assert.deepEqual([world.settings.version, world.settings.release], [BEFORE, 'first']);
  assert.match(log(), new RegExp(`in the version ${BEFORE}`));
  await assert.rejects(pretend({ before: () => BEFORE }).deploy(), /another version runs, not b2b2/);

  const text = (each) => `version: "${TAG}"\nbefore: "${each}"\n`;
  assert.deepEqual([readVersion(text(BEFORE)), readBefore(text(BEFORE))], [TAG, BEFORE]);
  assert.throws(() => readBefore(text('0'.repeat(40))), /nobody has chosen a version/);
  assert.throws(() => readBefore(`version: "${TAG}"\n`), /the version before in .* is not a full commit id/);
});

test('deploy installs the version before of incident-ai, after notes-api, and is red if it does not run', async () => {
  const BEFORE = 'd4'.repeat(20);
  const incidentAi = () => ({ version: AI_TAG, before: BEFORE });
  const image = AI_IMAGE.replace(AI_TAG, BEFORE);
  const { deploy, world, log } = pretend({ incidentAi, answers: { ai: [pod('ai-1', 'incident-ai', READY, image)] } });
  await deploy();
  assert.deepEqual(world.asked.filter((each) => each.includes('--repository-name incident-ai')).map((each) => each.split('=')[1]), [AI_TAG, BEFORE]);
  assert.equal(world.settings['incidentAi.version'], BEFORE);
  assert.match(log(), new RegExp(`incident-ai runs, in the version ${BEFORE}`));
  await assert.rejects(pretend({ incidentAi }).deploy(), /another version runs, not d4d4/);

  const broken = pretend({ states: { 'incident-ai': { ...GREEN, health: { status: 'Degraded', message: 'a copy does not start' } } } });
  await assert.rejects(broken.deploy(), /took too long: incident-ai is Synced, Degraded, Succeeded\. a copy does not start/);
  assert.equal(broken.world.tested, 0);
  // Without a healthy notes-api, incident-ai is not even installed.
  const alone = pretend({ states: { 'notes-api': { ...GREEN, health: { status: 'Degraded' } } } });
  await assert.rejects(alone.deploy(), /notes-api took too long/);
  assert.ok(!alone.installed.has('incident-ai'));
  const missing = pretend({ incidentAi: () => readIncidentAi(`version: "${'0'.repeat(40)}"\n`) });
  await assert.rejects(missing.deploy(), /nobody has chosen a version of incident-ai yet: cluster\/incident-ai\/version\.yaml/);
  assert.deepEqual(missing.world.applied, []);
});

test('deploy names the version that the registry no longer has', async () => {
  const { deploy, world } = pretend({ image: refusal('ImageNotFoundException') });
  await assert.rejects(deploy(), new RegExp(`the registry has no image with the tag ${TAG}`));
  assert.deepEqual(world.applied, []);
  await assert.rejects(pretend({ image: refusal('AccessDeniedException') }).deploy(), /AccessDeniedException/);
  for (const answer of [{}, { imageDetails: [] }]) assert.throws(() => checkImage(() => answer, TAG), /could not check: AWS gave no image/);
  for (const database of [{ Endpoint: undefined }, { MasterUserSecret: undefined }]) await assert.rejects(pretend({ database }).deploy(), /does not say where the database/);
});

test('failed migrations end deploy at once, with the reason, and no request is made', async () => {
  const { deploy, world, log } = pretend({
    states: { 'notes-api': {
      sync: { status: 'OutOfSync' }, health: { status: 'Missing' },
      operationState: { phase: 'Failed', message: 'one or more synchronization tasks completed unsuccessfully', syncResult: { resources: [
        { kind: 'Job', name: 'migrations', hookPhase: 'Failed', message: 'Job has reached the specified backoff limit' }, { kind: 'SecretStore', name: 'aws', status: 'Synced' },
      ] } },
    } },
    answers: { logs: 'Migrations failed: relation exists\n::set-output name=x::y\n' },
  });
  await assert.rejects(deploy(), /notes-api is OutOfSync, Missing, Failed.*The environment stays until its hour is over/);
  assert.ok(world.time < MINUTE, 'it does not wait for something that has failed');
  assert.equal(world.tested, 0);
  assert.match(log(), /notes-api: Job migrations: Job has reached the specified backoff limit/);
  assert.match(log(), /- Migrations failed: relation exists/);
  assert.doesNotMatch(log(), /::|SecretStore/);
});

test('a password that does not arrive ends deploy at the limit, with the reason', async () => {
  // The form that Argo CD 3.6.7 gives with controller.resource.health.persist: controller/health.go, controller/appcontroller.go
  // and gitops-engine/pkg/sync/sync_context.go. Without that setting, the resources have no health. The next test checks it.
  const parts = { group: 'external-secrets.io', version: 'v1', namespace: 'notes-api' };
  const waiting = {
    sync: { status: 'OutOfSync' }, health: { status: 'Degraded', message: 'Caused by external-secrets.io/ExternalSecret:notes-api/database' },
    operationState: {
      phase: 'Running', message: 'one or more synchronization tasks completed unsuccessfully. Retrying attempt #1 at 2026-01-31T12:10:00Z.',
      syncResult: { resources: [{ ...parts, kind: 'ExternalSecret', name: 'database', status: 'Synced', hookPhase: 'Failed', syncPhase: 'Sync', message: 'could not get secret data from provider' }] },
    },
    resources: [
      { ...parts, kind: 'SecretStore', name: 'aws', status: 'Synced', health: { status: 'Healthy', message: 'store validated' } },
      { ...parts, kind: 'ExternalSecret', name: 'database', status: 'Synced', health: { status: 'Degraded', message: 'could not get secret: AccessDenied' } },
      { version: 'v1', kind: 'Service', namespace: 'notes-api', name: 'notes-api', status: 'OutOfSync' },
    ],
  };
  const { deploy, world, log } = pretend({ states: { 'notes-api': waiting } });
  await assert.rejects(deploy(), /notes-api took too long: notes-api is OutOfSync, Degraded, Running/);
  assert.ok(world.time > UNTIL.tools && world.time <= UNTIL.app, `${world.time}`);
  assert.match(log(), /ExternalSecret database is Degraded: could not get secret: AccessDenied/);
  assert.match(log(), /ExternalSecret database: could not get secret data from provider/);
  assert.match(log(), /Caused by external-secrets\.io\/ExternalSecret:notes-api\/database/);
  assert.doesNotMatch(log(), /SecretStore|Service/);
});

test('a message that was cut inside the account number is cleaned before other text follows it', async () => {
  const account = '1234'.repeat(3);
  const cut = `no access to arn:aws:iam::${account.slice(0, 9)}`;
  const before = process.env.AWS_ACCOUNT_ID;
  process.env.AWS_ACCOUNT_ID = account;
  try {
    const { text } = stateOf({ status: { operationState: { message: cut }, health: { status: 'Degraded', message: `${cut}...` }, conditions: [{ message: cut }, { message: 'the end' }] } });
    assert.match(text, /no access to .*\*\*\*\. .*the end$/);
    assert.doesNotMatch(text, /1234/);

    const crashed = { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: cut }], containerStatuses: [{ name: 'app', state: { terminated: { reason: 'Error', message: cut, exitCode: 1 } } }] };
    const part = { kind: 'Job', name: 'migrations' };
    const { deploy, log } = pretend({
      states: { 'notes-api': { operationState: { phase: 'Failed', message: cut, syncResult: { resources: [{ ...part, status: 'SyncFailed', message: cut }] } }, resources: [{ ...part, health: { status: 'Degraded', message: cut } }] } },
      answers: { pods: [pod('app-1', 'notes-api', crashed)], events: [{ involvedObject: { kind: 'Pod', name: 'app-1' }, reason: cut, message: cut }] },
    });
    await assert.rejects(deploy(), (error) => { assert.doesNotMatch(error.message, /1234/); return true; });
    assert.match(log(), /app: Error no access to .* code 1/);
    assert.doesNotMatch(log(), /1234/);
    // The same for an answer of AWS, and for one of kubectl.
    const refused = pretend({ image: new Error(`could not check: ${cut}`) });
    await assert.rejects(refused.deploy(), (error) => { assert.match(error.message, /no access.*The environment stays/); assert.doesNotMatch(error.message, /1234/); return true; });
  } finally {
    if (before === undefined) delete process.env.AWS_ACCOUNT_ID; else process.env.AWS_ACCOUNT_ID = before;
  }
});

test('Argo CD writes the health of each part into the application, where the diagnosis looks for it', () => {
  const settings = read(render('argo-cd')).find(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === 'argocd-cmd-params-cm');
  assert.equal(settings.data['controller.resource.health.persist'], 'true');
});

test('deploy names pods that do not start, and the last warnings', async () => {
  const waiting = { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: 'Insufficient memory' }], containerStatuses: [{ name: 'app', state: { waiting: { reason: 'ImagePullBackOff', message: 'no such image' } } }] };
  const crashed = { phase: 'Running', containerStatuses: [{ name: 'app', state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] };
  const event = (number) => ({ lastTimestamp: `2026-01-31T12:00:${number}Z`, involvedObject: { namespace: 'notes-api', kind: 'Pod', name: 'app-1' }, reason: 'BackOff', message: `number ${number}\n::error::x` });
  const { deploy, log } = pretend({
    states: { 'notes-api': { ...GREEN, health: { status: 'Degraded' } } },
    answers: {
      pods: [pod('app-1', 'notes-api', waiting), pod('app-2', 'notes-api', crashed), pod('app-3', 'notes-api', READY), pod('migrations-1', 'notes-api', { phase: 'Succeeded' }), pod('dns', 'kube-system', waiting)],
      events: Array.from({ length: 20 }, (_, index) => event(39 - index)),
    },
  });
  await assert.rejects(deploy(), /notes-api took too long/);
  assert.match(log(), /notes-api app-1 is Pending\. Insufficient memory; app: ImagePullBackOff no such image/);
  assert.match(log(), /app-2 is Running\. app: CrashLoopBackOff; app: OOMKilled code 137/);
  assert.doesNotMatch(log(), /app-3|migrations-1|dns|::/);
  assert.match(log(), /number 39/);
  assert.doesNotMatch(log(), /number 24/, 'only the last 15');
});

test('deploy also ends when the diagnosis gets no answer, or when there is no time for it', async () => {
  const failed = { 'notes-api': { operationState: { phase: 'Error' } } };
  const { deploy, log } = pretend({ states: failed, refuses: { events: 9, logs: 9 } });
  await assert.rejects(deploy(), /notes-api is unknown, unknown, Error/);
  assert.match(log(), /The last warnings: could not check/);
  assert.match(log(), /The migrations: could not check/);

  const late = pretend({ states: failed, version: () => { late.world.time = UNTIL.diagnosis; return TAG; } });
  await assert.rejects(late.deploy());
  assert.doesNotMatch(late.log(), /What Argo CD says/);
});

test('a cluster that refuses GitHub at first is asked again, but not for ever', async () => {
  const { deploy, world } = pretend({ refuses: { apply: 3 } });
  await deploy();
  assert.equal(world.time, 30_000 + 1000); // and 1 second for the tunnel
  const never = pretend({ refuses: { apply: Infinity } });
  await assert.rejects(never.deploy(), /installing the namespaces and the quotas took too long: could not check.*Unauthorized/);
  assert.ok(never.world.time <= UNTIL.argo);
  // An unanswered question is never a pass.
  await assert.rejects(pretend({ refuses: { 'get applications': Infinity } }).deploy(), /took too long: could not check/);
});

test('deploy is red if something is only almost green, or another version runs', async () => {
  for (const [name, change, expected] of [
    ['external-secrets', { sync: { status: 'OutOfSync' } }, /external-secrets is OutOfSync/],
    ['envoy-gateway', { health: { status: 'Progressing' } }, /envoy-gateway is Synced, Progressing/],
    ['notes-api', { operationState: undefined }, /notes-api is Synced, Healthy, not started/],
  ]) await assert.rejects(pretend({ states: { [name]: { ...GREEN, ...change } } }).deploy(), expected);
  const other = pretend({ answers: { pods: [pod('app-1', 'notes-api', READY, 'REGISTRY/notes-api:other')] } });
  await assert.rejects(other.deploy(), /another version runs, not a1a1/);
  assert.equal(stateOf(undefined).done, false);
  const notReady = pretend({ answers: { 'deployments,statefulsets,jobs': [{ kind: 'Deployment', metadata: { name: 'argocd-redis', generation: 1 }, spec: { replicas: 1 } }] } });
  await assert.rejects(notReady.deploy(), /Argo CD took too long: argocd-redis not ready/);
});

test('a workload runs only when its newest version is ready', () => {
  const deployment = (status, replicas = 1) => ({ kind: 'Deployment', metadata: { generation: 2 }, spec: { replicas }, status });
  assert.ok(isRunning(deployment({ observedGeneration: 2, updatedReplicas: 1, readyReplicas: 1 })));
  assert.ok(isRunning(deployment({ observedGeneration: 2 }, 0)));
  for (const status of [undefined, {}, { observedGeneration: 1, updatedReplicas: 1, readyReplicas: 1 }, { observedGeneration: 2, updatedReplicas: 1 }, { observedGeneration: 2, readyReplicas: 1 }]) assert.ok(!isRunning(deployment(status)));
  assert.ok(isRunning({ kind: 'Job', status: { succeeded: 1 } }));
  assert.ok(!isRunning({ kind: 'Job', status: { failed: 1 } }));
});

test('deploy waits for the gateway, and is red if it never gets ready', async () => {
  const late = pretend({ answers: { 'gateways.gateway.networking.k8s.io': ({ time }) => gateway(time >= 30_000 ? 'True' : 'False') } });
  await late.deploy();
  assert.deepEqual([late.world.opened.length, late.world.tested], [1, 1]);
  assert.ok(late.world.opened[0] >= 30_000, 'no tunnel before the gateway is ready');
  for (const [answer, expected] of [[gateway('False', 'No addresses have been assigned'), /the gateway took too long: the gateway is not ready\. No addresses/], [[], /the gateway took too long/]]) {
    const { deploy, world } = pretend({ answers: { 'gateways.gateway.networking.k8s.io': answer } });
    await assert.rejects(deploy(), expected);
    assert.deepEqual([world.opened, world.time <= UNTIL.gateway], [[], true]);
  }
});

test('applications that turn green at the last moment leave the gateway its own time', async () => {
  // The last question about them is 10 seconds before the limit.
  const states = { get 'notes-api'() { return late.world.time >= UNTIL.app - 10_000 ? GREEN : { ...GREEN, health: { status: 'Progressing' } }; } };
  const late = pretend({ states, refuses: { 'get pods': 1, 'get gateways': 1 } });
  await late.deploy();
  assert.equal(late.world.tested, 1);
  assert.ok(late.world.opened[0] > UNTIL.app && late.world.opened[0] < UNTIL.gateway, `${late.world.opened}`);
  // A question that hangs cannot use up the time of the next part.
  for (const { command, time, timeout } of late.world.asks.filter((each) => each.command.startsWith('get '))) {
    const limit = [UNTIL.argo, UNTIL.tools, UNTIL.app, UNTIL.gateway].find((each) => time < each);
    assert.ok(timeout > 0 && time + timeout <= (/gateways|get pods/.test(command) ? UNTIL.gateway : /applications/.test(command) ? UNTIL.app : limit), `${command} at ${time} for ${timeout}`);
  }
});

test('a tunnel that breaks is opened again', async () => {
  const { deploy, world } = pretend({ tunnels: ['error: unable to forward port because pod is not running', new Error('could not check: AWS')] });
  await deploy();
  assert.deepEqual([world.opened.length, world.open, world.tested], [3, 0, 1]);
  // One that runs but lets nothing through is replaced too.
  const silent = pretend({ send: async () => { if (silent.world.opened.length < 2) throw new Error('socket hang up'); return { status: 404, text: '' }; } });
  await silent.deploy();
  assert.deepEqual([silent.world.opened.length, silent.world.open], [2, 0]);
});

test('a tunnel that never works makes deploy red, with what kubectl said last, and none stays open', async () => {
  const broken = pretend({ tunnels: Array(99).fill('error: lost connection to pod') });
  await assert.rejects(broken.deploy(), /no tunnel to the gateway: it ended with code 1\. error: lost connection to pod/);
  assert.ok(broken.world.opened.length > 5 && broken.world.opened.length < 30, `${broken.world.opened.length}`);
  assert.ok(broken.world.time > MINUTE && broken.world.time <= 2 * MINUTE);

  const refused = pretend({ send: async () => { throw new Error('connect ECONNREFUSED'); } });
  await assert.rejects(refused.deploy(), /no tunnel to the gateway: connect ECONNREFUSED/);
  assert.deepEqual([broken.world.open, refused.world.open, refused.world.tested], [0, 0, 0]);

  const failing = pretend({ test: async () => { throw new Error('the test through the gateway failed: x'); } });
  await assert.rejects(failing.deploy(), /the test through the gateway failed: x/);
  assert.equal(failing.world.open, 0);
});

// A gateway like ours: only /incidents, /summaries and /investigations, it tidies up paths, and it adds the address of the client. Behind it, an app like ours.
// tidy: false for no path, or a function that says for which. stored: what the app makes of a new incident.
// trusts: which entry of X-Forwarded-For the app takes. Changes make it wrong on purpose.
async function withGateway(changes, use) {
  const { limit = 10, trusts = (list) => list.at(-1), isOpen = (path) => /^\/incidents(\/|$)/.test(path), before = {}, tidy: tidies = true, summaries, investigations, created = 201, stored = (incident) => incident } = changes;
  const counts = { ...before };
  const incidents = [];
  const server = createServer(async (incoming, answer) => {
    const say = (status, body = '', headers = {}) => answer.writeHead(status, headers).end(body);
    const tidy = typeof tidies === 'function' ? tidies(incoming.url) : tidies;
    const path = tidy ? new URL(incoming.url.replaceAll('\\', '/'), 'http://x').pathname : incoming.url;
    if (path === '/summaries') return summaries ? say(...summaries) : say(404, '{"error":"not_found"}');
    if (path === '/investigations') return investigations ? say(...investigations) : say(404, '{"error":"not_found"}');
    if (!isOpen(path)) return say(404);
    if (/metrics|ready|health/.test(path)) return say(tidy ? 404 : 200, 'inner page');
    const client = trusts([...(incoming.headers['x-forwarded-for']?.split(', ') ?? []), '127.0.0.1']);
    counts[client] = (counts[client] ?? 0) + 1;
    if (counts[client] > limit) return say(429, '{"error":"rate_limited"}', { 'retry-after': '7' });
    if (incoming.method === 'POST') {
      let text = '';
      for await (const part of incoming) text += part;
      const { title, severity } = JSON.parse(text);
      if (!title || !['low', 'medium', 'high'].includes(severity)) return say(400, '{"error":"invalid"}');
      const incident = { id: incidents.length + 1, title, severity, status: 'open', startedAt: '2026-01-31T12:00:00Z', resolvedAt: null };
      incidents.push(stored(incident));
      return say(created, JSON.stringify(incident));
    }
    if (path === '/incidents') return say(200, JSON.stringify(incidents));
    const incident = incidents[Number(/^\/incidents\/(\d+)$/.exec(path)?.[1]) - 1];
    return incident ? say(200, JSON.stringify({ ...incident, entries: [] })) : say(404, '{"error":"not_found"}');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  try {
    return await use((method, path, options) => ask(method, path, { ...options, port }), counts);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('the test through the gateway passes with a right gateway, and fails with every wrong one', async () => {
  await withGateway({}, (send) => testGateway(send));
  for (const [name, changes, expected] of [
    ['the limit is higher', { limit: 11 }, /one request too many gives 200/],
    ['the limit is lower', { limit: 9 }, /request 10 of 10 gives 429/],
    ['the app believes the client', { trusts: (list) => list[0] }, /a forged address gives 200/],
    ['everything is open', { isOpen: () => true }, /\/metrics gives 404 inner page/],
    ['a detour around the limits of the gateway', { tidy: false }, /\/incidents\/\.\.\/metrics gives 200 inner page, so it leads around/],
    ...['/../metrics', '/%2e%2e/metrics', '/..%2fmetrics', '\\..\\metrics', '/../ready', '/../health'].map((rest) => [`only the detour ${rest}`, { tidy: (url) => url !== `/incidents${rest}`, isOpen: (path) => /^\/incidents([/\\]|$)/.test(path) }, /\/incidents.* gives 200 inner page, so it leads around/]),
    ['more than /incidents', { isOpen: (path) => /^\/incidents/.test(path) }, /\/incidentsx gives 429 .*, not the 404 of the gateway/],
    ['also /notes', { isOpen: (path) => /^\/(notes|incidents)(\/|$)/.test(path) }, /\/notes gives 429 .*, not the 404 of the gateway/],
    ['also what is below /notes', { isOpen: (path) => /^\/(notes\/|incidents(\/|$))/.test(path) }, /\/notes\/1 gives 429 .*, not the 404 of the gateway/],
    ['no way to incident-ai', { summaries: [404] }, /the summary of an incident that does not exist gives 404 , not the 404 of incident-ai/],
    ['incident-ai without notes-api', { summaries: [503, '{"error":"incidents_unavailable"}'] }, /the summary of an incident that does not exist gives 503/],
    ['no way to the investigator', { investigations: [404] }, /the investigation of an incident that does not exist gives 404 , not the 404 of incident-ai/],
    ['incidents cannot be created', { created: 503 }, /creating an incident gives 503/],
    ['the incident is gone', { stored: () => undefined }, /reading the incident gives 404/],
    ['the incident has another title', { stored: (incident) => ({ ...incident, title: 'x' }) }, /reading the incident gives 200 .*, not what was created/],
    ['the incident has another time', { stored: (incident) => ({ ...incident, startedAt: '2026-01-31T12:00:01Z' }) }, /reading the incident gives 200 .*, not what was created/],
  ]) await assert.rejects(withGateway(changes, (send) => testGateway(send)), expected, name);
  await assert.rejects(withGateway({}, (send) => {
    let time = 0;
    return testGateway(send, { now: () => { time += 30_000; return time; } });
  }), /took almost a minute/);
});

test('the test through the gateway makes exactly the requests that the limit allows, and three more', async () => {
  for (const limit of [10, 300]) {
    const seen = [];
    await withGateway({ limit }, (send, counts) => testGateway(async (method, path, options) => {
      const answer = await send(method, path, options);
      seen.push(`${method} ${path.replace(/\d+$/, 'ID')} ${answer.status}`);
      return answer;
    }, { limit }).then(() => assert.deepEqual(counts, { '127.0.0.1': limit + 3 })));
    const counted = seen.filter((each) => !each.endsWith(' 404'));
    assert.deepEqual([counted[0], [...new Set(counted.slice(1, limit))], counted.slice(limit)], ['POST /incidents 201', ['GET /incidents/ID 200'], Array(3).fill('GET /incidents 429')]);
  }
});

test('the test through the gateway also works with a high limit, and never makes more requests at once than it needs', async () => {
  await withGateway({ limit: 300 }, (send) => testGateway(send, { limit: 300 }));
  await assert.rejects(withGateway({ limit: 301 }, (send) => testGateway(send, { limit: 300 })), /one request too many gives 200/);
  await assert.rejects(withGateway({ limit: 299 }, (send) => testGateway(send, { limit: 300 })), /request 300 of 300 gives 429/);
  let open = 0;
  let most = 0;
  await withGateway({ limit: 300 }, (send) => testGateway(async (...all) => {
    open += 1;
    most = Math.max(most, open);
    try { return await send(...all); } finally { open -= 1; }
  }, { limit: 300 }));
  assert.equal(most, 10);
});

test('the test waits once for the limit of a run just before', async () => {
  const slept = [];
  await withGateway({ before: { '127.0.0.1': 10 } }, (send, counts) => testGateway(send, {
    sleep: async (time) => { slept.push(time); delete counts['127.0.0.1']; },
  }));
  assert.deepEqual(slept, [8000]);
});

test('the gateway gets the path exactly as the test writes it', async () => {
  const seen = [];
  const server = createServer((incoming, answer) => { seen.push(incoming.url); answer.end(); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const paths = ['/incidents/../metrics', '/incidents/%2e%2e/metrics', '/incidents\\..\\metrics'];
  for (const path of paths) await ask('GET', path, { port: server.address().port });
  server.close();
  assert.deepEqual(seen, paths);
});

test('the log contains no password, and no line that GitHub takes for a command', () => {
  assert.equal(safe('a\n::error::b\r##[group]c'), 'a : :error: :b ## [group]c');
  assert.equal(safe('connect to postgres://notes:made-up@host:5432/notes failed'), 'connect to postgres://***@host:5432/notes failed');
  assert.equal(safe('x'.repeat(900)).length, 400);
  assert.equal(safe(undefined), '');
});

test('addresses disappear before a text is cut, and times and versions stay', () => {
  const hosts = ['203.0.113.7', '203.0.113.7:443', '2600:1f16:abc:1::7', '::ffff:203.0.113.7', 'fe80:1:2:3:4:5:6:7', 'A1B2C3.gr7.us-east-2.eks.amazonaws.com', 'https://A1B2C3.gr7.us-east-2.eks.amazonaws.com:443/api', 'notes-api.a1b2c3.us-east-2.rds.amazonaws.com', 'ip-10-0-1-23.us-east-2.compute.internal'];
  for (const host of hosts) {
    const text = `dial tcp ${host}: i/o timeout`;
    assert.match(safe(text), /^dial tcp \(an address[^)]*\)[^ ]* i\/o timeout$/, host);
    // Cut anywhere, no part of it is left.
    for (let length = 1; length <= text.length; length += 1) assert.doesNotMatch(safe(text, length), /203|113|1f16|ffff|fe80|A1B2|a1b2|gr7|10-0/, `${host} ${length}`);
    for (const before of [380, 390, 395, 399]) assert.doesNotMatch(safe(`${'x'.repeat(before)} ${host}`), /203|2600|1f16|fe80|A1B|a1b|ip-/, `${host} after ${before}`);
  }
  // Kubernetes or kubectl has cut it already, after the region.
  assert.doesNotMatch(safe('no answer from https://A1B2C3.gr7.us-east-2.eks.amaz'), /A1B2C3/);
  for (const text of ['it took 9:00 of 14:30', 'at 2026-01-31T12:10:05Z', 'v3.13.7, 1.36.8 and 0.18.0', '12:10:05', 'us-east-2', 'result[0] <= 0.05', 'group/kind:notes-api/database']) assert.equal(safe(text), text);
});

test('the name and the tag of an image stay, so that everybody sees which version is missing, but not where it is', () => {
  const account = '1234'.repeat(3);
  const env = { AWS_ACCOUNT_ID: account };
  const text = `Back-off pulling image "${account}.dkr.ecr.us-east-2.amazonaws.com/notes-api:${TAG}" from 203.0.113.7:443`;
  assert.equal(safe(text, 400, env), `Back-off pulling image "(an address)/notes-api:${TAG}" from (an address)`);
  assert.equal(safe(`https://${account}.dkr.ecr.us-east-2.amazonaws.com/v2/notes-api/manifests/${TAG}: not found`, 400, env), `(an address)/v2/notes-api/manifests/${TAG}: not found`);
  for (let length = 1; length <= text.length; length += 1) {
    // Cut by us, and cut by Kubernetes before we get it. That can leave a part of the name only before the region.
    assert.doesNotMatch(safe(text, length, env), /1234|dkr|amazon|us-east|203/, `${length}`);
    assert.doesNotMatch(safe(text.slice(0, length), 400, env), /1234|amazon/, `${length}`);
  }
  // Only for images. Everything else in AWS disappears as a whole.
  assert.equal(safe('GET https://A1B2.gr7.us-east-2.eks.amazonaws.com/api/v1: refused'), 'GET (an address): refused');
});

// A link to a layer of an image, as the registry gives it: whoever has it can use it until it ends. All values are made up.
const SIGNED = ['X-Amz-Algorithm=made-up-one', 'X-Amz-Credential=made-up-two%2Fus-east-2%2Fs3', 'X-Amz-Date=made-up-three', 'X-Amz-Expires=made-up-four', 'X-Amz-Security-Token=made-up-five%3D%3D', 'X-Amz-SignedHeaders=made-up-six', 'X-Amz-Signature=made-up-seven'];
const LAYER = 'https://bucket.s3.us-east-2.amazonaws.com/some/layer';

test('nothing after the ? of a link to AWS stays, and what follows the link does', () => {
  const link = `${LAYER}?${SIGNED.join('&')}`;
  assert.equal(safe(`Get "${link}": i/o timeout`), 'Get "(an address)": i/o timeout');
  assert.equal(safe(`Get \\"${link}\\": i/o timeout`), 'Get \\"(an address)\\": i/o timeout');
  assert.equal(safe(`Get ${link}: i/o timeout`), 'Get (an address): i/o timeout');
  assert.equal(safe(`(see ${link}), then again`), '(see (an address)), then again');
  // Also other names, for example of older signatures.
  assert.equal(safe(`Get "${LAYER}?Signature=made-up&x-id=made-up": EOF`), 'Get "(an address)": EOF');
  const image = `(an address)/notes-api:${TAG}`;
  assert.equal(safe(`pulling "${'1234'.repeat(3)}.dkr.ecr.us-east-2.amazonaws.com/notes-api:${TAG}": Get "${link}": EOF`), `pulling "${image}": Get "(an address)": EOF`);
  // Other questions stay.
  for (const text of ['is it ready? no', 'GET /notes?limit=5: refused', 'a & b', 'code=137', 'replicas=2 of 3']) assert.equal(safe(text), text);
});

test('no value of a signed link stays, wherever the link is cut and however it is written', () => {
  const plain = `${LAYER}?${SIGNED.join('&')}`;
  const written = [plain, plain.toLowerCase(), plain.replaceAll('X-Amz-', 'X-AMZ-'), plain.replaceAll('&', '&amp;'), plain.replaceAll('&', '\\u0026'), encodeURIComponent(plain), plain.replaceAll('=', '%3d').replaceAll('&', '%26')];
  for (const link of written) {
    const text = `Get "${link}": i/o timeout`;
    for (let length = 1; length <= text.length; length += 1) {
      assert.doesNotMatch(safe(text, length), /made-|bucket/i, `cut by us: ${length} of ${link}`);
      assert.doesNotMatch(safe(text.slice(0, length)), /made-/i, `the end is missing: ${length} of ${link}`);
    }
    // The beginning is missing, up to the name of the last value. After that nothing says any more what the rest is.
    const last = link.lastIndexOf('made-up-seven');
    const sign = link.slice(0, last).match(/(?:=|%3d)$/i)[0].length;
    for (let start = 0; start < last - sign; start += 1) {
      const rest = safe(`${link.slice(start)}": i/o timeout`);
      assert.doesNotMatch(rest, /made-|-up-|seven/i, `the beginning is missing: ${start} of ${link}`);
      assert.match(rest, /": i\/o timeout$/);
    }
    // Also after other words, if the name of a parameter is whole.
    assert.equal(safe(`no answer from ${link.slice(link.search(/layer/))}: EOF`), 'no answer from (an address): EOF');
    assert.equal(safe(`no answer from ${link.slice(link.search(/x-amz-signature/i))}: EOF`), 'no answer from (an address): EOF');
    // Both are missing.
    for (let start = link.search(/x-amz-security/i); start < link.search(/made-up-five/i) - sign; start += 1) {
      for (let end = start + 1; end <= link.length; end += 1) assert.doesNotMatch(safe(link.slice(start, end)), /made-/i, `${start} to ${end} of ${link}`);
    }
    const inside = link.indexOf('made-up-five') + 3;
    for (let end = link.search(/x-amz-signedheaders/i); end <= link.length; end += 1) assert.doesNotMatch(safe(link.slice(inside, end)), /e-up-/, `from the middle of a value to ${end} of ${link}`);
  }
});

test('private values disappear before a text is cut, so that no part of them is left', () => {
  const account = '1234'.repeat(3);
  const env = { AWS_ACCOUNT_ID: account, TF_VAR_reader_arn: `arn:aws:iam::${account}:role/some/path/a-human` };
  const image = `Back-off pulling image "${account}.dkr.ecr.us-east-2.amazonaws.com/notes-api"`;
  const entry = `access-entry/notes-api/role/${account}/a-human/1 some/path/a-human`;
  for (let length = 1; length <= image.length; length += 1) assert.doesNotMatch(safe(image, length, env), /1234/, `${length}`);
  for (let length = 1; length <= entry.length; length += 1) assert.doesNotMatch(safe(entry, length, env), /1234|human|some/, `${length}`);
  assert.equal(safe(entry, 400, env), 'access-entry/notes-api/role/***/***/1 ***');
  // Kubernetes has cut it already, in the middle of the number.
  for (const end of ['', '...', '... ']) assert.equal(safe(`pulling ${account.slice(0, 7)}${end}`, 400, env), 'pulling ***');
  assert.equal(safe('code 137, 12 pods', 400, env), 'code 137, 12 pods');
  assert.equal(safe('a', 400, {}), 'a');
  // The environment of the process counts, without a word about it.
  const before = process.env.AWS_ACCOUNT_ID;
  process.env.AWS_ACCOUNT_ID = account;
  try {
    assert.equal(stateOf({ status: { operationState: { message: `${'x'.repeat(380)} ${account}` } } }).text.includes('1234'), false);
  } finally {
    if (before === undefined) delete process.env.AWS_ACCOUNT_ID; else process.env.AWS_ACCOUNT_ID = before;
  }
});

test('the key for the cluster is only in a private file, is renewed in time, and disappears', () => {
  const calls = [];
  const asked = [];
  let time = 0;
  let mount;
  let answer = { status: 0, stdout: '{}' };
  const aws = (...args) => {
    asked.push(args.join(' '));
    return args[1] === 'get-token' ? { status: { token: `made-up-${asked.length}` } } : { cluster: { endpoint: 'https://ENDPOINT', certificateAuthority: { data: 'Q0E=' } } };
  };
  const run = (command, args, options) => {
    calls.push({ line: [command, ...args].join(' '), options });
    mount = /type=bind,src=(.*),dst=\/kube,readonly/.exec(args.join(' '))[1];
    return answer;
  };
  const start = (...args) => { run(...args); return Object.assign(new EventEmitter(), { stderr: new EventEmitter() }); };
  const kubectl = createKubectl(aws, { run, start, clock: () => time });
  kubectl(['get', 'pods'], { timeout: 1000.7 });
  assert.match(calls[0].line, /^docker run --rm --init .*--cap-drop ALL .*kubectl:v1\.36\.\d+@sha256:[0-9a-f]{64} --kubeconfig \/kube\/config --request-timeout=30s get pods$/);
  assert.equal(calls[0].options.timeout, 1000);
  const config = `${mount}/config`;
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).users[0].user, { token: 'made-up-2' });
  if (process.platform !== 'win32') assert.equal(statSync(config).mode & 0o777, 0o600);
  time = 9 * MINUTE;
  kubectl(['get', 'pods']);
  assert.equal(asked.length, 2);
  time = 11 * MINUTE;
  kubectl.tunnel();
  assert.match(calls.at(-1).line, /^docker run --name notes-api-tunnel-\d+-1 --rm .* port-forward --address 127\.0\.0\.1 --namespace envoy-gateway-system service\/gateway 18080:80$/);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).users[0].user.token, 'made-up-3');
  assert.ok(calls.every(({ line }) => !line.includes('made-up')));

  for (const wrong of [{ status: 1, stderr: `${'E1227 repeated\n'.repeat(99)}Unauthorized\n` }, { error: new Error('ETIMEDOUT') }]) {
    answer = wrong;
    assert.throws(() => kubectl(['get', 'pods']), /could not check: kubectl get: (Unauthorized|ETIMEDOUT)/);
  }
  kubectl.close();
  assert.ok(!existsSync(mount));
  const without = createKubectl((...args) => (args[1] === 'get-token' ? {} : { cluster: {} }), { run });
  assert.throws(() => without(['get', 'pods']), /AWS gave no access to the cluster/);
  without.close();
});

test('closing a tunnel waits for its end, and always removes its container', { timeout: 60_000 }, async () => {
  const aws = (...args) => (args[1] === 'get-token' ? { status: { token: 'made-up' } } : { cluster: { endpoint: 'https://ENDPOINT', certificateAuthority: { data: 'Q0E=' } } });
  const prepare = () => {
    const seen = [];
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill(signal) { seen.push(signal); setImmediate(() => { seen.push('end'); child.emit('close', 0); }); } });
    const kubectl = createKubectl(aws, { start: () => child, run: (command, args) => { seen.push([command, ...args].join(' ').replace(/\d+-1$/, 'N')); return { status: 0 }; } });
    return { seen, child, kubectl, tunnel: kubectl.tunnel() };
  };
  const normal = prepare();
  normal.child.stderr.emit('data', 'E1 repeated\nerror: lost connection to pod\n');
  assert.deepEqual([normal.tunnel.problem(), normal.tunnel.complaint()], [undefined, 'error: lost connection to pod']);
  await normal.tunnel.close();
  assert.deepEqual(normal.seen, ['SIGKILL', 'end', 'docker rm --force notes-api-tunnel-N']);

  const over = prepare();
  over.child.emit('close', 1);
  assert.equal(over.tunnel.problem(), 'it ended with code 1');
  await over.tunnel.close();
  assert.deepEqual(over.seen, ['docker rm --force notes-api-tunnel-N']);
  [normal, over].forEach(({ kubectl }) => kubectl.close());
});

test('the limits leave time for the diagnosis, before GitHub stops the job after 20 minutes', () => {
  const { argo, tools, app, gateway: ready, test: through, diagnosis } = UNTIL;
  assert.ok(argo < tools && tools < app && app < ready && ready < through && through + MINUTE < diagnosis && diagnosis <= 18 * MINUTE);
  // 15:00 + 0:45 for the gateway + 1:00 for the tunnel and the test + 0:30 to close the tunnel + 0:45 for the diagnosis = 18:00
  assert.deepEqual([app, ready - app, through - ready, diagnosis - through - 30_000], [15 * MINUTE, 45_000, MINUTE, 45_000]);
});

test('verify-environment checks the app and the gateway, and only reads', async () => {
  const prepare = (options) => {
    const each = pretend(options);
    ['external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus', 'notes-api', 'incident-ai'].forEach((name) => each.installed.add(name));
    return each;
  };
  const green = prepare({ answers: { 'gateways.gateway.networking.k8s.io': gateway('True') } });
  await green.check();
  assert.ok(green.world.asked.every((command) => /^get (applications\.argoproj\.io|pods|gateways\.gateway\.networking\.k8s\.io|httproutes\.gateway\.networking\.k8s\.io) /.test(command)));
  for (const [options, expected] of [
    [{ answers: { 'gateways.gateway.networking.k8s.io': gateway('False') } }, /the gateway is not ready/],
    [{ answers: { 'gateways.gateway.networking.k8s.io': [] } }, /the gateway is not ready/],
    [{ answers: { pods: [pod('app-1', 'notes-api', READY)], 'gateways.gateway.networking.k8s.io': gateway('True') } }, /1 copies of notes-api are ready, not 2/],
    [{ states: { 'notes-api': { ...GREEN, health: { status: 'Degraded' } } }, answers: { 'gateways.gateway.networking.k8s.io': gateway('True') } }, /notes-api is Synced, Degraded/],
    [{ refuses: { pods: Infinity } }, /could not check/],
    [{ answers: { 'httproutes.gateway.networking.k8s.io': route(10) } }, /a release runs: the new version gets 10 percent/],
    [{ answers: { 'httproutes.gateway.networking.k8s.io': [] } }, /could not check: the route/],
    [{ answers: { ai: [pod('ai-1', 'incident-ai', READY)] } }, /1 copies of incident-ai are ready, not 2/],
    [{ states: { 'incident-ai': { ...GREEN, health: { status: 'Progressing' } } } }, /incident-ai is Synced, Progressing/],
    [{ states: { prometheus: { ...GREEN, health: { status: 'Progressing' } } } }, /prometheus is Synced, Progressing/],
    [{ states: { 'argo-rollouts': { ...GREEN, health: { status: 'Degraded' } } } }, /argo-rollouts is Synced, Degraded/],
  ]) {
    const red = prepare(options);
    await assert.rejects(red.check(), expected);
    assert.ok(red.world.time <= MINUTE);
  }
  const empty = pretend({ answers: { 'gateways.gateway.networking.k8s.io': gateway('True') } });
  await assert.rejects(empty.check(), /notes-api is unknown, unknown, not started/);
});
