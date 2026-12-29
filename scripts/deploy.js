// Installs everything in cluster/ in the new cluster, and tests notes-api and incident-ai through the gateway. Only the workflows run it:
// node scripts/deploy.js deploy|check
// It never removes anything: if it fails, the environment stays until its hour is over, so that a human can look at it.
// Trying again means "down" and then "up": GitHub cannot repeat one job while "wait" still runs, and after it "remove" has removed everything.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { read } from './check-charts.js';
import { imageOf, render } from './charts.js';
import { createAws } from './check-foundation.js';
import { namesToHide } from './environment.js';
import { checkImages, readBefore, readIncidentAi, readVersion } from './version.js';

const MINUTE = 60_000;
const NAME = 'notes-api'; // of the cluster, the database, the registry and the application
const AI = 'incident-ai'; // the service beside it: its registry, namespace and application
// When each part must be over, counted from the start of this script. GitHub stops the job after 20 minutes.
// The end, if every part uses all its time: app 15:00, gateway 0:45, tunnel and test 1:00, closing the tunnel 0:30, diagnosis 0:45. Together 18:00.
export const UNTIL = {
  argo: 6 * MINUTE, tools: 11 * MINUTE, app: 15 * MINUTE, gateway: 15 * MINUTE + 45_000, test: 16 * MINUTE + 45_000, diagnosis: 18 * MINUTE,
};
const LONGEST_COMMAND = 90_000;
const TOKEN_AGE = 10 * MINUTE; // AWS accepts it for 14 minutes
const LIMIT = 300; // requests of one client in 60 seconds: RATE_LIMIT_MAX in cluster/notes-api/templates/app.yaml
const PORT = 18080;
const APPLICATIONS = ['external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus', NAME, AI];
const PLACES = ['argocd', 'external-secrets', 'envoy-gateway-system', 'argo-rollouts', 'prometheus', NAME, AI];

// GitHub hides a private value only where it appears as a whole. So it must go before a text is cut. Kubernetes cuts long messages
// too, so a beginning of the account number at the very end goes as well. Dots can follow it. That only works at the end: clean every message
// before other text follows it. The name of the human is only known in verify-environment. The job "deploy" does not get it, so there
// it would stay.
function hide(text, env) {
  const account = env.AWS_ACCOUNT_ID ?? '';
  let hidden = text;
  for (const value of [account, ...namesToHide(env.TF_VAR_reader_arn)].filter(Boolean)) hidden = hidden.replaceAll(value, '***');
  for (let length = account.length - 1; length >= 4; length -= 1) {
    const [, before] = new RegExp(`^([^]*)${account.slice(0, length)}\\W*$`).exec(hidden) ?? [];
    if (before !== undefined) return `${before}***`;
  }
  return hidden;
}

// Addresses: names in AWS, also if somebody has cut them after the region, names of nodes, and IPv6 and IPv4. A time such as 12:10:05 is none.
const ADDRESSES = [
  // The registry. What follows it stays: it says which image is meant.
  /(?<![\w.*/:@-])[\w.*/:@-]+\.dkr\.ecr\.[a-z\d-]+\.amazonaws\.com(?=\/)/g,
  /(?<![\w.*/:@-])[\w.*/:@-]+\.(?:amazonaws\.com|[a-z]{2}-[a-z]+-\d\b)[\w.:/@-]*/g,
  /\bip(?:-\d{1,3}){4}[\w.-]*/g,
  /(?<![\w:])(?:[\da-f]{1,4}:){7}[\da-f]{1,4}(?!\w|:\w)/gi,
  /(?<![\w:])(?=[\d:]*[\da-f])(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})?::(?:(?:[\da-f]{1,4}:){0,6}(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{1,4}))?(?!\w|:\w)/gi,
  /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)(?::\d+)?/g,
];
const withoutAddresses = (text) => ADDRESSES.reduce((rest, each) => rest.replace(each, (found) => (/:$/.test(found) && !/::$/.test(found) ? '(an address):' : '(an address)')), text);

