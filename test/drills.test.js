// Runs scripts/drills.js against a pretend cluster and a pretend AWS, in which each failure does what a test says.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ASK_DATABASE, ASK_GATEWAY, chooseNode, createDrills, isRefused, KILL, killerOf, LATE, LIMITS, measure, NEEDS, PARTS, problemOfMachine, readLines, SETTLE, stepsOf, UNTIL,
} from '../scripts/drills.js';
import { WRONG_MODEL } from '../scripts/blue-green.js';
import { RESERVED, WRONG } from '../scripts/releases.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.parse('2026-01-31T12:20:00Z');
const VPC = 'vpc-0123456789abcdef0';
const machineOf = (number) => `i-0${String(number).repeat(16)}`;
const containerId = (letter, number) => letter.repeat(62) + String(number).padStart(2, '0');
const READY = [{ type: 'Ready', status: 'True' }];
const NOT_READY = [{ type: 'Ready', status: 'False' }];
const failure = (code) => Object.assign(new Error(`could not check: An error occurred (${code}) when calling the operation: no`), { code });

// What a test can change:
// copy, database, node: { fails: how many seconds requests fail, repair: seconds until everything is healthy, happens: false if nothing
//   happens at all, error: what the command answers }. copy.code: how the container ended. database.restarts: a copy of the app restarts.
//   database.forgets: the incident is gone. database.changes: what is different about it afterwards. database.silent: Postgres never says when it started. anyway: with an error, it happens all the same.
//   late: so many seconds after the repair, one more second fails.
// failsAs: what "load" counts for a request that fails.
// phase: how many seconds the last line of "load" is old at the start. slowLog: how many seconds a log needs to arrive.
// takes: how many seconds each question needs, or a function that says it for the seconds since the failure that slows names. offset: so many seconds more for the one that causes a failure, and for the first of all.
// slows: [drill, seconds]: so long after that failure, every question suddenly needs 12 seconds.
// hangs: from which second on, no question gets an answer. slowMove: so many seconds until "load" runs again.
// dnsOn: the numbers of the nodes with the two copies of the DNS server. loadOn: the number of its node. loadStops: from which second on it writes no lines, and loadGap: [from, to].
// removal: from which second on "down" removes the nodes. expires: when the hour is over. change: a last change of the first state.
function pretend({
  copy = {}, database = {}, node = {}, dnsOn = [1, 3], loadOn = 3, moves = true, loadStops = Infinity, loadGap = [], removal = Infinity, expires = 40 * MINUTE, change = () => {}, missing = [], marked, up = {}, tags = {}, clusterTags, onAsk = () => {}, phase = 0, slowLog = 0, hangs = Infinity, slowMove = 8, takes = 0, offset = 0, slows = [], isRemovedFirst = 'nodes', failsAs = 503,
} = {}) {
  const drills = { copy: { fails: 0, repair: 8, code: 137, ...copy }, database: { fails: 40, repair: 60, ...database }, node: { fails: 20, repair: 200, ...node } };
  const world = { time: 0, commands: [], logs: [], text: undefined, broken: [], wait: (seconds) => wait(seconds), mark: marked, cordoned: [], killer: false };
  const failing = []; // from, to
  const events = []; // what happens later: { at, change }
  const later = (seconds, work) => events.push({ at: world.time + seconds * SECOND, work });
  const pod = (namespace, name, labels, on, extra = {}) => ({
    kind: 'Pod', metadata: { name, namespace, uid: `uid-${name}`, labels }, spec: { nodeName: `node-${on}`, containers: [{ image: 'REGISTRY/notes-api:x' }] }, status: { phase: 'Running', conditions: READY, ...extra },
  });
  const app = (name, letter, on) => pod('notes-api', name, { 'app.kubernetes.io/name': 'notes-api' }, on, {
    containerStatuses: [{ name: 'notes-api', restartCount: 0, containerID: `containerd://${containerId(letter, 0)}`, state: { running: {} } }],
  });
  const ai = (name, on) => pod('incident-ai', name, { 'app.kubernetes.io/name': 'incident-ai' }, on);
  const gateway = (name, on) => pod('envoy-gateway-system', name, { 'gateway.envoyproxy.io/owning-gateway-name': 'notes-api' }, on);
  const dns = (name, on) => pod('kube-system', name, { 'k8s-app': 'kube-dns' }, on);
  const makeLoad = (name, on) => pod('notes-api', name, { 'app.kubernetes.io/name': 'load' }, on);
  const makeNode = (number) => ({ kind: 'Node', metadata: { name: `node-${number}`, uid: `uid-node-${number}` }, spec: { providerID: `aws:///us-east-2a/${machineOf(number)}` }, status: { conditions: READY } });
  const program = (kind, name) => ({ kind, metadata: { name, namespace: 'argocd', generation: 1 }, spec: { replicas: 1 }, status: { observedGeneration: 1, updatedReplicas: 1, readyReplicas: 1 } });
  const state = {
    nodes: [1, 2, 3].map(makeNode), pods: [app('app-a', 'a', 1), app('app-b', 'b', 2), gateway('gateway-1', 1), gateway('gateway-2', 2), makeLoad('load-1', loadOn), pod('argocd', 'argocd-0', {}, 1), dns('coredns-1', dnsOn[0]), dns('coredns-2', dnsOn[1]), ai('ai-1', 2), ai('ai-2', 3)],
    programs: [program('Deployment', 'argo-rollouts'), program('StatefulSet', 'argocd-application-controller')],
    applications: ['external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus', 'notes-api', 'incident-ai'].map((name) => ({
      kind: 'Application', metadata: { name, namespace: 'argocd' }, spec: { source: { helm: { valuesObject: { registry: 'x' } } } }, status: { sync: { status: 'Synced' }, health: { status: 'Healthy' }, operationState: { phase: 'Succeeded' } },
    })),
    rollout: { kind: 'Rollout', metadata: { name: 'notes-api', namespace: 'notes-api', generation: 4 }, spec: { template: { spec: { containers: [{ env: [] }] } } }, status: { phase: 'Healthy', currentPodHash: 'good', stableRS: 'good', observedGeneration: '4' } },
    isOver: true, // the mark of "blue-green", or of red "releases"
    ai: { kind: 'Rollout', metadata: { name: 'incident-ai', namespace: 'incident-ai', generation: 3 }, spec: { template: { spec: { containers: [{ env: [] }] } } }, status: { phase: 'Healthy', currentPodHash: 'right', stableRS: 'right', observedGeneration: '3', blueGreen: { activeSelector: 'right' } } },
    gateway: { kind: 'Gateway', metadata: { name: 'notes-api', namespace: 'notes-api' }, status: { conditions: [{ type: 'Programmed', status: 'True' }] } },
    route: { kind: 'HTTPRoute', metadata: { name: 'notes-api', namespace: 'notes-api' }, spec: { rules: [{ backendRefs: [{ name: 'notes-api', weight: 100 }, { name: 'notes-api-canary', weight: 0 }] }] } },
    versions: [['notes-api', []], ['incident-ai', [{ name: 'AI_MODEL', value: 'right' }]], ['incident-ai', [{ name: 'AI_MODEL', value: WRONG_MODEL }]], ['notes-api', [{ name: 'PGOPTIONS', value: WRONG }]]]
      .map(([namespace, env]) => ({ kind: 'ReplicaSet', metadata: { namespace }, spec: { template: { spec: { containers: [{ env }] } } } })),
    database: 'available', postgres: START - 30 * MINUTE, incidents: {}, machines: Object.fromEntries([1, 2, 3].map((number) => [machineOf(number), 'running'])),
  };
  change(state);
  const [first] = state.pods.filter(({ metadata }) => metadata.labels['app.kubernetes.io/name'] === 'notes-api');

  const answers = { 200: 5000, 429: 12 };
  const lines = [];
  let lastLine = 0;
  function tick() {
    world.time += SECOND;
    for (const event of events.filter(({ at }) => at <= world.time)) { events.splice(events.indexOf(event), 1); event.work(); }
    const key = failing.some(([from, to]) => world.time > from && world.time <= to) ? failsAs : 200;
    answers[key] = (answers[key] ?? 0) + 5;
    const second = world.time / SECOND;
    if (world.time - lastLine >= 5000) {
      lastLine = world.time;
      if (second < loadStops && !(second >= loadGap[0] && second < loadGap[1])) lines.push(JSON.stringify({ time: new Date(START + world.time).toISOString(), answers }));
    }
  }
  const fail = (seconds) => { if (seconds > 0) failing.push([world.time, world.time + seconds * SECOND]); };
  const wait = (seconds) => { for (let second = 0; second < seconds; second += 1) tick(); };
  // The answer never comes, and the script stops waiting for it.
  const hang = (timeout) => { if ((world.time - zero) / SECOND >= hangs) { wait(Math.ceil(timeout / SECOND)); throw new Error('could not check: spawnSync docker ETIMEDOUT'); } };
  let asked = 0;
  const work = (timeout, isCause) => {
    asked += 1;
    hang(timeout);
    if (world.broken.at(-1) === slows[0]) world.since ??= world.time;
    const needed = (world.time - world.since >= slows[1] * SECOND ? 12 : typeof takes === 'function' ? takes((world.time - world.since) / SECOND) : takes) + (isCause || asked === 1 ? offset : 0);
    wait(Math.min(needed, Math.ceil(timeout / SECOND)));
    if (needed * SECOND > timeout) throw new Error('could not check: spawnSync docker ETIMEDOUT');
  };
  const failLater = ({ repair, late }) => { if (late) later(repair + late, () => fail(1)); };
  const healthyNow = (each, isIt) => { each.status.conditions = isIt ? READY : NOT_READY; };

  function kill() {
    world.broken.push('copy');
    world.killer = true;
    if (drills.copy.happens === false) return;
    fail(drills.copy.fails);
    failLater(drills.copy);
    const [status] = first.status.containerStatuses;
    Object.assign(status, { restartCount: 1, lastState: { terminated: { exitCode: drills.copy.code, containerID: status.containerID } }, containerID: `containerd://${containerId('a', 1)}` });
    healthyNow(first, false);
    later(drills.copy.repair, () => healthyNow(first, true));
  }
  function reboot() {
    world.broken.push('database');
    if (drills.database.happens === false) return;
    fail(drills.database.fails);
    failLater(drills.database);
    state.database = 'rebooting';
    later(drills.database.repair - 10, () => { state.postgres = START + world.time; });
    later(drills.database.repair, () => {
      state.database = 'available';
      if (drills.database.restarts) first.status.containerStatuses[0].restartCount += 1;
      if (drills.database.forgets) state.incidents = {};
      if (drills.database.changes) Object.assign(state.incidents[7], drills.database.changes);
    });
  }
  function terminate(machine) {
    world.broken.push('node');
    world.ended = machine;
    if (drills.node.happens === false) return;
    fail(drills.node.fails);
    state.machines[machine] = 'shutting-down';
    const number = machineOf(1) === machine ? 1 : 2;
    later(60, () => {
      state.nodes = state.nodes.filter(({ metadata }) => metadata.name !== `node-${number}`);
      state.pods = state.pods.filter(({ spec }) => spec.nodeName !== `node-${number}`);
      state.pods.push(app('app-c', 'c', 3));
      if (number === 2) state.pods.push(ai('ai-3', 3));
      if (dnsOn.includes(number)) state.pods.push(dns('coredns-3', [1, 2, 3].find((each) => each !== number && !dnsOn.includes(each))));
    });
    later(drills.node.repair, () => { state.nodes.push(makeNode(4)); state.pods.push(gateway('gateway-3', 4)); });
  }

  const isGone = () => world.time / SECOND >= removal;
  const aws = (...args) => {
    const command = args.join(' ');
    world.commands.push(`aws ${command}`);
    work(longest(), /^(reboot|terminate)/.test(args[1]));
    onAsk(command, world, state);
    if (args[1] === 'describe-cluster') {
      if (missing.includes('cluster')) throw failure('ResourceNotFoundException');
      return { cluster: { status: 'ACTIVE', tags: clusterTags ?? { 'expires-at': new Date(START + expires).toISOString().replace('.000Z', 'Z') }, resourcesVpcConfig: { vpcId: VPC }, ...up.cluster } };
    }
    if (args[1] === 'describe-nodegroup') {
      if (missing.includes('nodes')) throw failure('ResourceNotFoundException');
      return { nodegroup: { status: isGone() && isRemovedFirst === 'nodes' ? 'DELETING' : 'ACTIVE' } };
    }
    if (args[1] === 'describe-db-instances') return { DBInstances: [{ DBInstanceStatus: isGone() && isRemovedFirst === 'database' ? 'deleting' : state.database }] };
    if (args[1] === 'describe-instances') {
      const machine = args[3];
      const list = { 'eks:cluster-name': 'notes-api', 'eks:nodegroup-name': 'notes-api', ...tags };
      return { Reservations: [{ Instances: [{ InstanceId: machine, VpcId: VPC, State: { Name: state.machines[machine] }, Tags: Object.entries(list).map(([Key, Value]) => ({ Key, Value })) }] }] };
    }
    const [name, cause] = { 'reboot-db-instance': ['database', reboot], 'terminate-instances': ['node', () => terminate(args[3])] }[args[1]];
    assert.deepEqual(args, name === 'database' ? ['rds', 'reboot-db-instance', '--db-instance-identifier', 'notes-api'] : ['ec2', 'terminate-instances', '--instance-ids', args[3], '--skip-os-shutdown']);
    if (!drills[name].error || drills[name].anyway) cause();
    if (drills[name].error) throw drills[name].error;
    return {};
  };

  const kubectl = (args, { input, timeout } = {}) => {
    const command = args.join(' ');
    world.commands.push(command.split('\n')[0]);
    assert.ok(timeout >= 1000 && timeout <= 30_000, `${timeout}`);
    world.timeout = timeout;
    work(timeout, args[1] === '--filename');
    onAsk(command, world, state);
    const [verb, kind] = args;
    if (verb === 'get' && kind.startsWith('applications.argoproj.io,')) {
      const killer = world.killer ? [{ kind: 'Pod', metadata: { name: 'drill-kill', namespace: 'notes-api', uid: 'k' }, spec: { nodeName: 'node-1' }, status: { phase: drills.copy.killer ?? 'Succeeded' } }] : [];
      for (const node of state.nodes) node.spec.unschedulable = world.cordoned.includes(node.metadata.name);
      return JSON.stringify({ items: [...state.nodes, ...state.pods, ...killer, ...state.programs, ...state.applications, state.ai, state.rollout, state.gateway, { ...state.route, metadata: { name: 'incident-ai', namespace: 'notes-api' }, spec: { rules: [{ backendRefs: [{ name: 'incident-ai', weight: 100 }] }] } }, state.route] });
    }
    if (verb === 'get' && kind === 'replicasets.apps,rollouts.argoproj.io,applications.argoproj.io') return JSON.stringify({ items: [...state.versions, state.rollout, state.ai, ...state.applications] });
    if (command.startsWith('get configmap releases-over ')) {
      assert.equal(command, 'get configmap releases-over --namespace notes-api --ignore-not-found --output name');
      return state.isOver ? 'configmap/releases-over\n' : '';
    }
    if (verb === 'get' && kind === 'configmap') return JSON.stringify({ data: { run: world.mark } });
    if (verb === 'create' && kind === 'configmap') {
      if (world.mark) throw new Error('could not check: kubectl create: configmaps "drills" already exists');
      world.mark = command.split('run=')[1];
      return '';
    }
    if (verb === 'create') {
      if (drills.copy.error && !drills.copy.anyway) throw drills.copy.error;
      assert.equal(JSON.parse(input).spec.containers[0].command.at(-1), first.status.containerStatuses[0].containerID.replace('containerd://', ''));
      kill();
      if (drills.copy.error) throw drills.copy.error;
      return '';
    }
    if (verb === 'delete' && kind === 'configmap') { world.mark = undefined; return ''; }
    if (verb === 'delete' && args[2] === 'drill-kill') { world.killer = false; return ''; }
    if (verb === 'delete') {
      state.pods = state.pods.filter(({ metadata }) => metadata.name !== args[2]);
      later(slowMove, () => { state.pods.push(makeLoad('load-2', moves ? 3 : loadOn)); lines.length = 0; });
      return '';
    }
    if (verb === 'cordon') { world.cordoned.push(kind); return ''; }
    if (verb === 'uncordon' && world.staysClosed) throw new Error('could not check: kubectl uncordon: no route to host');
    if (verb === 'uncordon') { world.cordoned = world.cordoned.filter((each) => each !== kind); return ''; }
    if (verb === 'logs') {
      const text = `${lines.join('\n')}\n`;
      wait(slowLog);
      return text;
    }
    assert.equal(verb, 'exec');
    if (args.includes(ASK_DATABASE)) {
      if (state.database !== 'available' || drills.database.silent) return '{"problem":"ECONNREFUSED"}\n';
      return `${JSON.stringify({ started: new Date(state.postgres).toISOString() })}\n`;
    }
    const [method, url, title] = args.slice(args.indexOf(ASK_GATEWAY) + 1);
    assert.match(url, method === 'POST' ? /^http:\/\/gateway\.envoy-gateway-system\/incidents$/ : /^http:\/\/gateway\.envoy-gateway-system\/incidents\/7$/);
    if (method === 'POST') {
      state.incidents[7] = { id: 7, title, severity: 'low', state: 'open', startedAt: '2026-01-31T12:00:00Z', resolvedAt: null };
      return `${JSON.stringify({ status: 201, ...state.incidents[7] })}\n`;
    }
    const said = typeof drills.database.readIncident === 'function' ? drills.database.readIncident() : drills.database.readIncident;
    if (said) return `${JSON.stringify(said)}\n`;
    const incident = state.incidents[url.split('/').at(-1)];
    return `${JSON.stringify(incident ? { status: 200, ...incident } : { status: 404, error: 'not_found' })}\n`;
  };

  let zero = 0;
  wait(20 + phase); // the load program runs already
  zero = world.time;
  const { run, longest } = createDrills({
    aws, kubectl, run: 'run-1', write: (text) => { world.text = text; }, clock: () => world.time - zero, now: () => START + world.time - zero,
    sleep: async (time) => { for (let done = 0; done < time; done += SECOND) tick(); }, log: (line) => world.logs.push(line),
  });
  return { run, world, state };
}

