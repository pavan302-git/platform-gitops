// Causes three real failures in the running environment, one after the other: a killed copy of the app, a restarted database, an ended node.
// Measures what a client notices, and how long the repair takes. After each one it records an incident, and incident-ai suggests the cause without
// knowing what was broken: see scripts/drill-incident.js. Green only if all three really happened and stayed within their limits, and all three
// causes were right.
// Only the workflow runs it: node scripts/drills.js
// It never creates or removes an environment, and never changes git.
import { spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { usageOf } from './blue-green-report.js';
import { QUERY, readNumbers, WRONG_MODEL } from './blue-green.js';
import { OVER } from './changes.js';
import { createAws } from './check-foundation.js';
import { conditionOf, createKubectl, isRunning, problemsOfApp } from './deploy.js';
import { createExplain } from './drill-incident.js';
import { drillReport } from './drill-report.js';
import { readTime } from './environment.js';
import { PROMETHEUS, RESERVED, WRONG } from './releases.js';
import { isFailed, plain, publish } from './report.js';

const MINUTE = 60_000;
const NAME = 'notes-api'; // of the cluster, its nodes, the database and the app
const AI = 'incident-ai'; // the service beside it. Nothing here breaks it on purpose, but it must be healthy too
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
// After "healthy", Envoy still needs up to 3 seconds to use a copy again (cluster/notes-api/templates/gateway.yaml), and a request gets its
// answer or gives up after 5. What fails until then still belongs to the drill.
export const LATE = 10_000;
// Until the numbers of all that have arrived: what is late, the rest of a step, and the way of the log.
const COUNT = 30_000;
const LAST = 10_000; // for the last questions about the app
export const SETTLE = COUNT + LAST;
export const NEEDS = Object.fromEntries(Object.entries(PARTS).map(([name, { prepare, repair }]) => [name, prepare + repair + SETTLE]));
// Between "everything is healthy" and the next failure. incident-ai looks from 10 seconds before an incident on, and it must not see the end of the
// one before. After a repair in time, it passes within SETTLE, which NEEDS already contains. After a repair that came too late, it begins only then, and
// reserveFor() adds it.
export const APART = 30_000;
// Between the end of one drill with its incident and the start of the next: whether the environment is being removed, and whether everything is
// healthy, each up to twice. NEEDS does not contain it. The AI can still cost a drill its time in two cases, if the hour ends in
// just these seconds. Something gets healthy only after the incident: then this look can see it a few seconds later than without the AI. Or the
// answers in between are very slow: more than about 4 seconds each, or about 2 if it has to look twice.
const BETWEEN = 15_000;
// Prometheus reads the numbers of the AI every 5 seconds, and waits up to 4 for them.
const FRESH = 10_000;
// No drill is faster than this. Only to say before the first one which others certainly have no time.
const FASTEST = 30_000;
// Counted from the start of this script. first: everything is healthy, or it refuses. end: the last drill is over, and only the report is left.
// If every drill uses all its time: 1:30 + 3:10 + 5:10 + 10:10 = 20:00. After that, at most 30 seconds for the last questions, and 1 minute to upload the report. GitHub stops the job after 25 minutes, and up to 3 pass before it starts.
// An incident with its questions to the AI can take 1:40 (ASKING in scripts/drill-incident.js), normally less than half a minute. It gets only the time
// that no drill after it could need, and nothing after "end". So in that longest case it is left out, and the 20 minutes stay.
export const UNTIL = { first: 90_000, end: 20 * MINUTE };
export const LONGEST_QUESTION = 30_000;
const DOUBT = MINUTE; // if nobody said clearly whether something was broken, and everything stays healthy: how long to look for the proof
const HEALTHY_AGAIN = MINUTE; // a drill that missed its limit gets so long before the next one is given up
const EVERY = 5000;
const GATEWAY = 'http://gateway.envoy-gateway-system';
const KINDS = ['applications.argoproj.io', 'rollouts.argoproj.io', 'gateways.gateway.networking.k8s.io', 'httproutes.gateway.networking.k8s.io',
  'deployments.apps', 'statefulsets.apps', 'nodes', 'pods'].join();
const MARK = 'drills'; // a ConfigMap. Kubernetes creates it only once, so two runs can never break something at the same time
const KILLER = 'drill-kill';
// Not where the app is: incident-ai lists the pods and events there, and this name would tell it the cause.
export const KILLER_PLACE = 'argocd';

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
// "status" is the one of the answer, and "state" the one of the incident.
export const ASK_GATEWAY = `const [method, url, title] = process.argv.slice(1);
try {
  const answer = await fetch(url, { method, signal: AbortSignal.timeout(5000), ...(title && { body: JSON.stringify({ title, severity: 'low' }), headers: { 'content-type': 'application/json' } }) });
  const { status } = answer;
  const body = await answer.text().catch(() => undefined); // the status can arrive without the rest
  let found = {};
  try { found = JSON.parse(body) ?? {}; } catch { /* an error of the gateway itself is no JSON */ }
  const { id, severity, startedAt, resolvedAt, error } = found;
  console.log(JSON.stringify(body === undefined ? { status, problem: 'the answer ' + status + ' did not arrive completely' } : { status, id, title: found.title, severity, state: found.status, startedAt, resolvedAt, error }));
} catch { console.log(JSON.stringify({ problem: 'no answer' })); }`;

// For the moment, only its place matters. The app's own image is already on that node.
export const killerOf = (pod, container) => ({
  apiVersion: 'v1', kind: 'Pod', metadata: { name: KILLER, namespace: KILLER_PLACE },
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

// Only what proves that nothing was done: a missing right, or a request that makes no sense. Everything else is unclear. After InternalError
// something can have happened anyway, and InvalidDBInstanceState can come because a first request had worked and only its answer got lost.
const REFUSALS = ['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation', 'AuthFailure', 'OperationNotPermitted', 'InvalidParameterValue', 'InvalidParameterCombination', 'MissingParameter', 'ValidationError'];
export const isRefused = ({ code, message }) => REFUSALS.includes(code) || /Error from server \((?:Forbidden|Invalid|BadRequest)\)|^could not check: kubectl create: The Pod "[\w-]+" is invalid/.test(message);

const labelOf = ({ metadata }, name) => metadata.labels?.[name];
const isIn = (namespace) => ({ metadata }) => metadata.namespace === namespace;
const isApp = (pod) => isIn(NAME)(pod) && labelOf(pod, 'app.kubernetes.io/name') === NAME;
const isAi = (pod) => isIn(AI)(pod) && labelOf(pod, 'app.kubernetes.io/name') === AI;
const isLoad = (pod) => isIn(NAME)(pod) && labelOf(pod, 'app.kubernetes.io/name') === 'load';
const isGateway = (pod) => isIn('envoy-gateway-system')(pod) && labelOf(pod, 'gateway.envoyproxy.io/owning-gateway-name') === NAME;
const isDns = (pod) => isIn('kube-system')(pod) && labelOf(pod, 'k8s-app') === 'kube-dns';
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
// lost: how many of the failed ones no longer found a stored incident, if any.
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
    const lost = sum((status) => status === 'lost');
    return [{ at: before.at - from, total, failed: sum(isFailed), ...(lost > 0 && { lost }) }];
  });
}