// Whoever has a signed link to AWS can use it until it ends, for example the link to a layer of an image. So everything after the ? goes.
// If the beginning of the link is missing, the names of its parameters show what it was, and the whole word goes. The first word of a text
// can also begin in the middle of a name or of a value. Only a value without any name before it and without an & after it looks like any other word.
const SIGNED = ['algorithm', 'credential', 'date', 'expires', 'security-token', 'signedheaders', 'signature'].map((name) => `x-amz-${name}`);
function withoutSignedLinks(text) {
  let isFirst = true;
  return text.replace(/[^\s"'<>`]+/g, (word) => {
    const mayMissBeginning = isFirst;
    isFirst &&= !/\w/.test(word);
    const end = /[\\:,.)\]]{0,3}$/.exec(word)[0]; // belongs to the sentence
    const host = word.search(/amazonaws\.com|[a-z]{2}-[a-z]+-\d\b/i);
    const question = host < 0 ? -1 : word.slice(host).search(/\?|%3f|x-amz-/i);
    const kept = question < 0 ? word : word.slice(0, host + question) + end;
    if (/x-amz-/i.test(kept)) return `(an address)${end}`;
    if (!mayMissBeginning) return kept;
    const [, name] = /^[^\w-]*([a-z-]+)(?:=|%3d)/i.exec(kept) ?? [];
    const isRest = /&|%26|\\u0026/i.test(kept) || (name && SIGNED.some((each) => each.endsWith(name.toLowerCase())));
    return isRest ? `(an address)${end}` : kept;
  });
}

// One line for the public log. Messages come from the cluster: a line in them must not become a command for GitHub, and
// an address of a database could have a password in it. Everything private goes before the text is cut.
export function safe(text, length = 400, env = process.env) {
  return withoutAddresses(withoutSignedLinks(hide(String(text ?? ''), env)).replace(/\b(\w+:\/\/)[^\s/@]*@/g, '$1***@')).replace(/[\p{Cc}\s]+/gu, ' ').replaceAll('::', ': :').replaceAll('##[', '## [').trim().slice(0, length);
}

// kubectl first repeats the same problem several times, and says it for people at the end.
const lastLine = (text) => safe((text ?? '').trim().split('\n').at(-1));

// Runs kubectl in the image that .github/tools/Dockerfile pins. The key for the cluster is in a file that only this user can read,
// never in a command line, and is renewed before it ends.
export function createKubectl(aws, { run = spawnSync, start = spawn, clock = () => performance.now() } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'platform-gitops-kube-'));
  let cluster;
  let signedIn = -Infinity;
  const signIn = () => {
    if (clock() - signedIn < TOKEN_AGE) return;
    cluster ??= aws('eks', 'describe-cluster', '--name', NAME).cluster;
    const { status: { token } = {} } = aws('eks', 'get-token', '--cluster-name', NAME);
    if (!token || !cluster?.endpoint || !cluster.certificateAuthority?.data) throw new Error('could not check: AWS gave no access to the cluster');
    // JSON is also YAML.
    writeFileSync(join(folder, 'config'), JSON.stringify({
      apiVersion: 'v1', kind: 'Config', 'current-context': NAME,
      contexts: [{ name: NAME, context: { cluster: NAME, user: NAME } }],
      clusters: [{ name: NAME, cluster: { server: cluster.endpoint, 'certificate-authority-data': cluster.certificateAuthority.data } }],
      users: [{ name: NAME, user: { token } }],
    }), { mode: 0o600 });
    signedIn = clock();
  };
  const command = (args) => [
    'run', '--rm', '--init', '--interactive', '--network', 'host', '--read-only', '--tmpfs', '/tmp', '-e', 'HOME=/tmp',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
    '--mount', `type=bind,src=${folder},dst=/kube,readonly`, imageOf('kubectl'), '--kubeconfig', '/kube/config', ...args,
  ];
  const kubectl = (args, { input, timeout = LONGEST_COMMAND } = {}) => {
    signIn();
    const { status, stdout, stderr, error } = run('docker', command(['--request-timeout=30s', ...args]), {
      encoding: 'utf8', input, timeout: Math.max(1, Math.floor(timeout)), maxBuffer: 2 ** 28,
    });
    if (error || status !== 0) throw new Error(`could not check: kubectl ${args[0]}: ${lastLine(error?.message ?? stderr)}`);
    return stdout;
  };
  // Leads from this machine to the gateway. Nothing in the cluster can be reached from the internet.
  // problem: why it has ended, or undefined while it runs. close: comes back only when nothing of it runs any more.
  let tunnels = 0;
  kubectl.tunnel = () => {
    signIn();
    tunnels += 1;
    const name = `notes-api-tunnel-${process.pid}-${tunnels}`;
    const [first, ...others] = command(['port-forward', '--address', '127.0.0.1', '--namespace', 'envoy-gateway-system', 'service/gateway', `${PORT}:80`]);
    const child = start('docker', [first, '--name', name, ...others], { stdio: ['ignore', 'ignore', 'pipe'] });
    let ended;
    let complaint = '';
    child.stderr.on('data', (part) => { complaint = lastLine(String(part)) || complaint; });
    const end = new Promise((resolve) => {
      const finish = (reason) => { ended ??= reason; resolve(); };
      child.on('error', (error) => finish(safe(error.message))).on('close', (code) => finish(`it ended with code ${code}`));
    });
    return {
      complaint: () => complaint,
      problem: () => ended,
      async close() {
        if (ended === undefined) child.kill('SIGKILL');
        await end;
        // Always: the container can live on when the command that started it has ended. It would keep the port.
        run('docker', ['rm', '--force', name], { stdio: 'ignore', timeout: 30_000 });
      },
    };
  };
  kubectl.close = () => rmSync(folder, { recursive: true, force: true });
  return kubectl;
}

