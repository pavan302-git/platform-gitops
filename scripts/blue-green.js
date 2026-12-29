// Releases incident-ai twice in the running cluster, after scripts/releases.js: once as chosen, and once with a wrong name for the model.
// Green only if a real summary came first, the good version got all requests at once and none was lost, and the bad one never got any.
// Only the workflow runs it: node scripts/blue-green.js
// It changes the application in Argo CD, in the running cluster, and never git. A summary goes into the report, and never into the log.
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { blueGreenReport } from './blue-green-report.js';
import { createChanges, EVERY } from './changes.js';
import { MODEL, read } from './check-charts.js';
import { render } from './charts.js';
import { createAws } from './check-foundation.js';
import { aiRegistry, ask as askGateway, createKubectl, readSettings, safe, throughTunnel } from './deploy.js';
import { readTime } from './environment.js';
import { PROMETHEUS, RESERVED } from './releases.js';
import { plain, publish } from './report.js';
import { readIncidentAi } from './version.js';

const MINUTE = 60_000;
const NAME = 'incident-ai'; // the application, its namespace and its Rollout
// When each part must be over, counted from the start of this script. GitHub stops the job after 17 minutes, and up to 3 pass before it starts.
// Measured on 2026-12-29: 3:07 in all. The first summary a quarter of a minute, good 2 minutes, bad three quarters, restore a quarter.
export const UNTIL = { first: 2 * MINUTE, good: 6 * MINUTE + 30_000, bad: 10 * MINUTE, restore: 11 * MINUTE + 30_000, end: 12 * MINUTE };
// With less time left, a part does not start. The first one only starts if there is time for all three.
export const NEEDS = { first: MINUTE, good: 3 * MINUTE, bad: 2 * MINUTE + 30_000 };
const LOG = 20_000; // for the question why a summary failed
const SETTLE = 15_000; // Prometheus is up to 5 seconds late, and the load program up to 5, after an answer that can take 10
const MARKING = 15_000; // for the mark that says that no release follows
const ENOUGH = 0.8; // the share of the seconds of a release that need a counted request. Fewer say nothing: the load program did not always run
// It has the right form, so the service starts, and /ready says yes. But there is no such model, and the role would not allow it either.
export const WRONG_MODEL = 'amazon.no-such-model-v1:0';

// Since the start of each pod, also of those that are gone by now.
const all = (metric) => `(max_over_time(${metric}[1h]))`;
export const QUERY = [
  `sum by (pod_template_hash, status) ${all('http_requests_total{job="incident-ai",route="/summaries"}')}`,
  `sum by (pod_template_hash, result) ${all('ai_calls_total{job="incident-ai"}')}`,
  `sum by (pod_template_hash, kind) ${all('ai_tokens_total{job="incident-ai"}')}`,
].join(' or ');

// What Prometheus knows, for each version: how many answers of each status, how many AI calls of each result, and how many tokens of each kind.
export function readNumbers(text) {
  const { status, data } = JSON.parse(text);
  if (status !== 'success' || !(data?.result?.length > 0)) throw new Error('Prometheus has no numbers');
  const numbers = {};
  for (const { metric: { pod_template_hash: hash, status: answer, result, kind }, value: [, value] } of data.result) {
    if (!Number.isFinite(Number(value))) throw new Error('Prometheus has a number that is none');
    const version = (numbers[hash] ??= { answers: {}, calls: {}, tokens: {} });
    const [group, key] = answer !== undefined ? ['answers', answer] : result !== undefined ? ['calls', result] : ['tokens', kind];
    version[group][key] = Number(value);
  }
  return numbers;
}

// Where a release is. old: the version that ran before it. active: the version that gets the requests.
export function placeOf({ metadata, status = {} }, old) {
  const { currentPodHash: hash, stableRS: stable, abort, phase, blueGreen: { activeSelector: active } = {} } = status;
  if (status.observedGeneration !== String(metadata.generation) || !hash || hash === old) return { place: 'waiting', active };
  if (active === hash) return { place: stable === hash && phase === 'Healthy' ? 'switched' : 'running', active, hash };
  return { place: abort && active === old ? 'stopped' : 'running', active, hash };
}

