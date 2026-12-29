// Releases notes-api twice in the new cluster, after scripts/deploy.js: once as chosen, and once with a wrong setting for the database.
// Green only if the first goes through, an incident can be recorded then, and the second is stopped because of its numbers. Only the workflow runs it:
// node scripts/releases.js
// It changes the application in Argo CD, in the running cluster, and never git.
import { appendFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { read } from './check-charts.js';
import { render } from './charts.js';
import { createAws } from './check-foundation.js';
import { ask as askGateway, createKubectl, readSettings, safe, stateOf, throughTunnel, weightOf } from './deploy.js';
import { readTime } from './environment.js';
import { between, INCIDENT_STEPS, isFailed, plain, report, showBeside, showLimit, sidesOf } from './report.js';
import { readBefore, readVersion } from './version.js';

const MINUTE = 60_000;
const NAME = 'notes-api';
// When each part must be over, counted from the start of this script. GitHub stops the job after 20 minutes, and up to 3 pass before it starts.
// Normally: good 6, bad 4, restore 1 and a half.
export const UNTIL = { good: 8 * MINUTE + 30_000, bad: 13 * MINUTE + 30_000, restore: 16 * MINUTE, end: 17 * MINUTE };
export const NEEDS = { good: 6 * MINUTE, incident: 10_000, bad: 4 * MINUTE }; // with less time left, a part does not start
// How long the check of the incident may take, and how much earlier than the latest start of the bad release it must be over: opening the tunnel
// can take about 11 seconds longer than its limit (a pause of 1 and a request of 10), and closing it 30.
export const INCIDENT = { longest: 2 * MINUTE, before: 45_000 };
const SKEW = 5 * MINUTE; // the clocks of the app and of this machine differ by less
export const RESERVED = 5 * MINUTE; // the end of the hour belongs to the removal
const EVERY = 10_000;
const SETTLE = 15_000; // Prometheus and the load program are up to 5 seconds late
const FAILED = 0.01; // the share of requests that may fail outside a bad version. A question to Prometheus allows 5 percent for a new one
const ENOUGH = 100; // fewer requests than that say nothing about the old version
// A place for the tables that does not exist. The app starts, and /ready says yes, but every request of a client fails.
export const WRONG = '-c search_path=does_not_exist';

const QUERY = 'sum by (pod, pod_template_hash, status) (http_requests_total) or sum by (pod, pod_template_hash, le) (http_request_duration_seconds_bucket)';
const PROMETHEUS = '/api/v1/namespaces/prometheus/services/http:prometheus:http/proxy/api/v1/query?query=';

// Adds up counters that start again at 0 when a program restarts, and that disappear together with a pod.
export function createCounter() {
  const last = new Map();
  const total = new Map();
  return (key, value) => {
    const before = last.get(key) ?? 0;
    last.set(key, value);
    total.set(key, (total.get(key) ?? 0) + (value >= before ? value - before : value));
    return total;
  };
}

// What Prometheus knows, for each version: how many answers of each status, and how many took at most how long.
export function createNumbers() {
  const add = createCounter();
  let total = new Map();
  return (text) => {
    const { status, data } = JSON.parse(text);
    if (status !== 'success' || !(data?.result?.length > 0)) throw new Error('Prometheus has no numbers');
    for (const { metric: { pod, pod_template_hash: hash, status: answer, le }, value: [, value] } of data.result) {
      if (!Number.isFinite(Number(value))) throw new Error('Prometheus has a number that is none');
      total = add(JSON.stringify([hash, answer === undefined ? 'buckets' : 'answers', answer ?? le, pod]), Number(value));
    }
    const result = {};
    for (const [key, value] of total) {
      const [hash, kind, name] = JSON.parse(key);
      const version = (result[hash] ??= { answers: {}, buckets: {} });
      version[kind][name] = (version[kind][name] ?? 0) + value;
    }
    return result;
  };
}

// Where a release is. old: the version that ran before it.
export function placeOf(rollout, old) {
  const { status = {}, metadata } = rollout;
  const { currentPodHash: hash, stableRS: stable, abort, phase, canary } = status;
  if (status.observedGeneration !== String(metadata.generation) || !hash || hash === old) return { place: 'waiting', weight: 0 };
  const weight = canary?.weights?.canary?.weight ?? 0;
  if (abort) return { place: weight === 0 && stable === old ? 'stopped' : 'running', weight, hash };
  if (stable === hash) return { place: phase === 'Healthy' ? 'through' : 'running', weight: 100, hash };
  return { place: 'running', weight, hash };
}

// An AnalysisRun, as the report needs it. A value that is no single number stays undefined.
export function readAnalysis({ spec, status = {} }, steps) {
  const atLeast = spec.args?.find(({ name }) => name === 'at-least')?.value;
  return {
    phase: status.phase, step: steps[atLeast],
    results: spec.metrics.map(({ name, successCondition }) => {
      const { phase, measurements, message } = status.metricResults?.find((each) => each.name === name) ?? {};
      const last = measurements?.at(-1);
      const [, value] = /^\[(-?[\d.]+(?:e[+-]?\d+)?)\]$/i.exec(last?.value ?? '') ?? [];
      const [, limit] = /[<>]= ([\d.]+)$/.exec(successCondition.replace('{{args.at-least}}', atLeast)) ?? [];
      return { name, phase, value: value === undefined ? undefined : Number(value), limit: limit === undefined ? undefined : Number(limit), message: last?.message ?? message };
    }),
  };
}

// Why a release was stopped. byNumbers: Prometheus gave clear answers about enough requests, and one of them was bad.
export function reasonOf(analyses, message) {
  const run = analyses.find(({ phase }) => phase !== 'Successful');
  if (!run) return { byNumbers: false, text: `it was not stopped by a question to Prometheus. Argo Rollouts says: ${plain(message) || 'nothing'}` };
  const at = run.step === undefined ? '' : ` after ${run.step} percent`;
  const requests = run.results.find(({ name }) => name === 'requests');
  if (requests?.phase === 'Failed' && requests.value !== undefined) return { byNumbers: false, text: `too few requests${at}: ${requests.value}, ${showLimit('requests', requests.limit)} are needed` };
  const silent = run.results.find(({ phase, value }) => !['Successful', 'Failed'].includes(phase) || value === undefined);
  if (silent) return { byNumbers: false, text: `Prometheus gave no usable answer${at} to the question "${silent.name}". ${plain(silent.message)}`.trim() };
  const bad = run.results.filter(({ phase }) => phase === 'Failed');
  if (bad.length === 0) return { byNumbers: false, text: `the questions to Prometheus ended${at} as ${plain(run.phase) || 'unknown'}` };
  const names = { errors: 'the share of errors', slowest: 'the time that 95 percent stay below' };
  return { byNumbers: true, text: `stopped${at}: ${bad.map(({ name, value, limit }) => `${names[name] ?? name} was ${showBeside(name, value, limit)}, allowed is ${showLimit(name, limit)}`).join(', and ')}` };
}

// How many requests failed, as the load program saw it. A bad version may fail, so its own errors, which Prometheus counted, do not count
// in a bad release. In a good one, everything counts. lost: how many of the failed ones no longer found a stored incident. Prometheus only sees a
// 404 there, no error, so these always count.
export function answersOf({ samples, isBad, hash }) {
  const known = (key) => { const list = samples.filter((sample) => sample[key]); return [list[0], list.at(-1)]; };
  const what = isBad ? 'outside the new version' : '';
  // From the first measurement to the last one. If one of these is missing, a failure could have been missed.
  const [first, last] = known('load');
  if (samples.length < 2 || first !== samples[0] || last !== samples.at(-1)) return { what, limit: FAILED };
  const grown = (isCounted) => Object.entries(last.load).filter(([status]) => isCounted(status)).reduce((all, [status, value]) => all + value - (first.load[status] ?? 0), 0);
  let total = grown(() => true);
  let failed = grown(isFailed);
  const lost = grown((status) => status === 'lost');
  if (isBad) {
    const fresh = between(samples[0], samples.at(-1), sidesOf({ hash }).fresh);
    if (!fresh) return { what, limit: FAILED };
    total -= fresh.requests;
    failed = lost + Math.max(0, failed - lost - fresh.errors);
  }
  return { what, total, failed, lost, share: total > 0 ? failed / total : undefined, limit: FAILED };
}

export const problemOfAnswers = ({ what, total, share }) => {
  if (total === undefined) return 'nobody knows how many requests failed, because the first or the last measurement is missing';
  if (total < ENOUGH) return `too few requests: the load program sent only ${total}${what ? ` ${what}` : ''}`;
  return share <= FAILED ? undefined : `too many requests failed${what ? ` ${what}` : ''}: ${showBeside('errors', share, FAILED)}, ${showLimit('errors', FAILED)} are allowed`;
};

// Records an incident like a team would, and compares every answer with what was sent. step(name, work) runs one step.
// No request is repeated: after an unclear answer to a POST, the app may have stored it all the same. A 429 is a wrong answer like any other,
// because it cannot come from us: these are 4 of 300 requests, and those of scripts/deploy.js are older than the 4 minutes of a good release.
async function recordIncident(send, now, step) {
  const [, creating, adding, resolving, reading] = INCIDENT_STEPS;
  const timeOf = (time) => new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');
  const show = (value) => safe(JSON.stringify(value) ?? 'missing', 200);
  const request = async (method, path, status, expected, body) => {
    let answer;
    try {
      answer = await send(method, path, body && { body: JSON.stringify(body) });
    } catch (error) {
      throw new Error(`no answer: ${safe(error.message)}`);
    }
    if (answer.status !== status) throw new Error(`the answer was ${[answer.status, safe(answer.text, 100)].filter(Boolean).join(' ')}, not ${status}`);
    let found;
    try { found = JSON.parse(answer.text); } catch { throw new Error(`the answer is no JSON: ${safe(answer.text, 100) || 'nothing'}`); }
    if (!(Number.isInteger(found?.id) && found.id > 0)) throw new Error(`the id is ${show(found?.id)}, not a number from 1`);
    for (const [key, value] of Object.entries(expected)) {
      if (!isDeepStrictEqual(found[key], value)) throw new Error(`${key} is ${show(found[key])}, not ${show(value)}`);
    }
    return found;
  };

  // The times lie in the past, so that the app never takes them for the future.
  const incident = { title: 'Test by the job releases', severity: 'low', startedAt: timeOf(now() - 2 * MINUTE) };
  const entry = { text: 'Written through the gateway', at: timeOf(now() - MINUTE) };
  let path;
  await step(creating, async () => {
    const { id } = await request('POST', '/incidents', 201, { ...incident, status: 'open', resolvedAt: null }, incident);
    path = `/incidents/${id}`;
    incident.id = id;
    return `number ${id}, "${incident.title}", severity ${incident.severity}, started at ${incident.startedAt}`;
  });
  await step(adding, async () => {
    entry.id = (await request('POST', `${path}/entries`, 201, entry, entry)).id;
    return `"${entry.text}", at ${entry.at}`;
  });
  await step(resolving, async () => {
    const { resolvedAt } = await request('POST', `${path}/resolve`, 200, { ...incident, status: 'resolved' });
    if (!(Math.abs(readTime(resolvedAt) - now()) <= SKEW)) throw new Error(`resolvedAt is ${show(resolvedAt)}, and the time is ${timeOf(now())}`);
    Object.assign(incident, { status: 'resolved', resolvedAt });
    return `at ${resolvedAt}`;
  });
  await step(reading, async () => {
    await request('GET', path, 200, { ...incident, entries: [entry] });
    return 'title, severity, status, times and entry are the same';
  });
}

export function createReleases({
  account, aws, kubectl, expiresAt, renderChart = render, version = readVersion, before = readBefore, write,
  send = askGateway, sleep = pause, timer = pause, clock = () => performance.now(), now = Date.now, log = console.log,
}) {
  const started = clock();
  const passed = () => clock() - started;
  const releases = [];
  let incident; // undefined: not checked
  let restored = 'unused';
  let isOut = false; // whether the change back has arrived in Argo CD
  let seen; // the Rollout, from the last question about it. undefined: no answer

  // Less than the limit, and never more than half a minute for one question.
  const ask = (limit, args, options) => kubectl(args, { ...options, timeout: Math.max(1000, Math.min(30_000, limit - passed())) });
  const get = (limit, ...args) => JSON.parse(ask(limit, ['get', ...args, '--output', 'json']));
  const getRollout = (limit) => { seen = undefined; seen = get(limit, 'rollouts.argoproj.io', NAME, '--namespace', NAME); return seen; };
  const getApplication = (limit) => get(limit, 'applications.argoproj.io', NAME, '--namespace', 'argocd');

  // Repeats a question that got no answer. At the limit, it is an error.
  async function insist(limit, what, look) {
    for (;;) {
      let reason;
      try {
        const result = look();
        if (result.done) return result;
        reason = result.text;
        if (result.broken) throw Object.assign(new Error(`${what}: ${reason}`), { isFinal: true });
      } catch (error) {
        if (error.isFinal) throw error;
        reason = plain(error.message);
      }
      if (passed() + EVERY >= limit) throw new Error(`${what} took too long: ${reason}`);
      await sleep(EVERY);
    }
  }

  // Returns a question: what does Argo CD say about this change? An operation that began before it can have failed for another reason.
  async function install(limit, application) {
    const startOf = ({ status }) => status?.operationState?.startedAt;
    let before;
    await insist(limit, 'changing the application in Argo CD', () => {
      before ??= { start: startOf(getApplication(limit)) };
      ask(limit, ['apply', '--server-side', '--force-conflicts', '--filename', '-'], { input: application });
      return { done: true };
    });
    return () => {
      const found = getApplication(limit);
      const state = stateOf(found);
      return { ...state, broken: state.broken && startOf(found) !== before.start };
    };
  }

  const measureNumbers = createNumbers();
  const countLoad = createCounter();
  // Each part can be missing on its own. problem: why nobody knows where the release is.
  function measure(release, limit) {
    const sample = {};
    const attempt = (look) => { try { return look(); } catch (error) { sample.problem ??= plain(error.message); return undefined; } };
    sample.numbers = attempt(() => measureNumbers(ask(limit, ['get', '--raw', `${PROMETHEUS}${encodeURIComponent(QUERY)}`])));
    sample.load = attempt(() => {
      const { answers } = JSON.parse(ask(limit, ['logs', 'deployment/load', '--namespace', NAME, '--tail', '1']));
      if (Object.keys(answers).length === 0) throw new Error('the load program has not sent anything');
      let total;
      for (const [status, value] of Object.entries(answers)) total = countLoad(status, value);
      return Object.fromEntries(total);
    });
    const rollout = attempt(() => getRollout(limit));
    if (rollout) {
      const { place, weight, hash } = placeOf(rollout, release.old);
      Object.assign(sample, { place, weight });
      release.hash ??= hash;
      release.message = rollout.status?.message;
      release.image = rollout.spec.template.spec.containers[0].image;
    }
    sample.at = passed() - release.startedAt;
    release.samples.push(sample);
    return sample;
  }

  function readAnalyses(release, limit) {
    const rollout = getRollout(limit);
    // Which question belongs to which share: each step has its own number of requests that it needs.
    const steps = {};
    let share;
    for (const { setWeight, analysis } of rollout.spec.strategy.canary.steps) {
      share = setWeight ?? share;
      if (analysis) steps[analysis.args.find(({ name }) => name === 'at-least').value] = share;
    }
    const { items } = get(limit, 'analysisruns.argoproj.io', '--namespace', NAME, '--selector', `rollouts-pod-template-hash=${release.hash}`);
    return items.map((item) => readAnalysis(item, steps)).sort((one, other) => (one.step ?? 0) - (other.step ?? 0));
  }

  // From the change in Argo CD until the new version has all requests or none.
  async function follow(release, application, limit) {
    const { rollout } = await insist(limit, 'the app before the release', () => {
      const found = getRollout(limit);
      const { currentPodHash, stableRS, phase } = found.status ?? {};
      return { rollout: found, done: phase === 'Healthy' && currentPodHash && currentPodHash === stableRS, text: `it is ${plain(phase) || 'unknown'}` };
    });
    release.old = rollout.status.stableRS;
    release.startedAt = passed();
    // Without a first measurement, nobody could say later what the release has changed.
    await insist(Math.min(limit, passed() + MINUTE), 'the first measurement', () => {
      release.samples = [];
      const { numbers, load, place, problem } = measure(release, limit);
      return { done: numbers && load && place, text: problem };
    });
    if (release.isBad) restored = 'no';
    const askArgo = await install(limit, application);
    for (let last; ;) {
      const { place, weight, problem } = measure(release, limit);
      let installing = '';
      if (place && `${place} ${weight}` !== last) {
        last = `${place} ${weight}`;
        log(`${release.title}: ${place}, ${weight} percent.`);
      }
      if (place === 'through' || place === 'stopped') {
        release.place = place;
        break;
      }
      if (place === 'waiting') {
        let state = {};
        try { state = askArgo(); } catch { /* asked again in the next round */ }
        installing = state.text ? ` Argo CD: ${state.text}.` : '';
        if (state.broken) throw new Error(`Argo CD could not install it, so no release started: ${state.text}`);
      }
      if (passed() + EVERY + SETTLE >= limit) throw new Error(`it took too long. The last state: ${place ?? 'unknown'}, ${weight ?? 'unknown'} percent. ${[plain(release.message), problem].filter(Boolean).join('. ')}${installing}`.trim());
      await sleep(EVERY);
    }
    // The last requests must arrive in the numbers too.
    await sleep(SETTLE);
    await insist(limit, 'the last measurement', () => {
      const { numbers, load, problem } = measure(release, limit);
      return { done: numbers && load, text: problem };
    });
  }

  async function release(options, application, limit, judge) {
    const each = { samples: [], analyses: [], outcome: 'broken off', isRight: false, startedAt: passed(), ...options };
    releases.push(each);
    try {
      await follow(each, application, limit);
      each.analyses = (await insist(limit, 'the answers of Prometheus', () => ({ done: true, analyses: readAnalyses(each, limit) }))).analyses;
      each.answers = answersOf(each);
      each.outcome = each.place === 'through' ? 'went through' : 'was stopped';
      Object.assign(each, judge(each));
    } catch (error) {
      each.reason = plain(error.message, 600);
      each.answers ??= answersOf(each);
      // It may still be known what Prometheus said.
      if (each.hash && each.analyses.length === 0) try { each.analyses = readAnalyses(each, limit); } catch { /* stays missing */ }
    }
    log(`${each.title}: ${each.isRight ? 'as it should be' : 'not as it should be'}. ${each.reason}`);
    if (!each.isRight) throw new Error(`${each.title}: ${each.reason}`);
  }

  // Through the gateway, like a client. After the good release, all requests go to the new version.
  async function checkIncident(limit) {
    const steps = [];
    let [current] = INCIDENT_STEPS;
    const step = async (name, work) => {
      current = name;
      steps.push({ name, text: await work() });
    };
    try {
      await throughTunnel({ kubectl, send, sleep, timer, clock, limit: started + limit, what: 'the check' }, async (through) => {
        await step(current, () => 'the gateway answers');
        await recordIncident(through, now, step);
      });
      incident = { steps };
      log('The incident: created, resolved and read back.');
    } catch (error) {
      const failed = steps.some(({ name }) => name === current) ? 'closing the tunnel' : current;
      // A copy, because a request that was given up can still end.
      incident = { steps: [...steps], failed, reason: plain(error.message, 600) };
      log(`The incident: ${failed} failed. ${incident.reason}`);
      throw new Error(`The incident: ${failed} failed: ${incident.reason}`);
    }
  }

  const judgeGood = ({ tag, registry }) => ({ place, analyses, message, answers, image }) => {
    if (place !== 'through') return { reason: reasonOf(analyses, message).text };
    if (image !== `${registry}:${tag}`) return { reason: 'another version was released: main has changed since this run started' };
    // Argo Rollouts goes through without a question when it thinks that nothing is new.
    const asked = analyses.filter(({ phase, results }) => phase === 'Successful' && results.length === 3 && results.every((each) => each.phase === 'Successful'));
    if (analyses.length !== 2 || asked.length !== 2) return { reason: `it went through with ${asked.length} good analyses, not 2` };
    const problem = problemOfAnswers(answers);
    return problem ? { reason: problem } : { isRight: true, reason: 'both times, Prometheus gave good answers to all three questions' };
  };

  const judgeBad = ({ place, analyses, message, answers }) => {
    if (place !== 'stopped') return { reason: 'the bad version went through, so nothing protects against one like it. Until it is taken back, every request gets a 503' };
    const { byNumbers, text } = reasonOf(analyses, message);
    if (!byNumbers) return { reason: `stopped, but not because of its numbers: ${text}` };
    const problem = problemOfAnswers(answers);
    return problem ? { reason: `${text}. But ${problem}` } : { isRight: true, reason: text };
  };

  // good: the version that has passed. If the bad one went through, it comes back at once: a second release of 5 minutes would prove nothing,
  // and everybody would get errors for so long. This is what "kubectl argo rollouts promote --full" does.
  const takeBack = async (limit, application, good) => {
    const askArgo = await install(limit, application);
    isOut = true;
    await insist(limit, 'taking the wrong setting back', () => {
      const rollout = getRollout(limit);
      const { phase, abort, currentPodHash, stableRS, observedGeneration, promoteFull, canary } = rollout.status;
      const isSeen = observedGeneration === String(rollout.metadata.generation);
      if (isSeen && currentPodHash === good && stableRS !== good && !promoteFull) {
        ask(limit, ['patch', 'rollouts.argoproj.io', NAME, '--namespace', NAME, '--subresource', 'status', '--type', 'merge', '--patch', '{"status":{"promoteFull":true}}']);
      }
      const isHealthy = phase === 'Healthy' && !abort && currentPodHash === good && stableRS === good && isSeen && !canary?.weights?.canary?.weight;
      const isClean = !rollout.spec.template.spec.containers[0].env.some(({ name }) => name === 'PGOPTIONS');
      if (!isHealthy || !isClean) return { text: `the app is ${plain(phase)}${isClean ? '' : ', and still has the setting'}` };
      const { done, broken, text } = askArgo();
      const [route] = get(limit, 'httproutes.gateway.networking.k8s.io', '--namespace', NAME).items;
      return { done: done && weightOf(route) === 0, broken, text };
    });
    restored = 'yes';
    log('The wrong setting is taken back, and everything is healthy.');
  };

  // Who answers, as far as the last look at the cluster shows. Another version, because main has changed, is neither of the two.
  function servingNow({ old: good, hash: bad } = {}) {
    const { stableRS: stable, currentPodHash, canary } = seen?.status ?? {};
    if (!stable || !good) return 'unknown';
    if (stable === good && !(canary?.weights?.canary?.weight > 0)) return 'old';
    if (stable === bad) return 'bad';
    return stable === good && currentPodHash === bad ? 'part' : 'unknown';
  }

  // The report also appears if something breaks off, with what is known until then.
  async function run() {
    const problems = [];
    let tag;
    let first;
    try {
      const over = readTime(expiresAt);
      if (over === undefined) throw new Error('the time when the hour is over is missing');
      const end = Math.min(UNTIL.end, over - RESERVED - now());
      const back = end - (UNTIL.end - UNTIL.bad);
      const limits = { good: Math.min(UNTIL.good, back), bad: Math.min(UNTIL.bad, back), restore: end - (UNTIL.end - UNTIL.restore) };
      limits.incident = limits.bad - NEEDS.bad - INCIDENT.before;
      const checkTime = (name, what = `${name} release`) => {
        if (passed() + NEEDS[name] > limits[name]) throw new Error(`the hour of the environment, or of this job, is nearly over: no time for the ${what}`);
      };
      checkTime('good');
      [tag, first] = [version(), before()];
      const settings = readSettings(aws, account);
      const application = (more) => JSON.stringify(read(renderChart('applications', { ...settings, ...more })).find(({ kind, metadata }) => kind === 'Application' && metadata.name === NAME));
      const [good, bad] = [application({}), application({ databaseOptions: WRONG })];

      await release({ title: 'Good release', isBad: false }, good, limits.good, judgeGood({ tag, registry: settings.registry }));
      // If incidents do not work, this is red. The bad release starts all the same: whether its numbers stop it is another question.
      try {
        checkTime('incident', 'check of the incident');
        await checkIncident(Math.min(limits.incident, passed() + INCIDENT.longest));
      } catch (error) {
        problems.push(error.message);
      }
      checkTime('bad');
      try {
        await release({ title: 'Bad release', isBad: true }, bad, limits.bad, judgeBad);
      } catch (error) {
        problems.push(error.message);
      }
      if (restored === 'no') await takeBack(limits.restore, good, releases.at(-1).old);
    } catch (error) {
      problems.push(error.message);
    }
    try {
      write(report({ version: tag, before: first, releases, incident, problems, took: passed(), restored, left: { isOut, serving: servingNow(releases.at(-1)) } }));
    } catch (error) {
      problems.push(`no report: ${error.message}`);
    }
    if (problems.length > 0) throw new Error(`${problems.map((problem) => plain(problem, 800)).join('. ')}. The environment stays until its hour is over. To end it sooner, run down`);
  }

  return { run, releases };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const aws = createAws();
  const kubectl = createKubectl(aws);
  try {
    await createReleases({
      account: process.env.AWS_ACCOUNT_ID, aws, kubectl, expiresAt: process.env.EXPIRES_AT,
      write: (text) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, text),
    }).run();
    console.log('RELEASES PASSED');
  } catch (error) {
    console.log(`::error::${plain(error.message, 2000)}`);
    process.exitCode = 1;
  } finally {
    kubectl.close();
  }
}