// One request to the gateway. The path is sent exactly as it is here: fetch would tidy it up first.
export function ask(method, path, { headers = {}, body, port = PORT, timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, method, path, agent: false, timeout, headers: { ...(body && { 'content-type': 'application/json' }), ...headers } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (part) => { text += part; }).on('error', reject)
        .on('end', () => resolve({ status: answer.statusCode, headers: answer.headers, text }));
    });
    outgoing.on('timeout', () => outgoing.destroy(new Error(`no answer in ${timeout / 1000} seconds`))).on('error', reject).end(body);
  });
}

// Right after the start, Kubernetes can refuse a tunnel although the gateway is ready. So another one is opened until the limit,
// and never two at once. Returns one that has let a request through.
async function openTunnel({ kubectl, send, sleep, clock, limit: last }) {
  const limit = Math.min(clock() + 2 * MINUTE, last);
  for (;;) {
    let reason;
    let tunnel;
    try {
      tunnel = kubectl.tunnel();
      const enough = Math.min(clock() + 15_000, limit);
      do {
        await sleep(1000);
        if (tunnel.problem() !== undefined) break;
        // "/" never reaches the app, so it does not count for the limit.
        const answer = await send('GET', '/').catch((error) => error);
        if (answer.status) return tunnel;
        reason = safe(answer.message);
      } while (clock() < enough);
      reason = [tunnel.problem() ?? reason, tunnel.complaint()].filter(Boolean).join('. ');
    } catch (error) {
      reason = safe(error.message);
    }
    await tunnel?.close();
    if (clock() + 5000 >= limit) throw new Error(`no tunnel to the gateway: ${reason}`);
    await sleep(5000);
  }
}

// Opens a tunnel, runs use(send), and always closes the tunnel. limit: when use must be over. Closing can take half a minute more.
// what: the name of use, if it takes too long. timer: waits beside use, while sleep waits between two tries.
export async function throughTunnel({ kubectl, send, sleep, clock, limit, what, timer = pause }, use) {
  const tunnel = await openTunnel({ kubectl, send, sleep, clock, limit });
  try {
    const abort = new AbortController();
    try {
      await Promise.race([
        use(send),
        timer(Math.max(1, limit - clock()), undefined, { signal: abort.signal, ref: false }).then(() => { throw new Error(`${what} took too long`); }),
      ]);
    } finally {
      abort.abort();
    }
  } finally {
    await tunnel.close();
  }
}

