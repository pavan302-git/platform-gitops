// Causes three real failures in the running environment, one after the other: a killed copy of the app, a restarted database, an ended node.
// Measures what a client notices, and how long the repair takes. Green only if all three really happened and stayed within their limits.
// Only the workflow runs it: node scripts/drills.js
// It never creates or removes an environment, and never changes git.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAws } from './check-foundation.js';
import { conditionOf, createKubectl, isRunning, problemsOfApp } from './deploy.js';
import { drillReport } from './drill-report.js';
import { readTime } from './environment.js';
import { RESERVED, WRONG } from './releases.js';
import { plain } from './report.js';

const MINUTE = 60_000;
const NAME = 'notes-api'; // of the cluster, its nodes, the database and the app
const NODES = 3;
export const STEP = 5000; // the program "load" writes its numbers every 5 seconds: cluster/notes-api/files/load.mjs
// The goals of the contract. failing: how long requests may fail, in all. repair: when everything must be healthy again.
export const LIMITS = {
  copy: { failing: 10_000, repair: 2 * MINUTE },
  database: { failing: 2 * MINUTE },
  node: { failing: MINUTE, repair: 8 * MINUTE },
};
// How long each part may take at most. The contract has no goal for the repair after the database, so there "repair" is only how long we wait.
export const PARTS = {
  copy: { prepare: 30_000, repair: LIMITS.copy.repair },
  database: { prepare: 30_000, repair: 4 * MINUTE },
  node: { prepare: 90_000, repair: LIMITS.node.repair },
};
export const SETTLE = 30_000; // until the last numbers have arrived, and for the last questions
export const NEEDS = Object.fromEntries(Object.entries(PARTS).map(([name, { prepare, repair }]) => [name, prepare + repair + SETTLE]));
// Of that, for the last numbers and for the last questions about the app.
const COUNT = 20_000;
// No drill is faster than this. Only to say before the first one which others certainly have no time.
const FASTEST = 30_000;
// Counted from the start of this script. first: everything is healthy, or it refuses. end: the last drill is over, and only the report is left.
// If every drill uses all its time: 1:30 + 3:00 + 5:00 + 10:00 = 19:30. GitHub stops the job after 25 minutes, and up to 3 pass before it starts.
export const UNTIL = { first: 90_000, end: 20 * MINUTE };
export const LONGEST_QUESTION = 30_000;
const HEALTHY_AGAIN = MINUTE; // a drill that missed its limit gets so long before the next one is given up
const EVERY = 5000;
const GATEWAY = 'http://gateway.envoy-gateway-system';
const KINDS = ['applications.argoproj.io', 'rollouts.argoproj.io', 'gateways.gateway.networking.k8s.io', 'httproutes.gateway.networking.k8s.io',
  'deployments.apps', 'statefulsets.apps', 'nodes', 'pods'].join();
const MARK = 'drills'; // a ConfigMap. Kubernetes creates it only once, so two runs can never break something at the same time
const KILLER = 'drill-kill';

// Runs with the rights of the node and not of the container: Kubernetes itself always asks a program to end first, and gives it at least 2
// seconds. From inside its container, nobody can kill the first program. The id of the container is in the name of its group of processes.
export const KILL = `const { readdirSync, readFileSync } = require('node:fs');
const isOurs = (id) => { try { return readFileSync('/proc/' + id + '/cgroup', 'utf8').includes(process.argv[1]); } catch { return false; } };
const found = readdirSync('/proc').filter((id) => /^[0-9]+$/.test(id) && isOurs(id));
for (const id of found) process.kill(Number(id), 'SIGKILL');
if (found.length === 0) process.exit(1);`;
// These run in a copy of the app, because only the cluster reaches the database and the gateway. They print one line, and never an address.
export const ASK_DATABASE = `import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000, query_timeout: 3000 });
client.on('error', () => {});
try {
  await client.connect();
  const { rows: [{ started }] } = await client.query('SELECT pg_postmaster_start_time() AS started');
  console.log(JSON.stringify({ started: started.toISOString() }));
} catch (error) { console.log(JSON.stringify({ problem: String(error.code ?? 'no answer') })); }
client.end().catch(() => {});
setTimeout(() => process.exit(), 500).unref();`;
export const ASK_GATEWAY = `const [method, url, text] = process.argv.slice(1);
try {
  const answer = await fetch(url, { method, signal: AbortSignal.timeout(5000), ...(text && { body: JSON.stringify({ text }), headers: { 'content-type': 'application/json' } }) });
  const note = await answer.json();
  console.log(JSON.stringify({ status: answer.status, id: note.id, text: note.text }));
} catch { console.log(JSON.stringify({ problem: 'no answer' })); }`;