const red = async (options, expected, broken) => {
  const { run, world, state } = pretend(options);
  await assert.rejects(run(), (error) => { assert.match(error.message, expected); return true; });
  assert.match(world.text, /^# Drills: red/, 'the report also appears');
  if (broken) assert.deepEqual(world.broken, broken);
  assert.ok(world.time <= 25 * SECOND + UNTIL.end + 35 * SECOND, `${world.time}`);
  return { world, state };
};
const sectionOf = (text, number) => text.split(/^## /m)[number];

test('green: all three failures happen, in this order, and stay within their limits', async () => {
  const { run, world } = pretend();
  await run();
  assert.deepEqual(world.broken, ['copy', 'database', 'node']);
  assert.match(world.text, /^# Drills: green/);
  for (const title of ['A copy of the app is killed', 'The database restarts', 'A node is ended']) assert.match(world.text, new RegExp(`${title}: within its limits`));
  assert.match(sectionOf(world.text, 2), /Requests failed for \| 40 seconds|Requests failed for \| 45 seconds/);
  assert.match(sectionOf(world.text, 2), /No copy of the app restarted, and the incident from before the drill is still there, unchanged/);
  assert.equal(world.mark, undefined, 'the next run can start');
  assert.equal(world.killer, false);
  // It changes nothing except these.
  const changing = world.commands.filter((command) => !/^(get|logs|exec) |^aws \w+ describe-/.test(command)).map((command) => command.split(' ').slice(0, 3).join(' '));
  assert.deepEqual(changing, [
    'create configmap drills', 'delete pod drill-kill', 'create --filename -', 'delete pod drill-kill', 'aws rds reboot-db-instance', 'aws ec2 terminate-instances', 'delete configmap drills',
  ]);
});

// Like after a good release of incident-ai that the check has stopped: the old version has all requests.
function stopped(state) {
  Object.assign(state.ai.status, { phase: 'Degraded', abort: true, currentPodHash: 'new' });
  const application = state.applications.find(({ metadata }) => metadata.name === 'incident-ai');
  Object.assign(application.status, { health: { status: 'Degraded' }, operationState: { phase: 'Failed' } });
}

test('a red blue-green does not cost the drills, because they only test notes-api', async () => {
  const withoutBad = (state) => { state.versions = state.versions.filter(({ spec }) => !spec.template.spec.containers[0].env.some(({ value }) => value === WRONG_MODEL)); };
  for (const change of [
    // The first summary failed, or "releases" was red after its bad release: the version from "deploy" still runs.
    (state) => { withoutBad(state); Object.assign(state.applications.find(({ metadata }) => metadata.name === 'incident-ai').spec.source.helm.valuesObject, { version: 'x', release: 'first' }); },
    (state) => { withoutBad(state); stopped(state); },
  ]) {
    const { run, world } = pretend({ change });
    await run();
    assert.match(world.text, /^# Drills: green/);
  }
});

test('it refuses before it breaks anything, and says why', async () => {
  const last = (state, name = 'notes-api') => state.applications.find(({ metadata }) => metadata.name === name);
  for (const [name, options, expected] of [
    ['no environment', { missing: ['cluster'] }, /there is no environment: AWS has no cluster/],
    ['no nodes', { missing: ['nodes'] }, /there is no environment: AWS has no nodes/],
    ['just being created', { up: { cluster: { status: 'CREATING' } } }, /the cluster is CREATING, not ACTIVE/],
    ['just being removed', { removal: 0 }, /the group of nodes is DELETING, not ACTIVE/],
    ['no time in the tags', { clusterTags: {} }, /does not say when its hour is over/],
    ['no bad release yet', { change: (state) => { state.versions.pop(); } }, /"up" is not finished with its releases/],
    ['the bad release runs', { change: (state) => { last(state).spec.source.helm.valuesObject.databaseOptions = WRONG; } }, /"up" is not finished with its releases/],
    ['the good release runs', { change: (state) => { last(state).spec.source.helm.valuesObject.release = 'x'; } }, /"up" is not finished with its releases/],
    ['the bad version is still there', { change: (state) => { state.rollout.spec.template.spec.containers[0].env = [{ name: 'PGOPTIONS', value: WRONG }]; } }, /"up" is not finished with its releases/],
    ['blue-green runs or can still start', { change: (state) => { state.isOver = false; } }, /"up" is not finished: its job "blue-green" still runs or can still start/],
    ['the bad release of incident-ai runs', { change: (state) => { last(state, 'incident-ai').spec.source.helm.valuesObject.model = WRONG_MODEL; } }, /"up" is not finished: incident-ai still has the wrong model/],
    ['the bad version of incident-ai is still there', { change: (state) => { state.ai.spec.template.spec.containers[0].env = [{ name: 'AI_MODEL', value: WRONG_MODEL }]; } }, /"up" is not finished: incident-ai still has the wrong model/],
    ['a release of incident-ai that still goes on', { change: (state) => { Object.assign(state.ai.status, { phase: 'Progressing', currentPodHash: 'new' }); } }, /incident-ai is Progressing/],
    ['a release of incident-ai that waits', { change: (state) => { Object.assign(state.ai.status, { phase: 'Paused', currentPodHash: 'new' }); } }, /incident-ai is Paused/],
    ['a stopped version of incident-ai that has the requests', { change: (state) => { Object.assign(state.ai.status, { phase: 'Degraded', abort: true, blueGreen: { activeSelector: 'new' } }); } }, /incident-ai is Degraded/],
    ['one copy after a stopped release of incident-ai', { change: (state) => { stopped(state); state.pods.at(-1).status.conditions = NOT_READY; } }, /1 copies of incident-ai are ready, not 2/],
    ['one copy of incident-ai', { change: (state) => { state.pods.at(-1).status.conditions = NOT_READY; } }, /1 copies of incident-ai are ready, not 2/],
    ['a release runs', { change: (state) => { state.route.spec.rules[0].backendRefs[1].weight = 10; } }, /a release runs: the new version gets 10 percent/],
    ['a stopped release', { change: (state) => { Object.assign(state.rollout.status, { phase: 'Degraded', abort: true }); } }, /the app is Degraded/],
    ['two nodes', { change: (state) => { state.nodes.pop(); } }, /2 of 2 nodes are ready, not 3 of 3/],
    ['a closed node', { onAsk: (command, world) => { world.cordoned = ['node-2']; } }, /2 of 3 nodes are ready/],
    ['one copy of the gateway', { change: (state) => { state.pods.splice(3, 1); } }, /1 copies of the gateway are ready/],
    ['both on one node', { change: (state) => { state.pods[3].spec.nodeName = 'node-1'; } }, /on 1 nodes, not 2 on 2/],
    ['both copies of the DNS server on one node', { dnsOn: [2, 2] }, /2 copies of the DNS server coredns are ready, on 1 nodes, not 2 on 2/],
    ['one copy of the DNS server', { change: (state) => { state.pods.find(({ metadata }) => metadata.name === 'coredns-2').status.conditions = NOT_READY; } }, /1 copies of the DNS server coredns are ready, on 1 nodes, not 2 on 2/],
    ['no load', { change: (state) => { state.pods.splice(4, 1); } }, /the program "load" does not run/],
    ['one copy of the app', { change: (state) => { state.pods[1].status.conditions = NOT_READY; } }, /1 copies of notes-api are ready, not 2/],
    ['the database', { change: (state) => { state.database = 'modifying'; } }, /the database is modifying/],
    ['Argo CD', { change: (state) => { state.programs[1].status.readyReplicas = 0; } }, /not ready: argocd-application-controller/],
    ['another run', { marked: 'run-0' }, /another run of drills is working, or was stopped in the middle/],
    ['nearly over', { expires: RESERVED + NEEDS.copy - SECOND }, /no time even for the first drill/],
  ]) {
    const { world } = await red(options, expected, []);
    assert.match(world.text, /A copy of the app is killed: not run/, name);
    assert.ok(!world.commands.some((command) => /reboot|terminate|--filename|cordon/.test(command)), name);
    if (name === 'another run') assert.equal(world.mark, 'run-0', 'the mark belongs to the other run');
    else assert.equal(world.mark, undefined, name);
  }
});

test('the question about the mark can get lost: the own mark is no other run', async () => {
  const { run, world } = pretend({ marked: 'run-1' });
  await run();
  assert.equal(world.mark, undefined);
});

test('a missed limit is red, and the next drill still runs once everything is healthy', async () => {
  for (const [options, expected, number] of [
    [{ copy: { fails: 12, repair: 30 } }, /killed: missed its limits\. requests failed for (15|20) seconds, allowed are 10/, 1],
    [{ copy: { repair: 150 } }, /killed: missed its limits\. not everything was healthy again after 2 minutes: 1 copies of notes-api are ready/, 1],
    [{ database: { fails: 130, repair: 140 } }, /database restarts: missed its limits\. requests failed for 1[34][05] seconds, allowed are 120/, 2],
    [{ database: { restarts: true } }, /a copy of the app restarted, so it did not recover by itself/, 2],
    [{ database: { forgets: true } }, /the incident from before the drill is gone/, 2],
    ...[{ title: 'from another run' }, { severity: 'high' }, { state: 'resolved' }, { startedAt: '2026-01-31T12:00:01Z' }, { resolvedAt: '2026-01-31T12:00:01Z' }]
      .map((changes) => [{ database: { changes } }, /the incident from before the drill is different now/, 2]),
    [{ node: { fails: 70 } }, /A node is ended: missed its limits\. requests failed for (70|75|80) seconds, allowed are 60/, 3],
  ]) {
    const { world } = await red(options, expected, ['copy', 'database', 'node']);
    assert.match(sectionOf(world.text, number), /Not as it should be/);
    assert.equal(world.text.match(/As it should be/g).length, 2);
  }
});

test('a request that no longer finds a stored incident is a failed one', async () => {
  const { world } = await red({ failsAs: 'lost', copy: { fails: 12, repair: 30 } }, /killed: missed its limits\. requests failed for (15|20) seconds, allowed are 10/, ['copy', 'database', 'node']);
  assert.match(sectionOf(world.text, 1), /Requests that failed \| 60 of \d+, 60 of them lost \|/);
});

test('exactly at the limit is still good, and one step more is not', async () => {
  // The line before the failure is up to 5 seconds old, so a failure of 5 seconds can touch two steps.
  assert.equal((await (async () => { const { run, world } = pretend({ copy: { fails: 5, repair: 20 } }); await run(); return world; })()).broken.length, 3);
  assert.deepEqual(LIMITS, { copy: { failing: 10_000, repair: 120_000 }, database: { failing: 120_000 }, node: { failing: 60_000, repair: 480_000 } });
});

test('a new node that never arrives: red after 8 minutes, and the script ends in time', async () => {
  const { world } = await red({ node: { repair: 100_000 } }, /A node is ended: missed its limits.*not everything was healthy again after 8 minutes: 2 of 2 nodes are ready/, ['copy', 'database', 'node']);
  assert.match(world.logs.at(-1), /A node is ended/);
  assert.match(sectionOf(world.text, 3), /Everything was healthy again after \| missing \| at most 480 seconds/);
});

test('a drill that does not recover stops the others', async () => {
  const { world } = await red({ copy: { repair: 100_000 } }, /The database restarts: not run\. not everything is healthy/, ['copy']);
  assert.match(world.text, /A node is ended: not run/);
});

test('what fails until 10 seconds after "healthy" counts, whenever the last line of "load" was written and however slow the log is', async () => {
  assert.ok(LATE >= 3000 + 5000, 'Envoy asks every 2 seconds and waits 1, and "load" waits 5 for an answer');
  for (const phase of [0, 1, 2, 3, 4]) {
    for (const slowLog of [0, 2, 4]) {
      for (const repair of [8, 9, 10, 11, 12]) {
        const { run, world } = pretend({ phase, slowLog, copy: { repair, late: LATE / SECOND - 1 } });
        await run();
        assert.match(sectionOf(world.text, 1), /Requests that failed \| 5 of/, `${phase} ${slowLog} ${repair}`);
      }
    }
  }
  // And it can make a drill red.
  await red({ copy: { fails: 9, repair: 12, late: 6 } }, /killed: missed its limits\. requests failed for 15 seconds, allowed are 10/, ['copy', 'database', 'node']);
});

test('only a missing right or an invalid request proves that nothing was broken', () => {
  for (const code of ['AccessDenied', 'UnauthorizedOperation', 'InvalidParameterValue']) assert.ok(isRefused(failure(code)), code);
  for (const code of ['InternalError', 'InternalFailure', 'ServiceUnavailable', 'RequestLimitExceeded', 'Throttling', 'InvalidDBInstanceState', 'IncorrectInstanceState']) assert.ok(!isRefused(failure(code)), code);
  const kubernetes = (text) => new Error(`could not check: kubectl create: ${text}`);
  assert.ok(isRefused(kubernetes('Error from server (Forbidden): error when creating "STDIN": pods "drill-kill" is forbidden')));
  for (const text of ['Error from server (InternalError): an error on the server', 'Error from server (Timeout): the server was unable to return a response', 'Error from server (AlreadyExists): pods "drill-kill" already exists', 'Unable to connect to the server: EOF', 'spawnSync docker ETIMEDOUT']) assert.ok(!isRefused(kubernetes(text)), text);
});

test('no clear answer: red, but it looks for the proof, measures and waits for the repair, and no other drill starts', async () => {
  for (const [name, broken, title] of [['copy', ['copy'], 'killed'], ['database', ['copy', 'database'], 'The database restarts']]) {
    const error = name === 'copy' ? new Error('could not check: kubectl create: Error from server (Timeout): no') : failure('InvalidDBInstanceState');
    const { world } = await red({ [name]: { error, anyway: true } }, new RegExp(`${title}: no clear answer\\. there was no clear answer, but it happened\\. The answer was: .*(Timeout|InvalidDBInstanceState)`), broken);
    const text = sectionOf(world.text, broken.length);
    assert.match(text, /How we know that it happened \| (Kubernetes|Postgres) says/);
    assert.doesNotMatch(text, /healthy again after \| missing/);
    assert.match(world.text, /A node is ended: not run/);
    assert.doesNotMatch(world.text, /nothing was broken: could/);
  }
  const nothing = await red({ database: { error: failure('InternalError') } }, /The database restarts: no clear answer\. there was no clear answer, so nobody knows whether something was broken.*InternalError/, ['copy']);
  assert.ok(nothing.world.time < 3 * MINUTE, 'it does not wait 4 minutes for a proof');
});

test('"down" between two drills, or with the database first: the ending says that the environment is being removed', async () => {
  for (const isRemovedFirst of ['nodes', 'database']) {
    for (const removal of [31, 33, 36, 40, 50, 60, 70, 90, 110, 130, 200]) {
      const { run, world } = pretend({ removal: removal + 20, isRemovedFirst });
      await assert.rejects(run(), (error) => {
        assert.match(error.message, /is being removed/, `${isRemovedFirst} ${removal}`);
        assert.doesNotMatch(error.message, /The environment stays|the database is deleting/, `${isRemovedFirst} ${removal}`);
        return true;
      });
      assert.ok(world.time <= (removal + 20 + 60) * SECOND, `${world.time}`);
    }
  }
  // Something is not healthy after a drill, and then "down" starts.
  await red({ copy: { repair: 100_000 }, removal: 190 }, /The database restarts: not run\. the environment is being removed/, ['copy']);
  // The run would be over, and only the last sentence is left.
  const { run } = pretend({ database: { error: failure('AccessDenied') }, onAsk: (command, world, state) => { if (/^delete configmap/.test(command)) state.database = 'deleting'; } });
  await assert.rejects(run(), /refused.*\. The environment is being removed$/);
});

test('questions without an answer: the script still ends in time, wherever it begins', async () => {
  for (const hangs of [0, 1, 5, 12, 30, 60, 100, 160, 200, 300]) {
    const { run, world } = pretend({ hangs, node: { repair: 100_000 } });
    await assert.rejects(run());
    assert.match(world.text, /^# Drills: red/);
    // A minute at most for the first part, or what one drill may take, and then the last questions.
    assert.ok(world.time <= (20 + hangs) * SECOND + NEEDS.node + 2 * MINUTE, `${hangs}: ${world.time}`);
    assert.ok(world.time <= 20 * SECOND + UNTIL.end + 35 * SECOND, `${hangs}: ${world.time}`);
  }
  // Only the last round hangs: it ends with the limit, and not minutes later.
  const from = 55; // the node is ended about then
  const { run, world } = pretend({ node: { repair: 100_000 }, hangs: from + 8 * 60 });
  await assert.rejects(run());
  assert.ok(world.time <= (20 + from) * SECOND + LIMITS.node.repair + SETTLE + 100 * SECOND, `${world.time}`);
});

// Each question takes 3 seconds, so a limit can fall at any moment of a round. A question that is cut off must not hide what is known.
const OFFSETS = Array.from({ length: 16 }, (_, index) => index);
const notReady = (from) => (command, world, state) => { if (world.broken.includes(from)) state.pods.filter(({ metadata }) => /^app-/.test(metadata.name)).forEach((pod, index) => { if (index === 1) pod.status.conditions = NOT_READY; }); };

test('wherever the limit falls: what is not healthy stays the reason', async () => {
  for (const offset of OFFSETS) {
    const base = { takes: 3, offset };
    for (const [options, expected] of [
      [{ copy: { repair: 100_000 } }, /killed: missed its limits\. not everything was healthy again after 2 minutes: 1 copies of notes-api are ready, not 2/],
      [{ onAsk: notReady('database') }, /The database restarts: missed its limits\. not everything was healthy again after 4 minutes: 1 copies of notes-api are ready, not 2/],
      [{ node: { repair: 100_000 } }, /A node is ended: missed its limits\. not everything was healthy again after 8 minutes: 2 of 2 nodes are ready, not 3 of 3/],
    ]) await red({ ...base, ...options }, expected);
  }
});

test('wherever the limit falls: "never happened" stays "never happened", and an old answer is none', async () => {
  for (const offset of OFFSETS) {
    const base = { takes: 3, offset };
    for (const [name, title] of [['copy', 'killed'], ['database', 'The database restarts'], ['node', 'A node is ended']]) {
      const { world } = await red({ ...base, [name]: { happens: false } }, new RegExp(`${title}: never happened\\. the failure never happened`));
      assert.doesNotMatch(world.text, /lost node/, 'nothing was lost');
    }
    // The first answers say "not yet". Then Postgres goes away and never answers again.
    let since;
    await red({ ...base, database: { happens: false }, onAsk: (command, world, state) => { if (world.broken.includes('database')) { since ??= world.time; if (world.time > since + 40 * SECOND) state.database = 'rebooting'; } } }, /The database restarts: not proven\. nobody knows.*the database does not answer: ECONNREFUSED/);
  }
});

test('the last question suddenly takes too long: the last real state stays the reason, and says how old it is', async () => {
  const age = '\\(read \\d+ seconds before the end\\)\\. The last question got no answer: .*ETIMEDOUT';
  const limits = { copy: 120, database: 240, node: 480 };
  const titles = { copy: 'killed', database: 'The database restarts', node: 'A node is ended' };
  let cut = 0;
  const outcomes = { 'never happened': 0, 'not proven': 0 };
  for (const [name, limit] of Object.entries(limits)) {
    for (let before = 4; before <= 26; before += 1) {
      const options = { takes: 1, slows: [name, limit - before] };
      // A normal round takes 3 seconds here. If the last question hung much longer than that, nobody knows what happened meanwhile.
      const never = await red({ ...options, [name]: { happens: false } }, new RegExp(`${titles[name]}: (never happened\\. the failure never happened|not proven\\. nobody knows whether)`));
      const text = never.world.logs.join(' ');
      const outcome = new RegExp(`${titles[name]}: (never happened|not proven)`).exec(text)[1];
      const silence = Number(/read (\d+) seconds before the end/.exec(text)?.[1] ?? 0);
      outcomes[outcome] += 1;
      if (silence >= 12) assert.equal(outcome, 'not proven', `${name} ${before}: ${silence}`);
      if (!/ETIMEDOUT/.test(text)) assert.equal(outcome, 'never happened', `${name} ${before}`);
      const slow = { copy: { copy: { repair: 100_000 } }, database: { onAsk: notReady('database') }, node: { node: { repair: 100_000 } } }[name];
      const { world } = await red({ ...options, ...slow }, new RegExp(`${titles[name]}: missed its limits\\. .*not everything was healthy again after \\d minutes: (1 copies of notes-api|2 of 2 nodes) are ready`));
      if (new RegExp(`are ready, not (2|3 of 3).*${age}`).test(world.logs.join(' '))) cut += 1;
    }
  }
  assert.ok(cut > 20, `only ${cut} were cut off, so this shows too little`);
  for (const number of Object.values(outcomes)) assert.ok(number > 5, JSON.stringify(outcomes));
  // until() too: before the first drill.
  const change = (state) => { state.pods[1].status.conditions = NOT_READY; };
  await red({ takes: 1, change, onAsk: (command, world) => { if (world.time > 95 * SECOND) { world.wait(30); throw new Error('could not check: spawnSync docker ETIMEDOUT'); } } }, new RegExp(`^not everything is healthy: 1 copies of notes-api are ready, not 2 ${age}`), []);
});

test('a last round that is cut off, but took no longer than others before, does not turn "never happened" into "not proven"', async () => {
  let cut = 0;
  for (let before = 2; before <= 9; before += 1) {
    // Rounds of 10 seconds at first, then of 2, and the last one would need 6.
    const takes = (since) => (Number.isNaN(since) ? 0 : since < 30 ? 5 : since < 120 - before ? 1 : 3);
    const { world } = await red({ takes, slows: ['copy', Infinity], copy: { happens: false } }, /killed: never happened\. the failure never happened/, ['copy']);
    if (/ETIMEDOUT/.test(world.logs.join(' '))) cut += 1;
  }
  assert.ok(cut > 0, 'nothing was cut off, so this shows nothing');
});

test('nobody ever answers after the failure: that is the reason', async () => {
  for (const offset of [0, 1, 2, 3, 4]) {
    await red({ takes: 1, offset, onAsk: (command, world) => { if (world.broken.length > 0 && !/^logs|^aws/.test(command)) { world.wait(1); throw new Error('could not check: no route'); } } }, /killed: not proven\. nobody knows whether the failure happened.*no route/, ['copy']);
  }
});

test('wherever the limit falls: a repair shortly before it still counts', async () => {
  for (const offset of OFFSETS) {
    // 20 seconds before the limit, which begins before the question that causes the failure. One round takes up to 16 here.
    const before = 20 + 3 + offset;
    for (const options of [{ copy: { repair: LIMITS.copy.repair / SECOND - before } }, { node: { repair: LIMITS.node.repair / SECOND - before } }]) {
      const { run } = pretend({ takes: 3, offset, ...options });
      await run();
    }
  }
});

test('wherever the limit falls: waiting for something keeps the last real reason', async () => {
  const change = (state) => { state.pods[1].status.conditions = NOT_READY; };
  for (const offset of OFFSETS) await red({ takes: 3, offset, change }, /^not everything is healthy: 1 copies of notes-api are ready, not 2/, []);
  // Between two drills.
  for (const offset of OFFSETS) await red({ takes: 3, offset, copy: { repair: 100_000 } }, /./, ['copy']).then(({ world }) => assert.match(world.text, /The database restarts: not run[^]*not everything is healthy: 1 copies of notes-api are ready, not 2/));
  // Moving "load".
  const only = (state) => { state.pods[3].spec.nodeName = 'node-3'; };
  for (const takes of [1, 2, 3, 4]) await red({ takes, loadOn: 1, change: only, slowMove: 100_000 }, /moving "load" to another node: the program "load" does not run/, ['copy', 'database']);
});

test('no clear answer about the node: it stops after a minute if nothing shows an ending, and never calls it lost', async () => {
  const error = failure('InternalError');
  const only = (state) => { state.pods[3].spec.nodeName = 'node-3'; };
  for (const options of [{}, { takes: 3 }, { loadOn: 1, change: only }]) {
    let since;
    const onAsk = (command, each) => { if (/terminate-instances/.test(command)) since = each.time; };
    const { world } = await red({ ...options, onAsk, node: { error } }, /A node is ended: no clear answer\. there was no clear answer, so nobody knows whether something was broken\. Everything stayed healthy for a minute, and nothing showed the failure/, ['copy', 'database']);
    assert.doesNotMatch(world.text, /lost node/);
    assert.deepEqual(world.cordoned, []);
    assert.ok(world.time - since < 2 * MINUTE, 'it does not go on for 8 minutes');
  }
  // It really ends, only later: any sign makes it wait.
  for (const sign of [
    (state) => { state.machines[machineOf(1)] = 'stopping'; }, (state) => { delete state.machines[machineOf(1)]; }, (state) => { state.nodes[0].status.conditions = NOT_READY; },
    (state) => { state.nodes[0].spec.taints = [{ key: 'node.cloudprovider.kubernetes.io/shutdown', effect: 'NoSchedule' }]; },
  ]) {
    let since;
    const { world } = await red({ node: { error }, onAsk: (command, each, state) => {
      if (each.commands.some((one) => /terminate-instances/.test(one))) since ??= each.time;
      if (since !== undefined && each.time > since + 30 * SECOND) sign(state);
      if (since !== undefined && each.time > since + 200 * SECOND) state.machines[machineOf(1)] = 'terminated';
    } }, /A node is ended: no clear answer\. there was no clear answer, but it happened/, ['copy', 'database']);
    assert.ok(world.time > 200 * SECOND);
  }
});

test('"healthy for a minute" is only said after a whole minute without any problem or silence', async () => {
  const claim = /Everything stayed healthy for a minute/;
  for (const takes of [0, 2]) {
    for (const isSilent of [false, true]) {
      let since;
      let healed;
      let lastLook;
      const { world } = await red({ takes, node: { error: failure('InternalError') }, onAsk: (command, each, state) => {
        if (/terminate-instances/.test(command)) since = each.time;
        if (since === undefined) return;
        const isSick = each.time >= since + 20 * SECOND && each.time < since + 70 * SECOND;
        if (!isSilent) state.pods[1].status.conditions = isSick ? NOT_READY : READY;
        if (/^get applications\.argoproj\.io,/.test(command)) {
          if (isSick && isSilent) throw new Error('could not check: no route');
          if (!isSick && each.time > since + 60 * SECOND) healed ??= each.time;
          lastLook = each.time;
        }
      } }, claim, ['copy', 'database']);
      assert.ok(lastLook - healed >= 58 * SECOND, `${takes} ${isSilent}: ${lastLook - healed}`);
      assert.ok(world.time < since + 3.5 * MINUTE);
    }
  }
  // The time for the copy is over before the minute is.
  let since;
  const { world } = await red({ copy: { error: failure('InternalError') }, onAsk: (command, each, state) => {
    if (/^create --filename/.test(command)) since = each.time;
    state.pods[1].status.conditions = since !== undefined && each.time < since + 80 * SECOND ? NOT_READY : READY;
  } }, /killed: no clear answer/, []);
  assert.doesNotMatch(world.text, claim);
});

test('a wrong answer about the incident is named', async () => {
  await red({ database: { readIncident: { status: 503 } } }, /The database restarts: missed its limits\. reading the incident: the answer was 503/, ['copy', 'database', 'node']);
  await red({ database: { readIncident: { problem: 'no answer' } } }, /reading the incident: no answer/);
});

test('the incident is only gone if the app itself says so', async () => {
  const cut = { status: 200, problem: 'the answer 200 did not arrive completely' };
  for (const [readIncident, expected] of [
    [cut, /reading the incident: the answer 200 did not arrive completely/],
    [{ ...cut, status: 404, problem: 'the answer 404 did not arrive completely' }, /reading the incident: the answer 404 did not arrive completely/],
    [{ status: 404 }, /reading the incident: the answer was 404, but not one of the app/],
    [{ status: 200 }, /reading the incident: the answer was 200, but not one of the app/],
    [{ status: 200, id: 8, title: 'another incident' }, /reading the incident: the answer was 200, but not one of the app/],
  ]) {
    const { world } = await red({ database: { readIncident } }, expected, ['copy', 'database', 'node']);
    assert.doesNotMatch(world.text, /is gone|is different/);
  }
  await red({ database: { readIncident: { status: 404, error: 'not_found' } } }, /the incident from before the drill is gone/, ['copy', 'database', 'node']);
  // Asked again, and then it is there.
  for (const bad of [cut, { status: 404 }, { status: 503 }]) {
    let asked = 0;
    const { run } = pretend({ database: { readIncident: () => { asked += 1; return asked === 1 ? bad : undefined; } } });
    await run();
    assert.equal(asked, 2);
  }
});

test('opening the node again gets its own time, and a failure of that is never cut off', async () => {
  const change = (state) => { state.pods[3].spec.nodeName = 'node-3'; };
  // The preparation used all its time, and the answer needs 6 seconds.
  let time;
  const { world } = await red({ loadOn: 1, change, moves: false, onAsk: (command, each) => { if (/^uncordon/.test(command)) time = each.timeout; } }, /nothing was broken\. moving "load"/, ['copy', 'database']);
  assert.deepEqual(world.cordoned, []);
  assert.ok(time >= 10 * SECOND, `${time}`);
  // That time ends with it: the numbers of "load" still get theirs, also if the log is slow.
  for (const takes of [2, 3, 4]) {
    const { world: counted } = await red({ loadOn: 1, change, takes, node: { happens: false } }, /never happened/, ['copy', 'database', 'node']);
    assert.match(sectionOf(counted.text, 3), /Requests that failed \| 0 of [1-9]/, `${takes}`);
  }
  // A very long reason, in the preparation and after it.
  const long = 'x'.repeat(3000);
  const closed = /One node is still closed for new pods/;
  for (const options of [
    { onAsk: (command, each) => { each.staysClosed = true; if (/^delete pod load/.test(command)) throw new Error(long); } },
    { onAsk: (command, each) => { each.staysClosed = true; if (/describe-instances/.test(command)) throw new Error(long); } },
    { node: { error: Object.assign(new Error(long), { code: 'UnauthorizedOperation' }) }, onAsk: (command, each) => { each.staysClosed = true; } },
    { node: { error: new Error(long) }, onAsk: (command, each) => { each.staysClosed = true; } },
    { node: { happens: false }, onAsk: (command, each, state) => { each.staysClosed = true; if (each.broken.includes('node')) state.applications.forEach(({ status }) => { status.health.status = long; }); } },
  ]) {
    const { world: each } = await red({ loadOn: 1, change, ...options }, closed);
    assert.match(sectionOf(each.text, 3), closed);
    assert.match(each.text.split(/^## /m)[0], closed, 'also at the top');
    assert.match(each.logs.at(-1), closed);
  }
});

test('if the preparation used up the time, nothing is broken', async () => {
  const change = (state) => { state.pods[3].spec.nodeName = 'node-3'; };
  // The log answers so slowly that the last question ends after the time of the preparation.
  let logs = 0;
  const { run, world } = pretend({ expires: RESERVED + NEEDS.copy + 5 * SECOND, change, onAsk: (command, each) => { if (/^logs/.test(command)) { logs += 1; if (logs === 1) each.wait(50); } } });
  await assert.rejects(run(), /nothing was broken\. no time: preparing it took too long/);
  assert.deepEqual(world.broken, []);
});

test('AWS or Kubernetes refuses: red with the reason, and no other drill starts', async () => {
  for (const [options, expected, broken] of [
    [{ copy: { error: new Error('could not check: kubectl create: Error from server (Forbidden): no') } }, /killed: refused\. it was refused, so nothing was broken.*Forbidden/, []],
    [{ database: { error: failure('AccessDenied') } }, /The database restarts: refused\. it was refused, so nothing was broken.*AccessDenied/, ['copy']],
    [{ node: { error: failure('UnauthorizedOperation') } }, /A node is ended: refused\. it was refused, so nothing was broken.*UnauthorizedOperation/, ['copy', 'database']],
  ]) {
    const { world } = await red(options, expected, broken);
    if (broken.length < 2) assert.match(world.text, /A node is ended: not run/);
    assert.equal(world.mark, undefined);
  }
});

test('a failure that never happened is red, never "survived", and no other drill starts', async () => {
  const neverHappened = /never happened\. the failure never happened, so this proves nothing/;
  await red({ copy: { happens: false } }, neverHappened, ['copy']);
  await red({ database: { happens: false } }, neverHappened, ['copy', 'database']);
  await red({ node: { happens: false } }, neverHappened, ['copy', 'database', 'node']);
  await red({ copy: { happens: false, killer: 'Failed' } }, /nothing was killed: the program that should do it has failed/, ['copy']);
  // The copy ended in good order, for example because Kubernetes was faster.
  await red({ copy: { code: 0 } }, /the copy ended with code 0, not because of signal 9/, ['copy']);
});

test('if Postgres cannot be asked afterwards, that is "nobody knows" and not "never happened"', async () => {
  const { world } = await red({ onAsk: (command, { broken }, state) => { if (broken.includes('database')) state.database = 'rebooting'; } }, /not proven\. nobody knows whether the failure happened, so this proves nothing.*the database does not answer: ECONNREFUSED/, ['copy', 'database']);
  assert.doesNotMatch(world.text, /The database restarts: never happened/);
});

test('without numbers from "load" it is red: nobody measured, and never 0 failed', async () => {
  const stopped = await red({ loadStops: 25 }, /killed: nobody measured\. \d+ steps of 5 seconds have no numbers/);
  assert.match(sectionOf(stopped.world.text, 1), /Requests that failed \| missing/);
  assert.doesNotMatch(stopped.world.text, /\| 0 of/);
  const gap = await red({ loadGap: [70, 90] }, /nobody measured/);
  assert.match(gap.world.text, /steps are missing, so the chart leaves them out/);
  await red({ loadStops: 0 }, /nothing was broken\. nobody measures: the program "load" shows no numbers/, []);
});

test('"down" during a drill: the drill is red and ends soon, and nothing else is broken', async () => {
  // While the database is away, then "down" starts.
  const { world } = await red({ removal: 60, database: { repair: 100 } }, /the environment is being removed/, ['copy', 'database']);
  assert.ok(world.time < 150 * SECOND, `${world.time}`);
  assert.match(world.text, /A node is ended: not run/);
  const { run } = pretend({ removal: 60, database: { repair: 100 } });
  await assert.rejects(run(), (error) => { assert.doesNotMatch(error.message, /The environment stays/); return true; });
  // Between two drills.
  await red({ removal: 40, copy: { repair: 14 } }, /The database restarts: not run\. the environment is being removed/, ['copy']);
});

test('the times: everything ends 5 minutes before the hour is over, and before GitHub stops the job', async () => {
  assert.ok(UNTIL.first + Object.values(NEEDS).reduce((all, each) => all + each, 0) <= UNTIL.end);
  for (const name of Object.keys(PARTS)) assert.equal(NEEDS[name], PARTS[name].prepare + PARTS[name].repair + SETTLE);
  const { world } = await red({ expires: RESERVED + NEEDS.copy + 2 * MINUTE }, /The database restarts: not run\. no time/, ['copy']);
  assert.ok(world.time - 20 * SECOND <= NEEDS.copy + 2 * MINUTE);
  assert.match(world.logs[0], /^No time is left for: The database restarts, A node is ended\.$/, 'before the first drill');
  assert.match(world.text, /Said before the first drill: No time is left for: The database restarts, A node is ended/);
  const perhaps = await red({ expires: RESERVED + 11.5 * MINUTE }, /A node is ended: not run\. no time/, ['copy', 'database']);
  assert.match(perhaps.world.logs[0], /^Only if the ones before are fast enough: A node is ended\.$/);
  // Even when every drill uses all its time.
  await red({ copy: { repair: 125 }, database: { fails: 200, repair: 235 }, node: { repair: 100_000 } }, /./);
});

test('only a node with "load" fits: it moves first, and the node is ended after that', async () => {
  const change = (state) => { state.pods[3].spec.nodeName = 'node-3'; }; // then only node 1 has a copy of both
  const { run, world } = pretend({ loadOn: 1, change });
  await run();
  assert.equal(world.ended, machineOf(1));
  const order = world.commands.filter((command) => /cordon|delete pod load|terminate/.test(command)).map((command) => command.split(' ').slice(0, 3).join(' '));
  assert.deepEqual(order, ['cordon node-1', 'delete pod load-1', 'aws ec2 terminate-instances']);
  assert.match(world.text, /Before that, "load" was moved to another node/);
  // Refused: the node opens again. So also if "load" finds no other place.
  const refused = await red({ loadOn: 1, change, node: { error: failure('UnauthorizedOperation') } }, /it was refused/, ['copy', 'database']);
  assert.deepEqual(refused.world.cordoned, []);
  // It never really ended: the node opens again too, or the report says that this failed.
  const never = await red({ loadOn: 1, change, node: { happens: false } }, /never happened/, ['copy', 'database', 'node']);
  assert.deepEqual(never.world.cordoned, []);
  assert.doesNotMatch(never.world.text, /still closed/);
  await red({ loadOn: 1, change, node: { happens: false }, onAsk: (command, world) => { world.staysClosed = true; } }, /never happened.*One node is still closed for new pods/, ['copy', 'database', 'node']);
  // While "load" moves, a copy of the app on another node breaks: the node could have the last good one.
  const alone = await red({ loadOn: 1, change, onAsk: (command, world, state) => { if (/^delete pod load/.test(command)) state.pods[1].status.conditions = NOT_READY; } }, /nothing was broken\. moving "load" to another node: 1 copies of notes-api are ready, not 2/, ['copy', 'database']);
  assert.deepEqual(alone.world.cordoned, []);
  const stuck = await red({ loadOn: 1, change, moves: false }, /nothing was broken\. moving "load" to another node/, ['copy', 'database']);
  assert.deepEqual(stuck.world.cordoned, []);
});

test('the report says whether the ended node had a copy of the DNS server', async () => {
  const write = async (options) => { const { run, world } = pretend(options); await run(); assert.equal(world.ended, machineOf(1)); return sectionOf(world.text, 3); };
  assert.match(await write({ dnsOn: [1, 3] }), /It held a copy of the gateway, a copy of the DNS server coredns and a copy of the app, and programs of argocd\./);
  assert.match(await write({ dnsOn: [2, 3] }), /It held a copy of the gateway and a copy of the app, and programs of argocd\./);
});

test('after a lost node, the DNS server also needs two copies on two nodes', async () => {
  // The new copy starts on the node that already has the other one.
  await red({ onAsk: (command, world, state) => { const pod = state.pods.find(({ metadata }) => metadata.name === 'coredns-3'); if (pod) pod.spec.nodeName = 'node-3'; } },
    /A node is ended: missed its limits\. .*not everything was healthy again after 8 minutes: 2 copies of the DNS server coredns are ready, on 1 nodes, not 2 on 2/, ['copy', 'database', 'node']);
});

test('a machine that is not ours is never ended, whatever Kubernetes says', async () => {
  for (const tags of [{ 'eks:cluster-name': 'other' }, { 'eks:nodegroup-name': 'other' }]) {
    const { world } = await red({ tags }, /the machine of the node was not ended: it does not have the tags/, ['copy', 'database']);
    assert.ok(!world.commands.some((command) => /terminate/.test(command)));
  }
  const good = { InstanceId: machineOf(1), VpcId: VPC, State: { Name: 'running' }, Tags: [{ Key: 'eks:cluster-name', Value: 'notes-api' }, { Key: 'eks:nodegroup-name', Value: 'notes-api' }] };
  assert.equal(problemOfMachine(good, machineOf(1), VPC), undefined);
  for (const [instance, vpc] of [
    [undefined, VPC], [{ ...good, InstanceId: machineOf(2) }, VPC], [{ ...good, VpcId: 'vpc-other' }, VPC], [good, undefined], [{ ...good, State: { Name: 'stopped' } }, VPC], [{ ...good, Tags: undefined }, VPC], [{ ...good, Tags: good.Tags.slice(1) }, VPC], [{ ...good, Tags: good.Tags.slice(0, 1) }, VPC],
  ]) assert.ok(problemOfMachine(instance, machineOf(1), vpc));
});

test('the node to end has exactly one copy of the gateway and one of the app, and rather no "load"', () => {
  const choose = (places, nodes = {}) => {
    const kinds = { app: ['notes-api', { 'app.kubernetes.io/name': 'notes-api' }], load: ['notes-api', { 'app.kubernetes.io/name': 'load' }], gateway: ['envoy-gateway-system', { 'gateway.envoyproxy.io/owning-gateway-name': 'notes-api' }] };
    return chooseNode({
      nodes: [1, 2, 3].map((number) => ({ metadata: { name: `n${number}`, uid: `u${number}` }, spec: { providerID: `aws:///us-east-2b/${machineOf(number)}` }, status: { conditions: READY }, ...nodes[number] })),
      pods: places.map(([kind, on, conditions = READY]) => ({ metadata: { namespace: kinds[kind][0], labels: kinds[kind][1] }, spec: { nodeName: `n${on}` }, status: { conditions } })),
    });
  };
  const both = [['app', 1], ['gateway', 1], ['app', 2], ['gateway', 2]];
  assert.deepEqual(choose([...both, ['load', 1]]), { name: 'n2', uid: 'u2', machine: machineOf(2), isFree: true });
  assert.deepEqual(choose([...both, ['load', 2]]), { name: 'n1', uid: 'u1', machine: machineOf(1), isFree: true });
  assert.equal(choose([['app', 1], ['gateway', 1], ['app', 2], ['gateway', 3], ['load', 1]]).isFree, false);
  assert.equal(choose([['app', 1], ['app', 2], ['gateway', 3], ['load', 3]]), undefined);
  // Without both copies of the app, everything would be away.
  assert.equal(choose([['app', 1], ['app', 1], ['gateway', 1], ['gateway', 2], ['load', 3]]), undefined);
  assert.equal(choose([['app', 1, NOT_READY], ['gateway', 1], ['load', 3]]), undefined);
  assert.equal(choose([...both, ['load', 3]], { 1: { status: { conditions: NOT_READY } } }).name, 'n2');
  for (const providerID of [undefined, '', 'aws:///eu-west-1a/i-0123456789abcdef0', 'aws:///us-east-2b/i-0 --all']) assert.throws(() => choose([...both, ['load', 3]], { 1: { spec: { providerID } } }), /does not say which machine/);
});

test('the numbers of "load": steps, gaps, a new start, the rate limit, and lines that are cut', () => {
  const line = (second, answers) => JSON.stringify({ time: new Date(START + second * SECOND).toISOString(), answers });
  const lines = readLines([line(0, { 200: 100 }), line(5, { 200: 120, 503: 3 }), 'noise', '{"time":"x","answers":{}}', line(10, { 200: 140, 503: 3, none: 2, 429: 50 }), line(20, { 200: 180, 503: 3, none: 2, 429: 50 }), line(25, { 200: 4 }), line(30, { 200: 27 }), line(35, { 200: 27, 429: 9 }), '{"ti'].join('\n'));
  const steps = stepsOf(lines, START);
  assert.deepEqual(steps, [
    { at: 0, total: 23, failed: 3 }, { at: 5000, total: 22, failed: 2 }, { at: 10_000 }, { at: 15_000 }, { at: 20_000 }, { at: 25_000, total: 23, failed: 0 }, { at: 30_000 },
  ]);
  assert.deepEqual(measure(steps, 35_000), { missing: 4, atLeast: 10_000 });
  assert.deepEqual(measure(steps.slice(0, 2), 10_000), { missing: 0, failing: 10_000, requests: 45, failed: 5 });
  assert.equal(measure(steps.slice(0, 2), 10_001).missing, 1);
  assert.deepEqual(measure([], 15_000), { missing: 3, atLeast: 0 });
  assert.deepEqual(stepsOf(lines, START - SECOND), [], 'the line from before the failure is gone, so nothing is known');
});

test('the numbers of "load": "lost" is a failure from its first appearance on, and a 404 is none', () => {
  const lines = [{ 200: 100 }, { 200: 120, 404: 3 }, { 200: 130, 404: 3, lost: 9 }, { 200: 140, 404: 3, lost: 18, 503: 2 }, { 200: 160, 404: 3, lost: 18, 503: 2 }, { 200: 9 }]
    .map((answers, index) => ({ at: START + index * 5 * SECOND, answers }));
  const steps = stepsOf(lines, START);
  assert.deepEqual(steps, [
    { at: 0, total: 23, failed: 0 }, { at: 5000, total: 19, failed: 9, lost: 9 }, { at: 10_000, total: 21, failed: 11, lost: 9 }, { at: 15_000, total: 20, failed: 0 }, { at: 20_000 },
  ]);
  assert.deepEqual(measure(steps.slice(0, 4), 20_000), { missing: 0, failing: 10_000, requests: 83, failed: 20, lost: 18 });
});

test('the program that kills gets only what it needs, and hits only the processes of one container', async () => {
  const { spec } = killerOf({ spec: { nodeName: 'node-1', containers: [{ image: 'IMAGE' }] } }, 'ID');
  const [{ command, image, securityContext }] = spec.containers;
  assert.deepEqual([spec.nodeName, spec.hostPID, spec.hostNetwork, spec.restartPolicy, spec.activeDeadlineSeconds, spec.automountServiceAccountToken, image, spec.volumes], ['node-1', true, undefined, 'Never', 30, false, 'IMAGE', undefined]);
  assert.deepEqual(securityContext.capabilities, { drop: ['ALL'], add: ['KILL'] });
  assert.equal(securityContext.privileged, undefined);
  assert.deepEqual(command, ['node', '-e', KILL, 'ID']);
  // With a pretend /proc.
  const killed = [];
  const groups = { 1: '0::/init', 20: '0::/../cri-containerd-ID.scope', 21: '0::/../cri-containerd-other.scope', 22: undefined, self: '0::/../cri-containerd-ID.scope' };
  const fs = { readdirSync: () => Object.keys(groups), readFileSync: (path) => { const text = groups[path.split('/')[2]]; if (!text) throw new Error('gone'); return text; } };
  const runKill = (id) => new Function('require', 'process', KILL)(() => fs, { argv: ['node', id], kill: (...args) => killed.push(args), exit: (code) => killed.push(code) });
  runKill('ID');
  assert.deepEqual(killed.splice(0), [[20, 'SIGKILL']]);
  runKill('nobody');
  assert.deepEqual(killed, [1]);
});

test('the question to the gateway prints one line, also if nobody answers', async (context) => {
  const { createServer } = await import('node:http');
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += part; }).on('end', () => {
      // Like the gateway, if it has no copy of the app: no JSON.
      if (request.url === '/broken') { response.writeHead(503).end('no healthy upstream'); return; }
      if (request.url === '/foreign') { response.writeHead(404).end('nothing here'); return; }
      if (request.url === '/null') { response.writeHead(200).end('null'); return; }
      if (request.url === '/gone') { response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}'); return; }
      // The status arrives, and then the connection breaks, or nothing more comes.
      if (['/cut', '/late'].includes(request.url)) {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 }).write('{"id":7,', () => { if (request.url === '/cut') setTimeout(() => response.destroy(), 200); });
        return;
      }
      response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 7, title: 'read', severity: 'high', ...(body && JSON.parse(body)), status: 'open', startedAt: 'then', resolvedAt: null, entries: [] }));
    });
  }).listen(0, '127.0.0.1');
  context.after(() => { server.close(); server.closeAllConnections(); }); // otherwise a failed test would never end
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/incidents`;
  const askIt = async (...values) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', ASK_GATEWAY, ...values]);
    let text = '';
    child.stdout.on('data', (part) => { text += part; });
    await once(child, 'close');
    return JSON.parse(text);
  };
  // The app only takes an incident with a title and a severity. Its status has another name here, because "status" is the one of the answer.
  assert.deepEqual(await askIt('POST', url, 'hello'), { status: 201, id: 7, title: 'hello', severity: 'low', state: 'open', startedAt: 'then', resolvedAt: null });
  assert.deepEqual(await askIt('GET', `${url}/7`), { status: 200, id: 7, title: 'read', severity: 'high', state: 'open', startedAt: 'then', resolvedAt: null });
  const other = (path) => askIt('GET', url.replace('/incidents', path));
  assert.deepEqual(await other('/broken'), { status: 503 });
  assert.deepEqual(await other('/foreign'), { status: 404 });
  assert.deepEqual(await other('/null'), { status: 200 });
  assert.deepEqual(await other('/gone'), { status: 404, error: 'not_found' });
  // On a very slow computer even the status can come too late. Then it says "no answer", which is true as well.
  for (const path of ['/cut', '/late']) assert.match((await other(path)).problem ?? 'nothing was said', /^(the answer 200 did not arrive completely|no answer)$/, path);
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  assert.deepEqual(await askIt('GET', url), { problem: 'no answer' });
});

test('README explains every message and every result of a red run, with the same words', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const script = read('../scripts/drills.js');
  const [, part] = /^- \*\*`drills` is red:\*\*([^]*?)\n- \*\*/m.exec(read('../README.md'));
  const readme = part.replace(/\s+/g, ' ');
  // What the script says: on the left. If it changes there, this test must change too. On the right the words in README, if they are shorter.
  for (const [said, explained = said] of [
    ['there is no environment'], ['not ACTIVE'], ['the cluster does not say when its hour is over'], ['"up" is not finished', 'up is not finished'], ['its job "blue-green" still runs or can still start', 'its job blue-green still runs or can still start'], ['incident-ai still has the wrong model'],
    ['the hour of the environment is nearly over'], ['no time'], ['preparing it took too long'], ['marking the environment'], ['another run of drills is working, or was stopped in the middle'], ['The last question got no answer'], ['Everything stayed healthy for a minute, and nothing showed the failure'], ['not everything is healthy'],
    ['nobody measures'], ['not everything was healthy again after'], ['the environment is being removed'], ['Kubernetes does not say which container the copy is'], ['nothing was killed: the program that should do it has failed'],
    ['not because of signal 9'], ['asking the database when it started'], ['writing an incident'], ['reading the incident'], ['a copy of the app restarted'], ['the incident from before the drill is gone'], ['the incident from before the drill is different now'],
    ['copies of ${what} are ready, on ${places} nodes, not 2 on 2', 'copies of the DNS server coredns are ready, on 1 nodes, not 2 on 2'],
    ['no node holds exactly one copy of the gateway and one of the app'], ['Kubernetes does not say which machine the node is'], ['moving "load" to another node', 'moving load to another node'], ['the pods have changed their places meanwhile'],
    ['the machine of the node was not ended'], ['One node is still closed for new pods'], ['no report'], ['The mark of this run is still in the cluster'], ['nobody knows whether something was broken'], ['but it happened'], ['nothing was broken'],
  ]) {
    assert.ok(script.includes(said), `the script no longer says: ${said}`);
    assert.ok(readme.includes(explained), `README does not explain: ${explained}`);
  }
  const outcomes = [...script.matchAll(/outcome(?: =|:) ([^;,]*)/g)].flatMap(([, value]) => [...value.matchAll(/'([^']+)'/g)].map(([, word]) => word));
  assert.deepEqual([...new Set(outcomes)].sort(), ['broken off', 'missed its limits', 'never happened', 'no clear answer', 'nobody measured', 'not proven', 'not run', 'refused', 'within its limits']);
  for (const outcome of outcomes.filter((each) => each !== 'within its limits')) assert.ok(readme.includes(`**"${outcome}":**`), outcome);
});

test('nothing private gets into the log or the report', async () => {
  const account = '1234'.repeat(3);
  const secret = `machine ${machineOf(1)} at ip-10-0-1-2.us-east-2.compute.internal 10.0.1.2 is not allowed for arn:aws:sts::${account}:assumed-role/x`;
  const { run, world } = pretend({ node: { error: Object.assign(new Error(secret), { code: 'UnauthorizedOperation' }) } });
  let message;
  await assert.rejects(run(), (error) => { message = error.message; return true; });
  for (const text of [message, world.text, ...world.logs]) assert.doesNotMatch(text, /i-0|ip-10|10\.0\.1|arn:|1234/);
  assert.match(message, /\(a machine\)/);
});