// What a client sees. The tunnel makes all requests come from one address, so together they are one client.
// limit: how many requests it may make in 60 seconds. Without a setting, the app allows 10.
export async function testGateway(send, { limit = 10, sleep = pause, now = () => performance.now() } = {}) {
  const expect = (condition, problem) => { if (!condition) throw new Error(`the test through the gateway failed: ${problem}`); };
  const shown = ({ status, text }) => `${status} ${safe(text, 100)}`;
  const incident = { title: 'Test by the job deploy', severity: 'low' };
  const post = () => send('POST', '/incidents', { body: JSON.stringify(incident) });

  let started = now();
  let created = await post();
  if (created.status === 429) { // a run just before this one
    await sleep(Math.min(Number(created.headers['retry-after']) || 60, 60) * 1000 + 1000);
    started = now();
    created = await post();
  }
  expect(created.status === 201, `creating an incident gives ${shown(created)}, not 201`);
  const stored = JSON.parse(created.text);
  const path = `/incidents/${stored.id}`;
  const found = await send('GET', path);
  expect(found.status === 200 && isDeepStrictEqual(JSON.parse(found.text), { ...stored, ...incident, entries: [] }), `reading the incident gives ${shown(found)}, not what was created`);

  // Several at once if there are many, or they would take longer than the minute.
  let next = 3;
  await Promise.all(Array.from({ length: Math.ceil(limit / 30) }, async () => {
    while (next <= limit) {
      const number = next;
      next += 1;
      const answer = await send('GET', path);
      expect(answer.status === 200, `request ${number} of ${limit} gives ${shown(answer)}, not 200`);
    }
  }));
  const over = [
    ['one request too many', {}],
    ['a forged address', { 'x-forwarded-for': '203.0.113.7' }],
    ['two forged addresses', { 'x-forwarded-for': '198.51.100.9, 203.0.113.8' }],
  ];
  for (const [name, headers] of over) {
    const answer = await send('GET', '/incidents', { headers });
    expect(now() - started < 55_000, 'the requests took almost a minute, so the limit could not be tested');
    expect(answer.status === 429, `${name} gives ${shown(answer)}, not 429`);
  }

  // Envoy itself answers 404 with an empty body. The app always answers with text.
  for (const other of ['/metrics', '/ready', '/health', '/', '/notes', '/notes/1', '/incidentsx', '/summariesx', '/summaries/1', '/investigationsx', '/investigations/1']) {
    const answer = await send('GET', other);
    expect(answer.status === 404 && answer.text === '', `${other} gives ${shown(answer)}, not the 404 of the gateway`);
  }
  for (const rest of ['/../metrics', '/%2e%2e/metrics', '/..%2fmetrics', '\\..\\metrics', '/../ready', '/../health']) {
    const answer = await send('GET', `/incidents${rest}`);
    expect(answer.status >= 300 && answer.status < 500, `/incidents${rest} gives ${shown(answer)}, so it leads around the limits of the gateway`);
  }

  // incident-ai, and that it reaches notes-api. This incident does not exist, so it does not ask the AI: the job "blue-green" does that.
  const none = await send('POST', '/summaries', { body: '{"incidentId":2147483647}' });
  expect(none.status === 404 && none.text === '{"error":"not_found"}', `the summary of an incident that does not exist gives ${shown(none)}, not the 404 of incident-ai`);
  // Only the way to it. A version that does not know this path yet gives the same answer.
  const other = await send('POST', '/investigations', { body: '{"incidentId":2147483647}' });
  expect(other.status === 404 && other.text === '{"error":"not_found"}', `the investigation of an incident that does not exist gives ${shown(other)}, not the 404 of incident-ai`);
}

// What Argo CD says about one application. done: green. broken: it has given up, so waiting makes no sense.
export function stateOf(application) {
  const { sync, health, operationState: operation, conditions = [] } = application?.status ?? {};
  const done = sync?.status === 'Synced' && health?.status === 'Healthy' && operation?.phase === 'Succeeded';
  return {
    done, broken: ['Failed', 'Error'].includes(operation?.phase),
    text: safe([
      `${sync?.status ?? 'unknown'}, ${health?.status ?? 'unknown'}, ${operation?.phase ?? 'not started'}`,
      ...(done ? [] : [operation?.message, health?.message, ...conditions.map(({ message }) => message)].map((message) => safe(message))),
    ].filter(Boolean).join('. ')),
  };
}

export function isRunning({ kind, metadata, spec, status = {} }) {
  if (kind === 'Job') return status.succeeded >= 1;
  const { replicas = 1 } = spec;
  return status.observedGeneration >= metadata.generation && (status.updatedReplicas ?? 0) >= replicas && (status.readyReplicas ?? 0) >= replicas;
}