// For the moment, only its place matters. The app's own image is already on that node.
export const killerOf = (pod, container) => ({
  apiVersion: 'v1', kind: 'Pod', metadata: { name: KILLER, namespace: NAME },
  spec: {
    nodeName: pod.spec.nodeName, hostPID: true, restartPolicy: 'Never', activeDeadlineSeconds: 30, terminationGracePeriodSeconds: 0, automountServiceAccountToken: false,
    containers: [{
      name: KILLER, image: pod.spec.containers[0].image, command: ['node', '-e', KILL, container],
      securityContext: {
        runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'], add: ['KILL'] }, seccompProfile: { type: 'RuntimeDefault' },
      },
      resources: { requests: { cpu: '25m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } },
    }],
  },
});

const labelOf = ({ metadata }, name) => metadata.labels?.[name];
const isIn = (namespace) => ({ metadata }) => metadata.namespace === namespace;
const isApp = (pod) => isIn(NAME)(pod) && labelOf(pod, 'app.kubernetes.io/name') === NAME;
const isLoad = (pod) => isIn(NAME)(pod) && labelOf(pod, 'app.kubernetes.io/name') === 'load';
const isGateway = (pod) => isIn('envoy-gateway-system')(pod) && labelOf(pod, 'gateway.envoyproxy.io/owning-gateway-name') === NAME;
const isReady = (each) => conditionOf(each, 'Ready')?.status === 'True' && !each.metadata.deletionTimestamp;
const restartsOf = (pod) => pod.status.containerStatuses?.reduce((all, { restartCount }) => all + restartCount, 0) ?? 0;
const containerOf = (pod, name) => pod.status.containerStatuses?.find((each) => each.name === name);

// The node to end: it holds one of the two copies of the gateway and of the app, so the others must go on without it. isFree: "load" is not on it.
// The id of the machine comes from the same object as the pods that decide, never from a list of AWS.
export function chooseNode({ nodes, pods }) {
  const on = ({ metadata: { name } }, isIt) => pods.filter((pod) => pod.spec.nodeName === name && isIt(pod)).length;
  const fitting = nodes.filter((node) => isReady(node) && on(node, (pod) => isGateway(pod) && isReady(pod)) === 1 && on(node, (pod) => isApp(pod) && isReady(pod)) === 1);
  const node = fitting.find((each) => on(each, isLoad) === 0) ?? fitting[0];
  if (!node) return undefined;
  const [, machine] = /^aws:\/\/\/us-east-2[a-z]\/(i-[\da-f]{8,17})$/.exec(node.spec.providerID ?? '') ?? [];
  if (!machine) throw new Error('Kubernetes does not say which machine the node is');
  return { name: node.metadata.name, uid: node.metadata.uid, machine, isFree: on(node, isLoad) === 0 };
}

// Whether AWS says the same about the machine. aws/foundation.yaml allows to end only machines with these two tags.
export function problemOfMachine(instance, machine, vpc) {
  const tag = (name) => instance?.Tags?.find(({ Key }) => Key === name)?.Value;
  if (instance?.InstanceId !== machine) return 'AWS does not know it';
  if (instance.State?.Name !== 'running') return `it is ${instance.State?.Name ?? 'in an unknown state'}, not running`;
  if (!vpc || instance.VpcId !== vpc) return 'it is not in the network of our cluster';
  return tag('eks:cluster-name') === NAME && tag('eks:nodegroup-name') === NAME ? undefined : 'it does not have the tags of our cluster and our group of nodes';
}

// The lines of "load": all answers since its start, by status. A line that is cut or is none is left out, and then its step is missing.
export function readLines(text) {
  return text.split('\n').flatMap((line) => {
    try {
      const { time, answers } = JSON.parse(line);
      return Number.isNaN(Date.parse(time)) || !answers ? [] : [{ at: Date.parse(time), answers }];
    } catch { return []; }
  });
}

// What happened between each two lines, from the line at the time "from" on. at: milliseconds after it. A step without numbers has no "total":
// a line is missing, nothing was sent, or the program has started again. 429 is the rate limit, and says nothing about a failure.
export function stepsOf(lines, from) {
  const known = lines.filter(({ at }) => at >= from);
  if (known[0]?.at !== from) return [];
  return known.slice(1).flatMap((line, index) => {
    const before = known[index];
    const number = Math.max(1, Math.round((line.at - before.at) / STEP));
    const grown = Object.keys({ ...before.answers, ...line.answers }).map((status) => [status, (line.answers[status] ?? 0) - (before.answers[status] ?? 0)]);
    const sum = (isCounted) => grown.filter(([status]) => isCounted(status)).reduce((all, [, value]) => all + value, 0);
    const total = sum((status) => status !== '429');
    if (number > 1 || total <= 0 || grown.some(([, value]) => value < 0)) return Array.from({ length: number }, (_, more) => ({ at: before.at - from + more * STEP }));
    return [{ at: before.at - from, total, failed: sum((status) => status === 'none' || status.startsWith('5')) }];
  });
}

// needed: how many milliseconds must be covered. A number that is missing makes "failing" unknown, never 0.
export function measure(steps, needed) {
  const known = steps.filter(({ total }) => total !== undefined);
  const covered = steps.length === 0 ? 0 : steps.at(-1).at + STEP;
  const missing = steps.length - known.length + Math.max(0, Math.ceil((needed - covered) / STEP));
  const sum = (key) => known.reduce((all, each) => all + each[key], 0);
  const failing = known.filter(({ failed }) => failed > 0).length * STEP;
  return missing > 0 ? { missing, atLeast: failing } : { missing, failing, requests: sum('total'), failed: sum('failed') };
}

const shown = (time) => (time % MINUTE === 0 ? `${time / MINUTE} minutes` : `${Math.round(time / 1000)} seconds`);

export function createDrills({
  aws, kubectl, run: runId, write, sleep = pause, clock = () => performance.now(), now = Date.now, log = console.log,
}) {
  const started = clock();
  const passed = () => clock() - started;
  const final = (message) => Object.assign(new Error(message), { isFinal: true });
  const ask = (limit, args, options) => kubectl(args, { ...options, timeout: Math.max(1000, Math.min(LONGEST_QUESTION, limit - passed())) });
  let vpc;

  // Asks until it is done. Without an answer it asks again, but at the limit that is an error.
  async function until(limit, what, look) {
    for (;;) {
      let reason;
      try {
        const result = await look();
        if (result.done) return result;
        reason = result.text;
      } catch (error) {
        if (error.isFinal) throw error;
        reason = plain(error.message);
      }
      if (passed() + EVERY >= limit) throw new Error(`${what}: ${reason}`);
      await sleep(EVERY);
    }
  }

  // One look at everything, so that all parts belong to the same moment.
  function look(limit) {
    const { items } = JSON.parse(ask(limit, ['get', KINDS, '--all-namespaces', '--output', 'json']));
    const of = (kind, isIt = () => true) => items.filter((each) => each.kind === kind && isIt(each));
    return { nodes: of('Node'), pods: of('Pod'), rollouts: of('Rollout', isIn(NAME)), programs: [...of('Deployment'), ...of('StatefulSet')], applications: of('Application', isIn('argocd')), gateways: of('Gateway', isIn(NAME)), routes: of('HTTPRoute', isIn(NAME)) };
  }

  const databaseStatus = () => aws('rds', 'describe-db-instances', '--db-instance-identifier', NAME).DBInstances?.[0]?.DBInstanceStatus;

  // Like verify-environment, and more: three ready nodes, two copies of the gateway on different nodes, "load", and the programs themselves.
  // The last one, because Argo CD could be on the lost node. Then its last words are still "Healthy".
  function problemsIn({ nodes, pods, rollouts: [rollout], programs, applications, gateways, routes }) {
    const { phase, abort, currentPodHash, stableRS, observedGeneration } = rollout?.status ?? {};
    const ready = nodes.filter((node) => isReady(node) && !node.spec.unschedulable).length;
    const copies = pods.filter((pod) => isGateway(pod) && isReady(pod));
    const places = new Set(copies.map(({ spec }) => spec.nodeName)).size;
    const load = pods.filter((pod) => isLoad(pod) && isReady(pod)).length;
    const waiting = programs.filter((each) => each.spec.replicas !== 0 && !isRunning(each)).map(({ metadata }) => metadata.name);
    const problems = [
      ...problemsOfApp({ applications, pods: pods.filter(isApp), gateways, routes }),
      ...(nodes.length === NODES && ready === NODES ? [] : [`${ready} of ${nodes.length} nodes are ready, not ${NODES} of ${NODES}`]),
      ...(copies.length === 2 && places === 2 ? [] : [`${copies.length} copies of the gateway are ready, on ${places} nodes, not 2 on 2`]),
      ...(load === 1 ? [] : ['the program "load" does not run']),
      ...(phase === 'Healthy' && !abort && currentPodHash === stableRS && observedGeneration === String(rollout.metadata.generation) ? [] : [`the app is ${plain(phase) || 'unknown'}`]),
      ...(waiting.length === 0 ? [] : [`not ready: ${waiting.join(', ')}`]),
    ];
    if (problems.length > 0) return problems;
    const status = databaseStatus();
    return status === 'available' ? [] : [`the database is ${plain(status) || 'unknown'}`];
  }

  // "down" or the end of the hour. Nothing can get healthy again then, and nothing may be broken any more.
  function isRemoved() {
    try {
      return aws('eks', 'describe-nodegroup', '--cluster-name', NAME, '--nodegroup-name', NAME).nodegroup?.status === 'DELETING';
    } catch (error) {
      return error.code === 'ResourceNotFoundException';
    }
  }
  const stopIfRemoved = () => { if (isRemoved()) throw final('the environment is being removed'); };

  const healthy = (limit) => until(limit, 'not everything is healthy', () => {
    const state = look(limit);
    const problems = problemsIn(state);
    return { done: problems.length === 0, state, text: problems.join('; ') };
  });

  // Returns when the hour is over.
  function readEnvironment() {
    const read = (what, question) => {
      try {
        return question();
      } catch (error) {
        throw error.code === 'ResourceNotFoundException' ? new Error(`there is no environment: AWS has no ${what}. Start up first`) : error;
      }
    };
    const { cluster } = read('cluster', () => aws('eks', 'describe-cluster', '--name', NAME));
    const { nodegroup } = read('nodes', () => aws('eks', 'describe-nodegroup', '--cluster-name', NAME, '--nodegroup-name', NAME));
    for (const [what, status] of [['cluster is', cluster?.status], ['group of nodes is', nodegroup?.status]]) {
      if (status !== 'ACTIVE') throw new Error(`the ${what} ${plain(status) || 'unknown'}, not ACTIVE. The environment is just being created or removed`);
    }
    vpc = cluster.resourcesVpcConfig?.vpcId;
    const over = readTime(cluster.tags?.['expires-at']);
    if (over === undefined) throw new Error('could not check: the cluster does not say when its hour is over');
    return over;
  }

  // The bad release is the last thing that "up" does. So it is over when the version with the wrong setting exists, and nothing uses the
  // setting any more. Whether the job "releases" is green, or still writes its report, cannot be seen here.
  function checkReleases(limit) {
    const { items } = JSON.parse(ask(limit, ['get', 'replicasets.apps,rollouts.argoproj.io', '--namespace', NAME, '--output', 'json']));
    const { spec } = JSON.parse(ask(limit, ['get', 'applications.argoproj.io', NAME, '--namespace', 'argocd', '--output', 'json']));
    const isWrong = (each) => each.spec.template.spec.containers[0].env?.some(({ name, value }) => name === 'PGOPTIONS' && value === WRONG);
    const values = spec.source.helm?.valuesObject ?? {};
    const isBack = !['version', 'release', 'databaseOptions'].some((key) => values[key] !== undefined) && items.some(({ kind }) => kind === 'Rollout') && !items.some((each) => each.kind === 'Rollout' && isWrong(each));
    if (!isBack || !items.some((each) => each.kind === 'ReplicaSet' && isWrong(each))) {
      throw new Error('"up" is not finished with its releases. Wait until its job "releases" is over. If its good release was red, there was no bad one, and the drills cannot run in this environment');
    }
  }

  // If the answer to our own question got lost, the mark can already be ours.
  const mark = (limit) => until(limit, 'marking the environment', () => {
    try {
      ask(limit, ['create', 'configmap', MARK, '--namespace', NAME, `--from-literal=run=${runId}`]);
    } catch (error) {
      if (!/already exists/.test(error.message)) throw error;
      const { data } = JSON.parse(ask(limit, ['get', 'configmap', MARK, '--namespace', NAME, '--output', 'json']));
      if (data?.run !== runId) throw final('another run of drills is working, or was stopped in the middle. README.md says what to do');
    }
    return { done: true };
  });

  const inApp = (limit, pod, script, ...values) => JSON.parse(ask(limit, ['exec', pod.metadata.name, '--namespace', NAME, '--container', NAME, '--', 'node', '--input-type=module', '--eval', script, ...values]));
  const readLoad = (limit, pod) => readLines(ask(limit, ['logs', pod.metadata.name, '--namespace', NAME, '--tail', '400']));

  const drills = [{
    name: 'copy', title: 'A copy of the app is killed',
    prepare({ pods }, limit) {
      const [pod] = pods.filter((each) => isApp(each) && isReady(each)).sort((one, other) => (one.metadata.name < other.metadata.name ? -1 : 1));
      const old = containerOf(pod, NAME);
      const [, container] = /^containerd:\/\/([\da-f]{64})$/.exec(old?.containerID ?? '') ?? [];
      if (!container) throw new Error('Kubernetes does not say which container the copy is');
      ask(limit, ['delete', 'pod', KILLER, '--namespace', NAME, '--ignore-not-found', '--grace-period=0', '--force']);
      return {
        what: 'One of the two copies was killed with signal 9 on its node, so it had no time to finish anything.',
        cause: (end) => ask(end, ['create', '--filename', '-'], { input: JSON.stringify(killerOf(pod, container)) }),
        happened(state) {
          const current = containerOf(state.pods.find(({ metadata }) => metadata.uid === pod.metadata.uid) ?? { status: {} }, NAME);
          const ended = [current?.lastState?.terminated, current?.state?.terminated].find((each) => each?.containerID === old.containerID);
          if (ended) {
            if (ended.exitCode !== 137) throw final(`the copy ended with code ${ended.exitCode}, not because of signal 9`);
            return 'Kubernetes says that this container ended with code 137, which is signal 9';
          }
          const killer = state.pods.find(({ metadata }) => metadata.name === KILLER && metadata.namespace === NAME);
          if (killer?.status.phase === 'Failed') throw final('nothing was killed: the program that should do it has failed');
          return undefined;
        },
        clean: () => ask(Infinity, ['delete', 'pod', KILLER, '--namespace', NAME, '--ignore-not-found', '--grace-period=0', '--force']),
      };
    },
  }, {
    name: 'database', title: 'The database restarts',
    async prepare({ pods }, limit) {
      const copies = pods.filter((each) => isApp(each) && isReady(each));
      const [pod] = copies;
      const before = await until(limit, 'asking the database when it started', () => { const { started: time, problem } = inApp(limit, pod, ASK_DATABASE); return { done: time, time, text: problem }; });
      const text = `from the drill ${runId}`;
      const { id } = await until(limit, 'writing a note', () => { const { status, id: number, problem } = inApp(limit, pod, ASK_GATEWAY, 'POST', `${GATEWAY}/notes`, text); return { done: status === 201 && Number.isInteger(number), id: number, text: problem ?? `the answer was ${status}` }; });
      return {
        what: 'The database was restarted through AWS.',
        cause: () => aws('rds', 'reboot-db-instance', '--db-instance-identifier', NAME),
        happened(state) {
          // Any copy can ask. Whether the first one is still there is another question.
          const { started: time, problem } = inApp(Infinity, state.pods.find((each) => isApp(each) && containerOf(each, NAME)?.state?.running) ?? pod, ASK_DATABASE);
          if (problem) throw new Error(`the database does not answer: ${problem}`);
          return time && Date.parse(time) > Date.parse(before.time) ? 'Postgres says that it started again later than before the drill' : undefined;
        },
        async after(state, end) {
          const isSame = copies.every((copy) => state.pods.some((each) => each.metadata.uid === copy.metadata.uid && restartsOf(each) === restartsOf(copy)));
          if (!isSame) return 'a copy of the app restarted, so it did not recover by itself';
          const note = await until(end, 'reading the note', () => { const answer = inApp(end, pod, ASK_GATEWAY, 'GET', `${GATEWAY}/notes/${id}`); return { done: answer.status === 200 || answer.status === 404, ...answer, text: answer.problem ?? answer.text }; });
          return note.status === 200 && note.text === text ? undefined : 'the note from before the drill is gone';
        },
        good: 'No copy of the app restarted, and the note from before the drill is still there.',
      };
    },
  }, {
    name: 'node', title: 'A node is ended',
    async prepare(first, limit) {
      let state = first;
      let node = chooseNode(state);
      if (!node) throw new Error('no node holds exactly one copy of the gateway and one of the app, so losing one would show something else');
      const isMoved = !node.isFree;
      if (isMoved) {
        // Nobody else would measure. The mark on the node disappears together with it.
        const old = node;
        const back = () => ask(Infinity, ['uncordon', old.name]);
        try {
          ask(limit, ['cordon', old.name]);
          ask(limit, ['delete', 'pod', state.pods.find((pod) => isLoad(pod)).metadata.name, '--namespace', NAME, '--wait=false']);
          ({ state } = await until(limit, 'moving "load" to another node', () => {
            const found = look(limit);
            const [pod, ...others] = found.pods.filter(isLoad);
            const isThere = others.length === 0 && pod && isReady(pod) && pod.spec.nodeName !== old.name;
            return { done: isThere && readLoad(limit, pod).length >= 2, state: found, text: 'it does not send there yet' };
          }));
          node = chooseNode(state);
          if (node?.uid !== old.uid || !node.isFree) throw new Error('the pods have changed their places meanwhile');
        } catch (error) {
          try { back(); } catch { error.message += '. One node is still closed for new pods'; }
          throw error;
        }
      }
      const uncordon = () => { if (isMoved) ask(Infinity, ['uncordon', node.name]); };
      const instance = () => aws('ec2', 'describe-instances', '--instance-ids', node.machine).Reservations?.flatMap(({ Instances }) => Instances)[0];
      try {
        const problem = problemOfMachine(instance(), node.machine, vpc);
        if (problem) throw new Error(`the machine of the node was not ended: ${problem}`);
      } catch (error) {
        try { uncordon(); } catch { error.message += '. One node is still closed for new pods'; }
        throw error;
      }
      const also = [...new Set(state.pods.filter(({ metadata, spec }) => spec.nodeName === node.name && !['kube-system', NAME, 'envoy-gateway-system'].includes(metadata.namespace)).map(({ metadata }) => metadata.namespace))].sort();
      return {
        state,
        what: `One of the three machines was ended in AWS, without an orderly shutdown. It held a copy of the gateway and a copy of the app${also.length > 0 ? `, and programs of ${also.join(', ')}` : ''}.${isMoved ? ' Before that, "load" was moved to another node.' : ''}`,
        // Without the last option, the machine would first end its programs in good order for up to 2 and a half minutes. That is no loss.
        cause: () => aws('ec2', 'terminate-instances', '--instance-ids', node.machine, '--skip-os-shutdown'),
        refused: uncordon,
        happened: () => (['shutting-down', 'terminated'].includes(instance()?.State?.Name) ? 'AWS says that this machine is ended' : undefined),
        // For almost a minute, Kubernetes still calls the lost node ready.
        problems: ({ nodes }) => (nodes.some(({ metadata }) => metadata.uid === node.uid) ? ['the lost node is still in the cluster'] : []),
        good: 'AWS replaced the node.',
      };
    },
  }];

  // From the line of "load" just before the failure until everything is healthy again and the last late answers are counted.
  async function count(drill, load, base, until_) {
    const needed = until_ - base.passed + STEP;
    let steps = [];
    const limit = passed() + COUNT;
    for (;;) {
      try { steps = stepsOf(readLoad(limit, load), base.at); } catch { /* asked again */ }
      if (measure(steps, needed).missing === 0 || passed() + EVERY >= limit) break;
      await sleep(EVERY);
    }
    // What came after that does not belong to the drill.
    drill.steps = steps.filter(({ at }) => at < needed);
    Object.assign(drill, measure(drill.steps, needed));
  }

  async function perform(drill, first, end) {
    const { prepare: toPrepare, repair: toWait } = PARTS[drill.name];
    let prepared;
    let load;
    let base;
    let problems = [];
    let last = first;
    drill.outcome = 'broken off';
    try {
      const ready = Math.min(end, passed() + toPrepare);
      prepared = await drill.prepare(first, ready);
      load = (prepared.state ?? first).pods.find((pod) => isLoad(pod) && isReady(pod));
      base = await until(Math.max(ready, passed() + EVERY), 'nobody measures: the program "load" shows no numbers', () => {
        const line = readLoad(passed() + LONGEST_QUESTION, load).at(-1);
        return { done: line, at: line?.at, passed: passed(), text: 'its log is empty' };
      });
    } catch (error) {
      try { prepared?.refused?.(); } catch { /* the reason below matters more */ }
      drill.reason = `nothing was broken. ${plain(error.message, 600)}`;
      return;
    }
    drill.what = prepared.what;
    drill.at = now();
    const from = passed();
    drill.startedAt = from;
    log(`${drill.title}: now.`);
    let reason;
    try {
      try {
        await prepared.cause(from + LONGEST_QUESTION);
      } catch (error) {
        drill.outcome = 'refused';
        try { prepared.refused?.(); } catch { /* the reason below matters more */ }
        throw final(`${error.code || /An error occurred \(|Error from server|forbidden/i.test(error.message) ? 'it was refused, so nothing was broken' : 'there was no clear answer, so nobody knows whether something was broken'}: ${plain(error.message)}`);
      }
      const limit = Math.min(end - SETTLE, from + toWait);
      let unknown;
      for (;;) {
        try {
          last = look(limit);
          problems = [...problemsIn(last), ...(prepared.problems?.(last) ?? [])];
          unknown = 'nobody could check';
          drill.proof ??= prepared.happened(last);
          unknown = undefined;
          if (drill.proof && problems.length === 0) {
            drill.repair = passed() - from;
            break;
          }
        } catch (error) {
          if (error.isFinal) throw error;
          unknown ??= 'nobody could check';
          problems = [plain(error.message)];
        }
        stopIfRemoved();
        if (passed() + EVERY >= limit) break;
        await sleep(EVERY);
      }
      if (!drill.proof) {
        drill.outcome = unknown ? 'not proven' : 'never happened';
        throw final(`${unknown ? 'nobody knows whether the failure happened' : 'the failure never happened'}, so this proves nothing${problems.length > 0 ? `. The last state: ${problems.join('; ')}` : ''}`);
      }
    } catch (error) {
      reason = plain(error.message, 600);
    }
    await count(drill, load, base, passed());
    try { prepared.clean?.(); } catch { /* it ends by itself after 30 seconds */ }
    if (reason) {
      drill.reason = reason;
      return;
    }
    const { failing, repair } = LIMITS[drill.name];
    const reasons = [
      ...(drill.missing > 0 ? [`${drill.missing} steps of ${STEP / 1000} seconds have no numbers from the program "load"`] : []),
      ...(drill.failing > failing || drill.atLeast > failing ? [`requests failed for ${drill.missing > 0 ? 'at least ' : ''}${Math.round((drill.failing ?? drill.atLeast) / 1000)} seconds, allowed are ${failing / 1000}`] : []),
      ...(drill.repair === undefined ? [`not everything was healthy again after ${shown(toWait)}: ${problems.join('; ')}`]
        : drill.repair > (repair ?? Infinity) ? [`the repair took ${Math.round(drill.repair / 1000)} seconds, allowed are ${repair / 1000}`] : []),
    ];
    if (drill.repair !== undefined) {
      try {
        const problem = await prepared.after?.(last, passed() + SETTLE - COUNT);
        if (problem) reasons.push(problem);
      } catch (error) {
        reasons.push(plain(error.message));
      }
    }
    drill.outcome = reasons.length === 0 ? 'within its limits' : drill.missing > 0 ? 'nobody measured' : 'missed its limits';
    drill.isRight = reasons.length === 0;
    drill.reason = plain(reasons.join('. '), 900) || ['Everything stayed within the limits.', prepared.good].filter(Boolean).join(' ');
  }

  // Which drills have no time, before anything is broken. certain: even if all before them are very fast.
  function announce(end) {
    let slow = passed();
    let fast = passed();
    const [certain, perhaps] = [[], []];
    for (const { name, title } of drills) {
      if (fast + NEEDS[name] > end) certain.push(title);
      else if (slow + NEEDS[name] > end) perhaps.push(title);
      slow += NEEDS[name];
      fast += FASTEST;
    }
    if (certain.includes(drills[0].title)) throw new Error('the hour of the environment is nearly over: no time even for the first drill');
    const notes = [
      ...(certain.length > 0 ? [`No time is left for: ${certain.join(', ')}`] : []),
      ...(perhaps.length > 0 ? [`Only if the ones before are fast enough: ${perhaps.join(', ')}`] : []),
    ];
    notes.forEach((note) => log(`${note}.`));
    return notes;
  }

  async function run() {
    const results = drills.map((each) => ({ ...each, limits: LIMITS[each.name], outcome: 'not run', isRight: false, steps: [] }));
    const problems = [];
    let notes = [];
    let isMarked = false;
    let isThere = false;
    const say = (error) => problems.push(plain(error.message, 800));
    try {
      const over = readEnvironment();
      isThere = true;
      const end = Math.min(UNTIL.end, passed() + over - RESERVED - now());
      if (passed() + NEEDS[results[0].name] > end) throw new Error('the hour of the environment is nearly over: no time even for the first drill');
      try { checkReleases(UNTIL.first); } catch (error) {
        throw /NotFound|not found|doesn't have a resource type/.test(error.message) ? new Error('"up" is not finished: notes-api is not installed yet') : error;
      }
      await mark(UNTIL.first);
      isMarked = true;
      let { state } = await healthy(UNTIL.first);
      notes = announce(end);
      for (const [index, drill] of results.entries()) {
        const before = results[index - 1];
        try {
          stopIfRemoved();
          if (before && !before.proof) throw new Error('the failure before it was refused or is not proven, or nothing was broken');
          if (before) ({ state } = await healthy(Math.min(end, passed() + HEALTHY_AGAIN)));
          if (passed() + NEEDS[drill.name] > end) throw new Error(`no time: it needs up to ${shown(NEEDS[drill.name])}, and the last ${RESERVED / MINUTE} minutes of the hour belong to the removal`);
        } catch (error) {
          for (const each of results.slice(index)) each.reason = plain(error.message, 600);
          break;
        }
        await perform(drill, state, end);
        log(`${drill.title}: ${drill.outcome}. ${plain(drill.reason, 900)}`);
      }
    } catch (error) {
      say(error);
      for (const each of results) each.reason ??= 'nothing was broken, because the run stopped before';
    }
    if (problems.length === 0) for (const { title, outcome, isRight, reason } of results) if (!isRight) problems.push(`${title}: ${outcome}. ${plain(reason, 800)}`);
    if (isMarked) {
      try {
        ask(passed() + LONGEST_QUESTION, ['delete', 'configmap', MARK, '--namespace', NAME, '--ignore-not-found']);
      } catch (error) {
        log(`The mark of this run is still in the cluster, so no other run can start: ${plain(error.message)}`);
      }
    }
    try {
      write(drillReport({ drills: results, problems, notes, took: passed() }));
    } catch (error) {
      say(new Error(`no report: ${error.message}`));
    }
    if (problems.length === 0) return;
    const stays = isThere && !problems.some((problem) => problem.includes('being removed'));
    throw new Error(`${problems.join('. ')}${stays ? '. The environment stays until its hour is over. To end it sooner, run down' : ''}`);
  }

  return { run };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A question that hangs must not use up the time of the removal.
  const aws = createAws((command, args, options) => spawnSync(command, args, { ...options, timeout: LONGEST_QUESTION }));
  const kubectl = createKubectl(aws);
  try {
    await createDrills({
      aws, kubectl, run: `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`, write: (text) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, text),
    }).run();
    console.log('DRILLS PASSED');
  } catch (error) {
    console.log(`::error::${plain(error.message, 3000)}`);
    process.exitCode = 1;
  } finally {
    kubectl.close();
  }
}