// What the program ask.mjs wrote. undefined: nothing that it can have written.
function readAnswer(log) {
  try {
    const { isGood, status, error } = JSON.parse(log.trim().split('\n').at(-1));
    return typeof isGood === 'boolean' ? { isGood, status, error } : undefined;
  } catch {
    return undefined;
  }
}
const showAnswer = (answer) => (answer ? `its answer was ${plain([answer.status, answer.error].filter(Boolean).join(' ')) || 'nothing'}` : 'the check gave no answer');

// Why the service gave an error. It writes only these five forms, each with one word: incident-ai/src in notes-api. Every other line stays
// in the cluster, because nobody knows what is in it. error: what the client got, so that a line about something else does not count.
const KINDS = { ai_unavailable: 'ai error', no_summary: 'no summary', incidents_unavailable: 'incidents error', no_cause: 'no cause', facts_unavailable: 'facts error' };
export function causeIn(text, error) {
  const found = text.split(/\r?\n/).filter((line) => /^(ai error|no summary|incidents error|no cause|facts error): \w{1,60}$/.test(line) && (!Object.hasOwn(KINDS, error) || line.startsWith(`${KINDS[error]}: `)));
  return found.length > 0 ? `The log of incident-ai says: ${[...new Set(found)].slice(-3).join(', ')}` : 'The log of incident-ai names no cause';
}

const sum = (values) => Object.values(values ?? {}).reduce((total, each) => total + each, 0);

// How many requests of the load program got the right answer, and how many did not, between two of its lines.
export function answersOf({ from, to }) {
  if (!from || !to) return {};
  // What the program counted before it started again is gone, and a lost request could be in it.
  if (from.started !== to.started || Object.entries(from.load).some(([what, value]) => !(to.load[what] >= value))) return { isRestarted: true };
  const grown = Object.entries(to.load).map(([what, value]) => [what, value - (from.load[what] ?? 0)]);
  return {
    total: grown.reduce((total, [, value]) => total + value, 0), lost: grown.filter(([what]) => what !== 'right').reduce((total, [, value]) => total + value, 0),
    seconds: Math.round((to.at - from.at) / 1000), what: grown.filter(([what, value]) => what !== 'right' && value !== 0).map(([what, value]) => `${value} times ${what}`).join(', '),
  };
}

function problemOfAnswers({ total, lost, seconds, what, isRestarted }) {
  if (isRestarted) return 'the load program started again during the release, so nobody knows whether one was lost';
  if (total === undefined) return 'nobody knows whether requests were lost, because the first or the last measurement is missing';
  if (lost !== 0) return `${lost} of ${total} requests were lost: ${plain(what)}`;
  return total >= seconds * ENOUGH ? undefined : `only ${total} requests in ${seconds} seconds were counted, so nobody knows whether one was lost`;
}