export const conditionOf = ({ status } = {}, type) => status?.conditions?.find((each) => each.type === type);

// What differs in every environment, for the charts.
export function readSettings(aws, account) {
  const [database] = aws('rds', 'describe-db-instances', '--db-instance-identifier', NAME).DBInstances ?? [];
  const databaseHost = database?.Endpoint?.Address;
  // The address of a secret ends in its name and 7 characters that AWS adds.
  const databaseSecret = /:secret:(rds!db-.+)-\w{6}$/.exec(database?.MasterUserSecret?.SecretArn)?.[1];
  if (!databaseHost || !databaseSecret) throw new Error('could not check: AWS does not say where the database or its password is');
  return { registry: `${account}.dkr.ecr.us-east-2.amazonaws.com/${NAME}`, databaseHost, databaseSecret };
}

// The registry of incident-ai is beside the one of notes-api.
export const aiRegistry = ({ registry }) => `${registry.slice(0, registry.lastIndexOf('/') + 1)}${AI}`;

// How many percent of the requests the new version gets. Not 0 means that a release runs.
// routes: of the namespace of notes-api, where that of incident-ai is too.
export const routeOf = (routes) => routes.find(({ metadata }) => metadata.name === NAME);
export const weightOf = (route) => route?.spec?.rules?.[0]?.backendRefs?.find(({ name }) => name === `${NAME}-canary`)?.weight;

const gatewayState = ([gateway]) => {
  const programmed = conditionOf(gateway, 'Programmed');
  return { done: programmed?.status === 'True', text: `the gateway is not ready. ${safe(programmed?.message)}`.trim() };
};

// What is not healthy, or [] if everything is. pods: the copies of the two services. verify-environment and the drills mean the same by it.
// without: applications that do not count. Only the drills use it, for incident-ai after a release that was stopped.
export function problemsOfApp({ applications, pods, gateways, routes, without = [] }) {
  const gateway = gatewayState(gateways);
  const weight = weightOf(routeOf(routes));
  const ready = (namespace) => pods.filter((pod) => pod.metadata.namespace === namespace && conditionOf(pod, 'Ready')?.status === 'True').length;
  return [
    ...APPLICATIONS.filter((name) => !without.includes(name)).map((name) => ({ name, ...stateOf(applications.find(({ metadata }) => metadata.name === name)) }))
      .filter(({ done }) => !done).map(({ name, text }) => `${name} is ${text}`),
    ...[NAME, AI].filter((name) => ready(name) < 2).map((name) => `${ready(name)} copies of ${name} are ready, not 2`),
    ...(gateway.done ? [] : [gateway.text]),
    ...(weight === 0 ? [] : [weight === undefined ? 'could not check: the route has no share for a new version' : `a release runs: the new version gets ${safe(weight)} percent of the requests`]),
  ];
}