// needed: how many milliseconds must be covered. A number that is missing makes "failing" unknown, never 0.
export function measure(steps, needed) {
  const known = steps.filter(({ total }) => total !== undefined);
  const covered = steps.length === 0 ? 0 : steps.at(-1).at + STEP;
  const missing = steps.length - known.length + Math.max(0, Math.ceil((needed - covered) / STEP));
  const sum = (key) => known.reduce((all, each) => all + (each[key] ?? 0), 0);
  const failing = known.filter(({ failed }) => failed > 0).length * STEP;
  const lost = sum('lost');
  return missing > 0 ? { missing, atLeast: failing } : { missing, failing, requests: sum('total'), failed: sum('failed'), ...(lost > 0 && { lost }) };
}

const shown = (time) => (time % MINUTE === 0 ? `${time / MINUTE} minutes` : `${Math.round(time / 1000)} seconds`);

export function createDrills({
  aws, kubectl, run: runId, write, sleep = pause, clock = () => performance.now(), now = Date.now, log = console.log,
}) {
  const started = clock();
  const passed = () => clock() - started;
  const final = (message) => Object.assign(new Error(message), { isFinal: true });
  // Every part has an end, and no question may last beyond it: at most 1 second. The questions to AWS get the same limit, see below.
  let deadline = Infinity;
  const longest = (limit = Infinity) => Math.max(1000, Math.min(LONGEST_QUESTION, limit - passed(), deadline - passed()));
  const ask = (limit, args, options) => kubectl(args, { ...options, timeout: longest(limit) });
  const explain = createExplain({ ask, passed });
  let vpc;

  // The pause between two rounds of questions. What the questions took is part of it, so that the time of a repair is as exact as possible.
  // The last round starts early enough for its answers, as far as the rounds before tell. pause: false if there is no time for another one.
  function rounds() {
    let began;
    let fastest = 0;
    let slowest = 0;
    return {
      begin() { began = passed(); },
      complete() {
        fastest = Math.min(fastest || Infinity, passed() - began);
        slowest = Math.max(slowest, passed() - began);
      },
      isLong: () => passed() - began > slowest + 1000, // than every complete one before
      async pause(limit) {
        const next = Math.min(Math.max(began + EVERY, passed() + 1000), limit - fastest - 1000);
        if (next <= passed()) return false;
        await sleep(next - passed());
        return true;
      },
    };
  }

  // The last real answer stays the reason, also if a later question got none. at: when that answer came, undefined if there never was one.
  const told = (reason, at, silent) => {
    if (silent === undefined) return reason;
    return at === undefined || !reason ? silent : `${reason} (read ${Math.round((passed() - at) / 1000)} seconds before the end). The last question got no answer: ${silent}`;
  };

  // Asks until it is done. Without an answer it asks again, but at the limit that is an error.
  // isFirst: the very first answer said "done".
  async function until(limit, what, look) {
    const round = rounds();
    let isFirst = true;
    let reason;
    let at;
    let silent;
    for (;;) {
      round.begin();
      try {
        const result = await look();
        if (result.done) return { ...result, isFirst };
        reason = result.text;
        at = passed();
        silent = undefined;
        round.complete();
      } catch (error) {
        if (error.isFinal) throw error;
        silent = plain(error.message);
      }
      isFirst = false;
      if (!await round.pause(limit)) throw new Error(`${what}: ${told(reason, at, silent)}`);
    }
  }

  // One look at everything, so that all parts belong to the same moment.
  function look(limit) {
    const { items } = JSON.parse(ask(limit, ['get', KINDS, '--all-namespaces', '--output', 'json']));
    const of = (kind, isIt = () => true) => items.filter((each) => each.kind === kind && isIt(each));
    return { nodes: of('Node'), pods: of('Pod'), rollouts: [NAME, AI].map((name) => of('Rollout', isIn(name))[0]), programs: [...of('Deployment'), ...of('StatefulSet')], applications: of('Application', isIn('argocd')), gateways: of('Gateway', isIn(NAME)), routes: of('HTTPRoute', isIn(NAME)) };
  }

  const databaseStatus = () => aws('rds', 'describe-db-instances', '--db-instance-identifier', NAME).DBInstances?.[0]?.DBInstanceStatus;

  // Like verify-environment, and more: three ready nodes, two copies of the gateway and of the DNS server on different nodes, "load", and the
  // programs themselves.
  // The last one, because Argo CD could be on the lost node. Then its last words are still "Healthy".
  // closed: the name of a node that this script has closed for new pods. That alone is no problem.
  function problemsIn({ nodes, pods, rollouts, programs, applications, gateways, routes }, closed) {
    const ready = nodes.filter((node) => isReady(node) && (!node.spec.unschedulable || node.metadata.name === closed)).length;
    // Both on one node would be lost together. Without the DNS server, no program finds another one.
    const problemsOfCopies = (isIt, what) => {
      const copies = pods.filter((pod) => isIt(pod) && isReady(pod));
      const places = new Set(copies.map(({ spec }) => spec.nodeName)).size;
      return copies.length === 2 && places === 2 ? [] : [`${copies.length} copies of ${what} are ready, on ${places} nodes, not 2 on 2`];
    };
    const load = pods.filter((pod) => isLoad(pod) && isReady(pod)).length;
    const waiting = programs.filter((each) => each.spec.replicas !== 0 && !isRunning(each)).map(({ metadata }) => metadata.name);
    // Asked in every round, so that a healthy one takes no longer than the others: the last one must be ready in time.
    const status = databaseStatus();
    // If the good release of incident-ai was stopped, Argo Rollouts and Argo CD call it Degraded for the rest of the hour, although the old
    // version gets all requests. That disturbs nothing here. Its two ready copies still count.
    const { status: ai, metadata: { generation } = {} } = rollouts[1] ?? {};
    const isStopped = ai?.abort === true && ai.phase === 'Degraded' && Boolean(ai.stableRS) && ai.blueGreen?.activeSelector === ai.stableRS && ai.observedGeneration === String(generation);
    const problemsOf = (rollout, what) => {
      const { phase, abort, currentPodHash, stableRS, observedGeneration } = rollout?.status ?? {};
      if (what === AI && isStopped) return [];
      return phase === 'Healthy' && !abort && currentPodHash === stableRS && observedGeneration === String(rollout.metadata.generation) ? [] : [`${what} is ${plain(phase) || 'unknown'}`];
    };
    return [
      ...problemsOfApp({ applications, pods: pods.filter((each) => isApp(each) || isAi(each)), gateways, routes, without: isStopped ? [AI] : [] }),
      ...(nodes.length === NODES && ready === NODES ? [] : [`${ready} of ${nodes.length} nodes are ready, not ${NODES} of ${NODES}`]),
      ...problemsOfCopies(isGateway, 'the gateway'), ...problemsOfCopies(isDns, 'the DNS server coredns'),
      ...(load === 1 ? [] : ['the program "load" does not run']),
      ...problemsOf(rollouts[0], 'the app'), ...problemsOf(rollouts[1], AI),
      ...(waiting.length === 0 ? [] : [`not ready: ${waiting.join(', ')}`]),
      ...(status === 'available' ? [] : [`the database is ${plain(status) || 'unknown'}`]),
    ];
  }

  // "down" or the end of the hour. Nothing can get healthy again then, and nothing may be broken any more. Terraform removes the database and
  // the nodes at the same time, but something else goes before the nodes. So the database can be first.
  function isRemoved() {
    const isGone = (look, none) => { try { return /^deleting$/i.test(look()); } catch (error) { return error.code === none; } };
    return isGone(() => aws('eks', 'describe-nodegroup', '--cluster-name', NAME, '--nodegroup-name', NAME).nodegroup?.status, 'ResourceNotFoundException')
      || isGone(databaseStatus, 'DBInstanceNotFound');
  }
  const stopIfRemoved = () => { if (isRemoved()) throw final('the environment is being removed'); };

  const healthy = (limit) => until(limit, 'not everything is healthy', () => {
    try {
      const state = look(limit);
      const problems = problemsIn(state);
      if (problems.length === 0) return { done: true, state };
      stopIfRemoved();
      return { text: problems.join('; ') };
    } catch (error) {
      if (!error.isFinal) stopIfRemoved();
      throw error;
    }
  });

  // Everything is healthy, and has been for APART. since: when it became healthy, undefined if it was not yet.
  async function settled(since, end) {
    const last = Math.min(end, passed() + HEALTHY_AGAIN + APART);
    let from = since;
    for (;;) {
      deadline = Math.min(last, passed() + HEALTHY_AGAIN);
      const { state, isFirst } = await healthy(deadline);
      if (!isFirst) from = undefined; // something was not healthy again in between
      from ??= passed();
      const rest = from + APART - passed();
      if (rest <= 0) return state;
      if (passed() + rest > last) throw new Error('no time: everything must be healthy for 30 seconds before the next drill');
      await sleep(rest);
      stopIfRemoved();
    }
  }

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

  // The bad release is the last thing that the job "releases" does. So it is over when the version with the wrong setting exists, and nothing
  // uses the setting any more. After it, "blue-green" can start at any time, so the mark says when no release follows. That job may be red:
  // the drills only test notes-api. But its wrong model must be gone, because taking it back would be one more release.
  function checkReleases(limit) {
    const { items: all } = JSON.parse(ask(limit, ['get', 'replicasets.apps,rollouts.argoproj.io,applications.argoproj.io', '--all-namespaces', '--output', 'json']));
    // changed: the values of the application that only a release sets.
    const lookAt = (app, setting, wrong, changed) => {
      const isWrong = (each) => each.spec.template.spec.containers[0].env?.some(({ name, value }) => name === setting && value === wrong);
      const values = all.find(({ kind, metadata }) => kind === 'Application' && metadata.name === app)?.spec.source.helm?.valuesObject;
      const of = (kind) => all.filter((each) => each.kind === kind && isIn(app)(each));
      return {
        isBack: values && !changed.some((key) => values[key] !== undefined) && of('Rollout').length > 0 && !of('Rollout').some(isWrong),
        wasBad: of('ReplicaSet').some(isWrong),
      };
    };
    const app = lookAt(NAME, 'PGOPTIONS', WRONG, ['version', 'release', 'databaseOptions']);
    if (!app.isBack || !app.wasBad) {
      throw new Error('"up" is not finished with its releases. Wait until its job "releases" is over. If its good release was red, there was no bad one, and the drills cannot run in this environment');
    }
    if (!ask(limit, ['get', 'configmap', OVER, '--namespace', NAME, '--ignore-not-found', '--output', 'name']).trim()) {
      throw new Error('"up" is not finished: its job "blue-green" still runs or can still start, or it was stopped before its end');
    }
    if (!lookAt(AI, 'AI_MODEL', WRONG_MODEL, ['model']).isBack) throw new Error('"up" is not finished: incident-ai still has the wrong model');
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

  // Returns what to add to the reason, if the node stays closed. Add it after the reason was cut. A node that is gone needs nothing. It has its
  // own time, because it often follows something that has used up all of it.
  function reopen(node) {
    deadline = passed() + LAST;
    try {
      ask(Infinity, ['uncordon', node]);
      return '';
    } catch (error) {
      return /not ?found/i.test(error.message) ? '' : '. One node is still closed for new pods';
    }
  }

  const drills = [{
    name: 'copy', title: 'A copy of the app is killed', real: 'app_crashed',
    prepare({ pods }, limit) {
      const [pod] = pods.filter((each) => isApp(each) && isReady(each)).sort((one, other) => (one.metadata.name < other.metadata.name ? -1 : 1));
      const old = containerOf(pod, NAME);
      const [, container] = /^containerd:\/\/([\da-f]{64})$/.exec(old?.containerID ?? '') ?? [];
      if (!container) throw new Error('Kubernetes does not say which container the copy is');
      ask(limit, ['delete', 'pod', KILLER, '--namespace', KILLER_PLACE, '--ignore-not-found', '--grace-period=0', '--force']);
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
          const killer = state.pods.find(({ metadata }) => metadata.name === KILLER && metadata.namespace === KILLER_PLACE);
          if (killer?.status.phase === 'Failed') throw final('nothing was killed: the program that should do it has failed');
          return undefined;
        },
        clean: () => ask(Infinity, ['delete', 'pod', KILLER, '--namespace', KILLER_PLACE, '--ignore-not-found', '--grace-period=0', '--force']),
      };
    },
  }, {
    name: 'database', title: 'The database restarts', real: 'database_down',
    async prepare({ pods }, limit) {
      const copies = pods.filter((each) => isApp(each) && isReady(each));
      const [pod] = copies;
      const before = await until(limit, 'asking the database when it started', () => { const { started: time, problem } = inApp(limit, pod, ASK_DATABASE); return { done: time, time, text: problem }; });
      const title = `Stored before ${runId}`; // nothing in the app says that somebody breaks things on purpose
      const { written } = await until(limit, 'writing an incident', () => { const { status, problem, ...answer } = inApp(limit, pod, ASK_GATEWAY, 'POST', `${GATEWAY}/incidents`, title); return { done: status === 201 && Number.isInteger(answer.id), written: { ...answer, title }, text: problem ?? `the answer was ${status}` }; });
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
          // Only the app knows whether the incident is there. Everything else is asked again.
          const { found } = await until(end, 'reading the incident', () => {
            const { status, problem, error, ...incident } = inApp(end, pod, ASK_GATEWAY, 'GET', `${GATEWAY}/incidents/${written.id}`);
            const isGone = !problem && status === 404 && error === 'not_found';
            const isRead = !problem && status === 200 && incident.id === written.id && typeof incident.title === 'string';
            return { done: isGone || isRead, found: isRead ? incident : undefined, text: problem ?? `the answer was ${status}${[200, 404].includes(status) ? ', but not one of the app' : ''}` };
          });
          if (!found) return 'the incident from before the drill is gone';
          return isDeepStrictEqual(found, written) ? undefined : 'the incident from before the drill is different now';
        },
        good: 'No copy of the app restarted, and the incident from before the drill is still there, unchanged.',
      };
    },
  }, {
    name: 'node', title: 'A node is ended', real: 'node_lost',
    async prepare(first, limit) {
      let state = first;
      let node = chooseNode(state);
      if (!node) throw new Error('no node holds exactly one copy of the gateway and one of the app, so losing one would show something else');
      const isMoved = !node.isFree;
      if (isMoved) {
        // Nobody else would measure. The mark on the node disappears together with it.
        const old = node;
        try {
          ask(limit, ['cordon', old.name]);
          ask(limit, ['delete', 'pod', state.pods.find((pod) => isLoad(pod)).metadata.name, '--namespace', NAME, '--wait=false']);
          // Meanwhile something else can have broken. Then this node could have the last good copy.
          ({ state } = await until(limit, 'moving "load" to another node', () => {
            const found = look(limit);
            const problems = problemsIn(found, old.name);
            if (problems.length > 0) return { text: problems.join('; ') };
            const [pod] = found.pods.filter(isLoad);
            return { done: pod.spec.nodeName !== old.name && readLoad(limit, pod).length >= 2, state: found, text: 'it does not send there yet' };
          }));
          node = chooseNode(state);
          if (node?.uid !== old.uid || !node.isFree) throw new Error('the pods have changed their places meanwhile');
        } catch (error) {
          throw Object.assign(error, { more: reopen(old.name) });
        }
      }
      const undo = () => (isMoved ? reopen(node.name) : '');
      let seen; // what AWS says about the machine
      const instance = () => aws('ec2', 'describe-instances', '--instance-ids', node.machine).Reservations?.flatMap(({ Instances }) => Instances)[0];
      try {
        const problem = problemOfMachine(instance(), node.machine, vpc);
        if (problem) throw new Error(`the machine of the node was not ended: ${problem}`);
      } catch (error) {
        throw Object.assign(error, { more: undo() });
      }
      const hasDns = state.pods.some((pod) => isDns(pod) && pod.spec.nodeName === node.name);
      const also = [...new Set(state.pods.filter(({ metadata, spec }) => spec.nodeName === node.name && !['kube-system', NAME, 'envoy-gateway-system'].includes(metadata.namespace)).map(({ metadata }) => metadata.namespace))].sort();
      return {
        state,
        what: `One of the three machines was ended in AWS, without an orderly shutdown. It held a copy of the gateway${hasDns ? ', a copy of the DNS server coredns' : ''} and a copy of the app${also.length > 0 ? `, and programs of ${also.join(', ')}` : ''}.${isMoved ? ' Before that, "load" was moved to another node.' : ''}`,
        // Without the last option, the machine would first end its programs in good order for up to 2 and a half minutes. That is no loss.
        cause: () => aws('ec2', 'terminate-instances', '--instance-ids', node.machine, '--skip-os-shutdown'),
        undo,
        happened() {
          seen = instance()?.State?.Name ?? 'unknown';
          return ['shutting-down', 'terminated'].includes(seen) ? 'AWS says that this machine is ended' : undefined;
        },
        // For almost a minute, Kubernetes still calls the lost node ready. Before the proof, only a sign that it is ending is a problem.
        problems({ nodes }, isProven) {
          const same = nodes.find(({ metadata }) => metadata.uid === node.uid);
          if (isProven) return same ? ['the lost node is still in the cluster'] : [];
          const isMarked = same?.spec.taints?.some(({ key }) => key !== 'node.kubernetes.io/unschedulable');
          return [...(seen === 'running' ? [] : [`AWS says that the machine is ${seen}`]), ...(isMarked ? ['Kubernetes has marked the node'] : [])];
        },
        closed: isMoved ? node.name : undefined,
        good: 'AWS replaced the node.',
      };
    },
  }];

  // From the line of "load" just before the failure until everything was healthy again, at the time "over", and LATE after that. The line was
  // written at most one step before the script asked for it. Its own time cannot be used: that is another clock.
  async function count(drill, load, base, over, limit) {
    const needed = over + LATE - (base.asked - STEP);
    let steps = [];
    for (;;) {
      try { steps = stepsOf(readLoad(limit, load), base.at); } catch { /* asked again */ }
      if (measure(steps, needed).missing === 0 || passed() + EVERY >= limit) break;
      await sleep(EVERY);
    }
    // What came later does not belong to the drill.
    drill.steps = steps.filter(({ at }) => at < needed);
    Object.assign(drill, measure(drill.steps, needed));
  }

  async function perform(drill, first, end) {
    const { prepare: toPrepare, repair: toWait } = PARTS[drill.name];
    let prepared;
    let load;
    let base;
    let problems = [];
    let state = ''; // the last one, in words
    let last = first;
    drill.outcome = 'broken off';
    try {
      const ready = Math.min(end, passed() + toPrepare);
      deadline = ready;
      prepared = await drill.prepare(first, ready);
      load = (prepared.state ?? first).pods.find((pod) => isLoad(pod) && isReady(pod));
      base = await until(Math.max(ready, passed() + EVERY), 'nobody measures: the program "load" shows no numbers', () => {
        const asked = passed();
        const line = readLoad(Infinity, load).at(-1);
        return { done: line, at: line?.at, asked, answered: passed(), text: 'its log is empty' };
      });
      if (passed() + toWait + SETTLE > end) throw new Error('no time: preparing it took too long');
    } catch (error) {
      const more = error.more ?? prepared?.undo?.() ?? '';
      deadline = passed() + LAST;
      drill.reason = `nothing was broken. ${plain(isRemoved() ? 'the environment is being removed' : error.message, 600)}${more}`;
      return;
    }
    drill.what = prepared.what;
    drill.at = now();
    const from = passed();
    drill.startedAt = from;
    // The same moment by the clock of the cluster, which incident-ai and Prometheus use too. The line of "load" is at least as old as the answer that
    // brought it, so this is never later than the failure. It is earlier by at most one step of "load" and the time of that question.
    drill.began = base.at + from - base.answered;
    log(`${drill.title}: now.`);
    let reason;
    const limit = from + toWait;
    deadline = limit;
    try {
      try {
        await prepared.cause(limit);
      } catch (error) {
        if (isRefused(error)) {
          drill.outcome = 'refused';
          throw final(`it was refused, so nothing was broken: ${plain(error.message)}`);
        }
        // Red in any case. But what was perhaps broken must be measured, and must recover.
        drill.doubt = plain(error.message);
      }
      const round = rounds();
      let at;
      let silent;
      let isDenied = false; // the last answer about the failure was "not yet", and nobody was silent for long since then
      let quietSince; // only after an unclear answer: since when every round had answers, and none showed a problem or the failure
      let isQuiet = false; // for a whole minute
      for (;;) {
        round.begin();
        try {
          const found = look(limit);
          const read = problemsIn(found, prepared.closed);
          [last, problems, at] = [found, read, passed()];
          drill.proof ??= prepared.happened(found);
          problems = [...read, ...(prepared.problems?.(found, Boolean(drill.proof)) ?? [])];
          isDenied = !drill.proof;
          silent = undefined;
          if (drill.proof && problems.length === 0) {
            drill.repair = passed() - from;
            break;
          }
          round.complete();
        } catch (error) {
          if (error.isFinal) throw error;
          silent = plain(error.message);
          // If the end of the time has cut off a round that took no longer than usual, that says nothing about the failure. Any other silence does:
          // it can have come after the last "not yet".
          if (passed() + 1 < limit || round.isLong()) isDenied = false;
        }
        stopIfRemoved();
        quietSince = drill.doubt && isDenied && silent === undefined && problems.length === 0 ? quietSince ?? at : undefined;
        isQuiet = quietSince !== undefined && at - quietSince >= DOUBT;
        if (isQuiet || !await round.pause(limit)) break;
      }
      state = told(problems.join('; '), at, silent) ?? '';
      if (drill.doubt) {
        drill.outcome = 'no clear answer';
        throw final(`${drill.proof ? 'there was no clear answer, but it happened' : 'there was no clear answer, so nobody knows whether something was broken'}${isQuiet ? '. Everything stayed healthy for a minute, and nothing showed the failure' : ''}${drill.repair === undefined && state ? `. The last state: ${state}` : ''}. The answer was: ${drill.doubt}`);
      }
      if (!drill.proof) {
        drill.outcome = isDenied ? 'never happened' : 'not proven';
        throw final(`${isDenied ? 'the failure never happened' : 'nobody knows whether the failure happened'}, so this proves nothing${state ? `. The last state: ${state}` : ''}`);
      }
    } catch (error) {
      reason = plain(error.message, 600);
    }
    const over = passed();
    drill.waited = over - from;
    drill.copy = last.pods.find((pod) => isApp(pod) && isReady(pod))?.metadata.name;
    deadline = over + COUNT;
    try { prepared.clean?.(); } catch { /* it ends by itself after 30 seconds */ }
    const more = drill.proof ? '' : prepared.undo?.() ?? '';
    deadline = over + COUNT; // undo() has set its own
    await count(drill, load, base, over, over + COUNT);
    const firstFailed = drill.steps.find(({ failed }) => failed > 0);
    if (firstFailed) drill.firstFailed = base.at + firstFailed.at;
    if (reason) {
      drill.reason = reason + more;
      return;
    }
    const { failing, repair } = LIMITS[drill.name];
    const reasons = [
      ...(drill.missing > 0 ? [`${drill.missing} steps of ${STEP / 1000} seconds have no numbers from the program "load"`] : []),
      ...(drill.failing > failing || drill.atLeast > failing ? [`requests failed for ${drill.missing > 0 ? 'at least ' : ''}${Math.round((drill.failing ?? drill.atLeast) / 1000)} seconds, allowed are ${failing / 1000}`] : []),
      ...(drill.repair === undefined ? [`not everything was healthy again after ${shown(toWait)}: ${state}`]
        : drill.repair > (repair ?? Infinity) ? [`the repair took ${Math.round(drill.repair / 1000)} seconds, allowed are ${repair / 1000}`] : []),
    ];
    if (drill.repair !== undefined) {
      deadline = passed() + LAST;
      try {
        const problem = await prepared.after?.(last, deadline);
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

  // The time that the drills in "rest" could still need after this one. One that certainly has no time any more needs none.
  function reserveFor({ repair }, rest, end) {
    let fast = passed();
    let needed = 0;
    for (const { name } of rest) {
      if (fast + NEEDS[name] <= end) needed += (needed === 0 && repair === undefined ? APART : 0) + BETWEEN + NEEDS[name];
      fast += FASTEST;
    }
    return needed;
  }

  // Only after a failure that really happened. The drills that can still run come first.
  function record(drill, rest, end) {
    if (!drill.proof || drill.reason.includes('is being removed')) return;
    const limit = end - reserveFor(drill, drill.doubt ? [] : rest, end);
    deadline = limit;
    explain(drill, drill.copy, limit);
    const { problems, suggested } = drill.incident;
    log(`${drill.title}, its incident: ${problems.length === 0 ? `the suggested cause was right: ${suggested}` : problems.join('. ')}.`);
  }

  // What the AI has done so far. on: which Prometheus says it. A new one, after the loss of its node, does not know what was before.
  function readUsage(pods) {
    const on = pods.find((pod) => isIn('prometheus')(pod) && labelOf(pod, 'app.kubernetes.io/name') === 'prometheus')?.metadata.uid;
    return { on, ...usageOf(readNumbers(ask(passed() + FRESH / 2, ['get', '--raw', `${PROMETHEUS}${encodeURIComponent(QUERY)}`]))) };
  }

  // What came between the two. undefined: at least one of them is missing, or nobody can compare them.
  function usageBetween(from, to) {
    const isKnown = from?.on !== undefined && from.on === to?.on;
    const grown = (group) => Object.fromEntries(Object.entries(to?.[group] ?? {}).map(([key, value]) => [key, isKnown && value >= from[group][key] ? value - from[group][key] : undefined]));
    return { calls: grown('calls'), tokens: grown('tokens') };
  }

  async function run() {
    const results = drills.map((each) => ({ ...each, limits: LIMITS[each.name], outcome: 'not run', isRight: false, steps: [] }));
    const problems = [];
    let notes = [];
    let isMarked = false;
    let isThere = false;
    let usage; // before the first drill
    let used = usageBetween();
    const say = (error) => problems.push(plain(error.message, 800));
    deadline = UNTIL.first;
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
      try { usage = readUsage(state.pods); } catch { /* the report says that it is missing */ }
      for (const [index, drill] of results.entries()) {
        const before = results[index - 1];
        try {
          deadline = Math.min(end, passed() + HEALTHY_AGAIN);
          stopIfRemoved();
          if (before && (!before.proof || before.doubt)) throw new Error('the failure before it was refused, is not proven or had no clear answer, or nothing was broken');
          if (before) state = await settled(before.repair === undefined ? undefined : before.startedAt + before.repair, end);
          if (passed() + NEEDS[drill.name] > end) throw new Error(`no time: it needs up to ${shown(NEEDS[drill.name])}, and the last ${RESERVED / MINUTE} minutes of the hour belong to the removal`);
        } catch (error) {
          for (const each of results.slice(index)) each.reason = plain(error.message, 600);
          break;
        }
        await perform(drill, state, end);
        log(`${drill.title}: ${drill.outcome}. ${plain(drill.reason, 900)}`);
        record(drill, results.slice(index + 1), end);
      }
      const asked = Math.max(...results.map(({ incident }) => incident?.askedAt ?? 0));
      if (asked > 0 && asked + FRESH + FRESH / 2 <= end) {
        await sleep(Math.max(0, asked + FRESH - passed()));
        deadline = end;
        try { used = usageBetween(usage, readUsage(look(passed() + FRESH / 2).pods)); } catch { /* missing */ }
      }
    } catch (error) {
      say(error);
      for (const each of results) each.reason ??= 'nothing was broken, because the run stopped before';
    }
    if (problems.length === 0) for (const { title, outcome, isRight, reason, incident } of results) {
      if (!isRight) problems.push(`${title}: ${outcome}. ${plain(reason, 800)}`);
      for (const problem of incident?.problems ?? []) problems.push(`${title}, its incident: ${problem}`);
    }
    deadline = passed() + LONGEST_QUESTION;
    if (isMarked) {
      try {
        ask(deadline, ['delete', 'configmap', MARK, '--namespace', NAME, '--ignore-not-found']);
      } catch (error) {
        log(`The mark of this run is still in the cluster, so no other run can start: ${plain(error.message)}`);
      }
    }
    try {
      write(drillReport({ drills: results, problems, notes, used, took: passed() }));
    } catch (error) {
      say(new Error(`no report: ${error.message}`));
    }
    if (problems.length === 0) return;
    const text = problems.join('. ');
    if (!isThere || text.includes('is being removed')) throw new Error(text);
    throw new Error(`${text}. ${isRemoved() ? 'The environment is being removed' : 'The environment stays until its hour is over. To end it sooner, run down'}`);
  }

  return { run, longest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A question that hangs must not use up the time of the removal.
  let drills;
  const aws = createAws((command, args, options) => spawnSync(command, args, { ...options, timeout: Math.floor(drills.longest()) }));
  const kubectl = createKubectl(aws);
  try {
    drills = createDrills({
      aws, kubectl, run: `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`, write: publish,
    });
    await drills.run();
    console.log('DRILLS PASSED');
  } catch (error) {
    console.log(`::error::${plain(error.message, 3000)}`);
    process.exitCode = 1;
  } finally {
    kubectl.close();
  }
}