export function createBlueGreen({
  account, aws, kubectl, expiresAt, renderChart = render, versions = readIncidentAi, write,
  send = askGateway, sleep = pause, timer = pause, clock = () => performance.now(), now = Date.now, log = console.log,
}) {
  const { started, passed, ask, get, insist, install, clearOver, markOver } = createChanges({ kubectl, name: NAME, clock, sleep });
  const releases = [];
  let summary; // undefined: not asked
  let numbers; // the last ones that Prometheus gave
  let restored = 'unused';
  let active; // the version that gets the requests, from the last look at it

  const getRollout = (limit) => get(limit, 'rollouts.argoproj.io', NAME, '--namespace', NAME);
  const readLoad = (limit) => {
    const { started: since, answers } = JSON.parse(ask(limit, ['logs', 'deployment/load', '--namespace', NAME, '--tail', '1']));
    if (!since || Object.keys(answers).length === 0) throw new Error('the load program has not sent anything');
    return { at: passed(), started: since, load: answers };
  };
  const readPrometheus = (limit) => { numbers = readNumbers(ask(limit, ['get', '--raw', `${PROMETHEUS}${encodeURIComponent(QUERY)}`])); return numbers; };

  // The last lines of the copies that a label selects. Never an error: what is already known stays the reason.
  const readLog = (limit, label) => {
    try {
      return ask(limit, ['logs', '--selector', label, '--namespace', NAME, '--container', NAME, '--tail', '50']);
    } catch {
      return undefined;
    }
  };
  const showCause = (text, error) => (text === undefined ? 'The log of incident-ai could not be read' : causeIn(text, error));

  // Records a made-up incident, and asks for its summary through the gateway, like a client. At its very first installation, Argo Rollouts
  // compares nothing, so nobody has asked that version yet. Only one request for the summary, because each one can cost an AI call.
  async function askFirst(limit) {
    const timeOf = (before) => new Date(now() - before * MINUTE).toISOString().replace(/\.\d+Z$/, 'Z');
    const post = async (client, path, status, body, options) => {
      let answer;
      try {
        answer = await client('POST', path, { ...options, ...(body && { body: JSON.stringify(body) }) });
      } catch (error) {
        throw Object.assign(new Error(`no answer: ${safe(error.message)}`), { isRefused: true });
      }
      let found;
      try { found = JSON.parse(answer.text) ?? {}; } catch { found = {}; }
      // Never the text itself, because it could be a summary.
      const word = typeof found.error === 'string' && /^[a-z_]{1,40}$/.test(found.error) ? found.error : undefined;
      if (answer.status !== status) throw Object.assign(new Error(`the answer was ${[answer.status, word].filter(Boolean).join(' ')}, not ${status}`), { isRefused: true, word });
      return found;
    };
    let isAsked = false;
    try {
      await throughTunnel({ kubectl, send, sleep, timer, clock, limit: started + limit, what: 'the first summary' }, async (through) => {
        const { id } = await post(through, '/incidents', 201, { title: 'The shop answers slowly (a made-up incident)', severity: 'medium', startedAt: timeOf(40) });
        if (!(Number.isInteger(id) && id > 0)) throw new Error('the made-up incident has no number');
        await post(through, `/incidents/${id}/entries`, 201, { text: 'Pages need 8 seconds instead of 1. A nightly report runs at the same time and uses the whole database.', at: timeOf(35) });
        await post(through, `/incidents/${id}/entries`, 201, { text: 'We stopped the report, and moved it to 3:00 UTC. Pages need 1 second again.', at: timeOf(20) });
        await post(through, `/incidents/${id}/resolve`, 200);
        isAsked = true;
        const found = await post(through, '/summaries', 200, { incidentId: id }, { timeout: 20_000 }); // it can take 14 seconds
        if (found.incidentId !== id || typeof found.summary !== 'string' || !found.summary.trim()) throw new Error('the answer was 200, but without a summary of this incident');
        if (found.model !== MODEL) throw new Error(`the summary comes from another model, not ${MODEL}`);
        summary = { text: found.summary };
      });
      log(`The first summary: ${summary.text.length} characters.`);
    } catch (error) {
      const cause = isAsked && error.isRefused ? `. ${showCause(readLog(passed() + LOG, `app.kubernetes.io/name=${NAME}`), error.word)}` : '';
      summary = { reason: `${plain(error.message)}${cause}` };
      throw new Error(`The first version wrote no summary, so nothing is released: ${summary.reason}`);
    }
  }

  // The question that Argo Rollouts asked about a version: a Job, and what its program wrote.
  function readCheck(limit, hash) {
    const [run] = get(limit, 'analysisruns.argoproj.io', '--namespace', NAME, '--selector', `rollouts-pod-template-hash=${hash}`).items;
    const { phase, message, metricResults: [{ measurements = [] } = {}] = [] } = run?.status ?? {};
    const jobs = measurements.map(({ metadata }) => metadata?.['job-name']).filter(Boolean);
    // At its time limit, Kubernetes removes the pod of a Job, and nobody can read what it wrote. That is no answer, not a question to repeat.
    const isThere = jobs.length > 0 && get(limit, 'pods', '--namespace', NAME, '--selector', `batch.kubernetes.io/job-name=${jobs.at(-1)}`).items.length > 0;
    const answer = isThere ? readAnswer(ask(limit, ['logs', `job/${jobs.at(-1)}`, '--namespace', NAME, '--tail', '1'])) : undefined;
    return { phase, message: message ?? measurements.at(-1)?.message, jobs: jobs.length, answer };
  }

  // From the change in Argo CD until the new version has all requests, or is given up.
  async function follow(release, application, limit) {
    const { rollout } = await insist(limit, 'incident-ai before the release', () => {
      const found = getRollout(limit);
      const { currentPodHash, stableRS, phase, blueGreen } = found.status ?? {};
      const isReady = phase === 'Healthy' && currentPodHash && currentPodHash === stableRS && blueGreen?.activeSelector === stableRS;
      return { rollout: found, done: isReady, text: `it is ${plain(phase) || 'unknown'}` };
    });
    release.old = rollout.status.stableRS;
    ({ from: release.from } = await insist(limit, 'the first measurement', () => ({ done: true, from: readLoad(limit) })));
    if (release.isBad) restored = 'no';
    const askArgo = await install(limit, application);
    for (let last; ;) {
      let place;
      let reason;
      try {
        const found = getRollout(limit);
        ({ place, active, hash: release.hash } = placeOf(found, release.old));
        release.image = found.spec.template.spec.containers[0].image;
        reason = `the last state: ${place}. ${plain(found.status?.message)}`.trim();
      } catch (error) {
        reason = plain(error.message);
      }
      if (place && place !== last) log(`${release.title}: ${place}.`);
      last = place ?? last;
      // The bad version has all requests: there is nothing to wait for.
      if (place === 'switched' || place === 'stopped' || (release.isBad && release.hash && active === release.hash)) {
        release.place = place === 'stopped' ? 'stopped' : 'switched';
        return;
      }
      if (place === 'waiting') {
        let state = {};
        try { state = askArgo(); } catch { /* asked again in the next round */ }
        if (state.broken) throw new Error(`Argo CD could not install it, so no release started: ${state.text}`);
        if (state.text) reason += ` Argo CD: ${state.text}`;
      }
      if (passed() + EVERY + SETTLE >= limit) throw new Error(`it took too long: ${reason}`);
      await sleep(EVERY);
    }
  }

  // If incident-ai itself wrote one of the wrong answers, such as "503 incidents_unavailable", its log names the cause.
  // seen: its log just after the switch, because the copies of the old version are gone by now.
  const causeOfLost = ({ answers: { what }, seen }) => {
    const word = Object.keys(KINDS).find((each) => what?.includes(each)); // for the other errors, it logs nothing
    if (!word) return '';
    const logs = [seen, readLog(passed() + LOG, `app.kubernetes.io/name=${NAME}`)].filter((text) => text !== undefined);
    return `. ${showCause(logs.length > 0 ? logs.join('\n') : undefined, word)}`;
  };

  async function release(options, application, limit, judge) {
    const each = { outcome: 'broken off', isRight: false, ...options };
    releases.push(each);
    const attempt = (look) => { try { return look(); } catch { return undefined; } };
    const readNewLog = ({ hash }) => readLog(Math.min(limit, passed() + LOG), `rollouts-pod-template-hash=${hash}`);
    try {
      await follow(each, application, limit);
      each.outcome = each.place;
      // At once: the copies of a version that was stopped are gone after 30 seconds. All that they were asked is the check.
      if (each.place === 'stopped') each.log = readNewLog(each);
      if (each.place === 'switched') each.seen = readLog(Math.min(limit, passed() + LOG), `app.kubernetes.io/name=${NAME}`);
      // The old version stays for 60 seconds. A request can also be lost when it goes.
      if (each.place === 'switched' && !each.isBad) {
        await insist(limit, 'the end of the old version', () => {
          const { items } = get(limit, 'pods', '--namespace', NAME, '--selector', `rollouts-pod-template-hash=${each.old}`);
          return { done: items.length === 0, text: `${items.length} of its copies still run` };
        });
      }
      // Nobody should wait for numbers while a bad version answers.
      if (!(each.isBad && each.place === 'switched')) {
        await sleep(SETTLE);
        await insist(limit, 'the last measurement', () => {
          each.to = readLoad(limit);
          each.numbers = readPrometheus(limit)[each.hash];
          each.check = readCheck(limit, each.hash);
          return { done: true };
        });
      }
      // Switched although the check failed: its copies still run.
      if (each.place === 'switched' && each.check?.answer?.isGood === false) each.log = readNewLog(each);
      each.answers = answersOf(each);
      Object.assign(each, judge(each));
    } catch (error) {
      each.reason = plain(error.message, 600);
      each.to ??= attempt(() => readLoad(limit));
      each.answers = answersOf(each);
      if (each.hash) each.check ??= attempt(() => readCheck(limit, each.hash));
      if (each.place === 'stopped') each.reason += `. ${showCause(each.log, each.check?.answer?.error)}`;
    }
    log(`${each.title}: ${each.isRight ? 'as it should be' : 'not as it should be'}. ${each.reason}`);
    if (!each.isRight) throw new Error(`${each.title}: ${each.reason}`);
  }

  const whyStopped = ({ log: text, check: { phase, message, answer, jobs } = {} }) => (jobs > 0
    ? `the check of the new version was ${plain(phase) || 'unknown'}: ${showAnswer(answer)}${answer?.isGood ? '' : `. ${showCause(text, answer?.error)}`}`
    : `no summary was asked for. ${plain(message)}`.trim());

  const judgeGood = (image) => (each) => {
    if (each.place !== 'switched') return { reason: `nothing was switched, and the old version still gets all requests: ${whyStopped(each)}` };
    if (each.image !== image) return { reason: 'another version was released: main has changed since this run started' };
    if (each.check.phase !== 'Successful' || !each.check.answer?.isGood) return { reason: `it was switched without a summary: ${whyStopped(each)}` };
    if (!(each.numbers?.answers[404] > 0)) return { reason: 'it was switched, but Prometheus saw no request of the load program there' };
    const problem = problemOfAnswers(each.answers);
    return problem ? { reason: problem + causeOfLost(each) } : { isRight: true, reason: 'the new version wrote one summary, got all requests at once, and no request was lost' };
  };

  // What its log says is only shown. On 2026-12-29 AWS called the wrong model ValidationException, but it can change that name.
  // That Argo Rollouts calls it stopped is not enough: Prometheus must have seen the one request of the check there, and no other.
  const judgeBad = (each) => {
    if (each.place !== 'stopped') return { reason: 'the bad version got the requests, so nothing protects against one like it. Until it is taken back, every real summary fails' };
    const { answer, jobs } = each.check;
    if (answer?.isGood !== false || answer.status !== 503 || answer.error !== 'ai_unavailable') return { reason: `stopped, but not because the AI refused: ${whyStopped(each)}` };
    const got = sum(each.numbers?.answers);
    if (!(got > 0)) return { reason: 'stopped, but Prometheus does not even know the request of the check, so nobody knows whether others arrived there' };
    if (got > jobs || got !== each.numbers.answers[503]) return { reason: `stopped, but the bad version got ${got} requests, and the check made only ${jobs}` };
    const problem = problemOfAnswers(each.answers);
    return problem ? { reason: problem + causeOfLost(each) } : { isRight: true, reason: `the check got a 503 instead of a summary, and the bad version never got another request. ${showCause(each.log, answer.error)}` };
  };

  // good: the version that has passed. It still runs, or did a moment ago, so Argo Rollouts goes back to it at once. If the bad one had all
  // requests for longer than 60 seconds, the good one must first write a summary again.
  const takeBack = async (limit, application, good) => {
    const askArgo = await install(limit, application);
    await insist(limit, 'taking the wrong model back', () => {
      const { metadata, spec, status } = getRollout(limit);
      active = status.blueGreen?.activeSelector;
      const isHealthy = status.phase === 'Healthy' && !status.abort && [status.currentPodHash, status.stableRS, active].every((each) => each === good) && status.observedGeneration === String(metadata.generation);
      const isClean = spec.template.spec.containers[0].env.some(({ name, value }) => name === 'AI_MODEL' && value === MODEL);
      if (!isHealthy || !isClean) return { text: `incident-ai is ${plain(status.phase)}${isClean ? '' : ', and still has the wrong model'}` };
      return askArgo();
    });
    restored = 'yes';
    log('The wrong model is taken back, and incident-ai is healthy.');
  };

  // The report also appears if something breaks off, with what is known until then.
  async function run() {
    const problems = [];
    const attempt = async (work) => { try { await work(); return true; } catch (error) { problems.push(error.message); return false; } };
    let chosen;
    let end = UNTIL.end;
    let mayMark = true; // false: nobody knows whether the mark of an earlier try is gone, so this one says nothing about it
    let mayRun = false; // whether the load program can be there
    await attempt(async () => {
      const over = readTime(expiresAt);
      if (over === undefined) throw new Error('the time when the hour is over is missing');
      end = Math.min(UNTIL.end, over - RESERVED - now());
      const restore = end - (UNTIL.end - UNTIL.restore);
      const bad = end - (UNTIL.end - UNTIL.bad);
      const good = Math.min(UNTIL.good, bad - NEEDS.bad);
      const checkTime = (needed, limit, what) => {
        if (passed() + needed > limit) throw new Error(`the hour of the environment, or of this job, is nearly over: no time for the ${what}`);
      };
      checkTime(NEEDS.first + NEEDS.good, good, 'blue/green releases');
      mayMark = false;
      await clearOver(passed() + MARKING);
      mayMark = true;
      chosen = versions();
      const settings = readSettings(aws, account);
      const registry = aiRegistry(settings);
      const application = (more) => JSON.stringify(read(renderChart('applications', { ...settings, ...more })).find(({ kind, metadata }) => kind === 'Application' && metadata.name === NAME));
      const [right, wrong] = [application({}), application({ 'incidentAi.model': WRONG_MODEL })];

      const program = renderChart(NAME, { registry, load: 'on' }, ['--show-only', 'templates/load.yaml']);
      await askFirst(Math.min(UNTIL.first, good - NEEDS.good));
      checkTime(NEEDS.good, good, 'good release');
      mayRun = true;
      await insist(good - NEEDS.good + MINUTE, 'starting the load program', () => {
        ask(good, ['apply', '--server-side', '--force-conflicts', '--namespace', NAME, '--filename', '-'], { input: program });
        return { done: true };
      });
      await release({ title: 'Good release', isBad: false }, right, good, judgeGood(`${registry}:${chosen.version}`));
      checkTime(NEEDS.bad, bad, 'bad release');
      await attempt(() => release({ title: 'Bad release', isBad: true }, wrong, bad, judgeBad));
      if (restored === 'no') await takeBack(restore, right, releases.at(-1).old);
    });
    if (mayRun) {
      const last = end - MARKING;
      await attempt(() => insist(last, 'ending the load program', () => {
        ask(last, ['delete', 'deployment', 'load', '--namespace', NAME, '--ignore-not-found', '--wait=false']);
        return { done: true };
      }));
    }
    // Also after a red end, because the drills do not need a green one. The time of the removal is long enough for these seconds.
    if (mayMark) await attempt(() => markOver(Math.max(end, passed() + MARKING)));
    // For the sum of the AI calls, also after a part that broke off. If this fails, the numbers of the last question stay.
    if (summary) try { readPrometheus(end); } catch { /* the report says what is missing */ }
    try {
      const { old: good, hash: bad } = releases.find(({ isBad }) => isBad) ?? {};
      const serving = active !== undefined && active === good ? 'good' : active !== undefined && active === bad ? 'bad' : 'unknown';
      write(blueGreenReport({ versions: chosen, model: MODEL, summary, releases, numbers, problems, took: passed(), restored, serving }));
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
    await createBlueGreen({
      account: process.env.AWS_ACCOUNT_ID, aws, kubectl, expiresAt: process.env.EXPIRES_AT,
      write: publish,
    }).run();
    console.log('BLUE/GREEN PASSED');
  } catch (error) {
    console.log(`::error::${plain(error.message, 2000)}`);
    process.exitCode = 1;
  } finally {
    kubectl.close();
  }
}