export function createDeploy({
  account, aws, kubectl, renderChart = render, send = ask, test = (each) => testGateway(each, { limit: LIMIT }), version = readVersion, before = readBefore, incidentAi = readIncidentAi,
  sleep = pause, clock = () => performance.now(), log = console.log,
}) {
  const list = (timeout, kinds, ...more) => JSON.parse(kubectl(['get', kinds, '--output', 'json', ...more], { timeout })).items;

  // Asks until the answer is right. A question without an answer is asked again, but at the limit it is an error, never a pass.
  // look gets the time that it may use, so that a question that hangs does not use up the time of the next part.
  async function until(limit, what, look) {
    for (;;) {
      let state;
      try {
        state = look(Math.max(1000, Math.min(LONGEST_COMMAND, limit - clock())));
      } catch (error) {
        state = { text: safe(error.message) };
      }
      if (state.done) return;
      if (state.broken) throw new Error(`${what}: ${state.text}`);
      if (clock() + 10_000 >= limit) throw new Error(`${what} took too long: ${state.text}`);
      await sleep(10_000);
    }
  }

  // Can be repeated. Right after the cluster exists, it can refuse GitHub for some seconds.
  const apply = (limit, what, text) => until(limit, `installing ${what}`, (timeout) => {
    kubectl(['apply', '--server-side', '--force-conflicts', '--filename', '-'], { input: text, timeout });
    return { done: true };
  });

  const waitForApplications = (limit, names) => until(limit, names.join(' and '), (timeout) => {
    const found = list(timeout, 'applications.argoproj.io', '--namespace', 'argocd');
    const states = names.map((name) => ({ name, ...stateOf(found.find(({ metadata }) => metadata.name === name)) }));
    return {
      done: states.every(({ done }) => done), broken: states.some(({ broken }) => broken),
      text: states.filter(({ done }) => !done).map(({ name, text }) => `${name} is ${text}`).join('; '),
    };
  });

  const copiesOf = (timeout, name) => list(timeout, 'pods', '--namespace', name, '--selector', `app.kubernetes.io/name=${name}`);
  const listGateways = (timeout) => list(timeout, 'gateways.gateway.networking.k8s.io', '--namespace', NAME);

  // For the log, after a failure. Every part for itself, because a cluster with problems can refuse one of them.
  function diagnose() {
    const say = (title, look) => {
      if (clock() + 5000 >= UNTIL.diagnosis) return;
      const get = (...args) => kubectl(args, { timeout: Math.min(30_000, UNTIL.diagnosis - clock()) });
      try {
        const lines = look(get);
        log(`${title}:${lines.length > 0 ? '' : ' nothing'}`);
        for (const line of lines) log(`- ${safe(line)}`);
      } catch (error) {
        log(`${title}: ${safe(error.message)}`);
      }
    };
    const items = (get, ...args) => JSON.parse(get('get', ...args, '--output', 'json')).items;
    say('What Argo CD says', (get) => items(get, 'applications.argoproj.io', '--namespace', 'argocd').flatMap((application) => [
      `${application.metadata.name}: ${stateOf(application).text}`,
      ...(application.status?.operationState?.syncResult?.resources ?? []).filter(({ status, hookPhase }) => status === 'SyncFailed' || ['Failed', 'Error'].includes(hookPhase))
        .map(({ kind, name, message }) => `${application.metadata.name}: ${kind} ${name}: ${safe(message)}`),
      ...(application.status?.resources ?? []).filter(({ health }) => health && health.status !== 'Healthy')
        .map(({ kind, name, health }) => `${application.metadata.name}: ${kind} ${name} is ${health.status}: ${safe(health.message)}`),
    ]));
    say('Pods that are not ready', (get) => items(get, 'pods', '--all-namespaces')
      .filter(({ metadata, status }) => PLACES.includes(metadata.namespace) && status.phase !== 'Succeeded' && conditionOf({ status }, 'Ready')?.status !== 'True')
      .map(({ metadata, status }) => {
        const reasons = [...(status.initContainerStatuses ?? []), ...(status.containerStatuses ?? [])]
          .flatMap(({ name, state = {}, lastState = {} }) => [state.waiting, state.terminated, lastState.terminated].filter(Boolean)
            .map(({ reason, message, exitCode }) => `${name}: ${[safe(reason), safe(message), exitCode !== undefined && `code ${exitCode}`].filter(Boolean).join(' ')}`));
        return `${metadata.namespace} ${metadata.name} is ${status.phase}. ${[safe(conditionOf({ status }, 'PodScheduled')?.message), ...reasons].filter(Boolean).join('; ')}`;
      }));
    say('The last warnings', (get) => items(get, 'events', '--all-namespaces', '--field-selector', 'type=Warning')
      .map((event) => ({ ...event, time: event.series?.lastObservedTime ?? event.lastTimestamp ?? event.eventTime ?? '' }))
      .sort((one, other) => one.time.localeCompare(other.time)).slice(-15)
      .map(({ time, involvedObject: { namespace, kind, name }, reason, message }) => `${time} ${namespace} ${kind} ${name}: ${safe(reason)}: ${safe(message)}`));
    // Of the containers, only this log: notes-api never writes the address of its database into it.
    say('The migrations', (get) => get('logs', 'job/migrations', '--namespace', NAME, '--tail', '20').split('\n').filter(Boolean));
  }

  async function install() {
    // The jobs "releases" and "blue-green" come after this one, and need the newer versions. If an image is missing, a human must correct that first.
    const tag = before();
    const { before: aiTag } = checkImages(aws, { version, before, incidentAi });
    const settings = readSettings(aws, account);
    await apply(UNTIL.argo, 'the namespaces and the quotas', renderChart('base'));
    await apply(UNTIL.argo, 'Argo CD', renderChart('argo-cd'));
    await until(UNTIL.argo, 'Argo CD', (timeout) => {
      const waiting = list(timeout, 'deployments,statefulsets,jobs', '--namespace', 'argocd').filter((each) => !isRunning(each));
      return { done: waiting.length === 0, text: `${waiting.map(({ metadata }) => metadata.name).join(', ')} not ready` };
    });
    log('Argo CD runs.');

    // notes-api needs the kinds and the gateway class of the others, and incident-ai the gateway of notes-api. Both start with the version before,
    // which is not what git says.
    const objects = read(renderChart('applications', { ...settings, version: tag, release: 'first', 'incidentAi.version': aiTag, 'incidentAi.release': 'first' }));
    const isApp = (name) => ({ kind, metadata }) => kind === 'Application' && metadata.name === name;
    const isService = (each) => [NAME, AI].some((name) => isApp(name)(each));
    const asText = (some) => some.map((each) => JSON.stringify(each)).join('\n---\n');
    await apply(UNTIL.tools, 'the tools', asText(objects.filter((each) => !isService(each))));
    await waitForApplications(UNTIL.tools, APPLICATIONS.filter((name) => ![NAME, AI].includes(name)));
    log('External Secrets, Envoy Gateway, Argo Rollouts and Prometheus run.');

    await apply(UNTIL.app, NAME, asText(objects.filter(isApp(NAME))));
    await waitForApplications(UNTIL.app, APPLICATIONS.filter((name) => name !== AI));
    await apply(UNTIL.app, AI, asText(objects.filter(isApp(AI))));
    await waitForApplications(UNTIL.app, APPLICATIONS);
    // With a limit of their own: the applications can turn green at the last moment, and one refused question must not make this red.
    for (const [name, image, chosen] of [[NAME, settings.registry, tag], [AI, aiRegistry(settings), aiTag]]) {
      await until(UNTIL.gateway, 'the version', (timeout) => {
        const running = copiesOf(timeout, name).map(({ spec }) => spec.containers[0].image);
        const isOurs = running.includes(`${image}:${chosen}`);
        return { done: isOurs, broken: !isOurs, text: `another version runs, not ${chosen}: something else has changed it since this run started` };
      });
      log(`${name} runs, in the version ${chosen}.`);
    }
    await until(UNTIL.gateway, 'the gateway', (timeout) => gatewayState(listGateways(timeout)));

    await throughTunnel({ kubectl, send, sleep, clock, limit: UNTIL.test, what: 'the test through the gateway' }, test);
    log('The test through the gateway passed.');
  }

  async function deploy() {
    try {
      await install();
    } catch (error) {
      diagnose();
      throw new Error(`${safe(error.message, 2000)}. The environment stays until its hour is over. To end it sooner, run down`);
    }
  }

  // For verify-environment, with rights that only read.
  async function check() {
    await until(clock() + MINUTE, 'the app or the gateway is not ready, or deploy still runs. It', (timeout) => {
      const problems = problemsOfApp({
        applications: list(timeout, 'applications.argoproj.io', '--namespace', 'argocd'),
        pods: [NAME, AI].flatMap((name) => copiesOf(timeout, name)),
        gateways: listGateways(timeout), routes: list(timeout, 'httproutes.gateway.networking.k8s.io', '--namespace', NAME),
      });
      return { done: problems.length === 0, text: problems.join('; ') };
    });
    log('The app and the gateway are ready.');
  }

  return { deploy, check };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const aws = createAws();
  const kubectl = createKubectl(aws);
  const operations = createDeploy({ account: process.env.AWS_ACCOUNT_ID, aws, kubectl });
  const name = process.argv[2];
  try {
    if (!Object.hasOwn(operations, name)) throw new Error(`unknown operation: ${name}`);
    await operations[name]();
    console.log(`${name.toUpperCase()} PASSED`);
  } catch (error) {
    console.log(`::error::${safe(error.message, 2000)}`);
    process.exitCode = 1;
  } finally {
    kubectl.close();
  }
}
