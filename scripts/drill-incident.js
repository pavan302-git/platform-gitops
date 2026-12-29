// Records the incident of a drill through the gateway, asks incident-ai for its cause, and only then says the real one. scripts/drills.js calls it.
// The incident says only what clients noticed, because the AI reads it: never what was broken, or that somebody did it on purpose.
// No request is ever sent twice: after a lost answer, an entry could be there already, and an AI call could already be paid.
// What the AI writes goes into the report, and never into the log or into an error.
import { causeIn } from './blue-green.js';
import { FACTS, MODEL } from './check-charts.js';
import { plain } from './report.js';

const NAME = 'notes-api';
const AI = 'incident-ai';
const GATEWAY = 'http://gateway.envoy-gateway-system';
// The words that the service can answer: docs/incident-ai-api.md in notes-api.
export const CAUSES = ['app_crashed', 'app_out_of_memory', 'database_down', 'node_lost', 'dns_down', 'gateway_down', 'bad_release', 'unknown'];
// wait: how long the program in the cluster waits for an answer. needs: with the way there and back. With less time left, nothing is sent.
const SHORT = { wait: 5000, needs: 8000 };
const LONG = { wait: 21_000, needs: 25_000 }; // an investigation can take 17 seconds, and the gateway gives up after 20
const LOG = 5000;
// The longest that all of it can take: 5 short questions, 2 long ones, and the log after each of these.
export const ASKING = 5 * SHORT.needs + 2 * (LONG.needs + LOG);

// Runs in a copy of the app, like the other questions of scripts/drills.js. Prints one line. No text of an error, because it could contain the answer.
export const SEND = `const [url, wait, body] = process.argv.slice(1);
try {
  const answer = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(Number(wait)), ...(body && { body, headers: { 'content-type': 'application/json' } }) });
  const { status } = answer;
  const text = await answer.text().catch(() => undefined); // the status can arrive without the rest
  let found = {};
  try { found = JSON.parse(text) ?? {}; } catch { /* an error of the gateway itself is no JSON */ }
  const { id, at, resolvedAt, incidentId, cause, reason, missing, summary, model, error } = found;
  console.log(JSON.stringify(text === undefined ? { problem: 'the answer ' + status + ' did not arrive completely' } : { status, id, at, resolvedAt, incidentId, cause, reason, missing, summary, model, error }));
} catch { console.log(JSON.stringify({ problem: 'no answer' })); }`;

// Why facts were missing, from the log of incident-ai: its last line about it, or undefined. Only names from this list, and one word for each.
const PLACES = ['prometheus', 'prometheus: a part of the time', 'kubernetes', 'kubernetes: nodes', ...['pods', 'events'].flatMap((kind) => FACTS.map((place) => `kubernetes: ${kind} in ${place}`))];
export function missingIn(text) {
  const all = text.split(/\r?\n/).filter((line) => line.startsWith('facts missing: ')).map((line) => line.slice('facts missing: '.length));
  return all.findLast((list) => list.split(', ').every((each) => { const [, name] = /^(.+) \(\w{1,60}\)$/.exec(each) ?? []; return PLACES.includes(name); }));
}

const timeOf = (time) => new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');
const seconds = (time) => `${Math.round(time / 1000)} seconds`;
const isText = (value) => typeof value === 'string' && value.trim() !== '';

// What a client noticed, and nothing else. began: when it was broken, by the clock of the cluster. firstFailed: the first step with a failed request,
// by the same clock. repair: undefined if not everything was healthy again after "waited".
export function wordsOf({ began, firstFailed, requests, failed, failing, atLeast, repair, waited }) {
  const [title, text] = failed > 0 ? ['Requests to notes-api failed', `${failed} of ${requests} requests failed, for ${seconds(failing)} in all.`]
    : failed === 0 ? ['Not everything was healthy, but no request failed', `None of ${requests} requests failed.`]
      : atLeast > 0 ? ['Requests to notes-api failed', `Requests failed for at least ${seconds(atLeast)}. How many is not known.`]
        : ['Not everything was healthy', 'Whether requests failed is not known.'];
  return {
    incident: { title, severity: 'medium', startedAt: timeOf(began) },
    entries: [
      { at: timeOf(Math.max(began, firstFailed ?? began)), text },
      repair === undefined ? { at: timeOf(began + waited), text: `Not everything is healthy after ${seconds(waited)}.` }
        : { at: timeOf(began + repair), text: `Everything was healthy again after ${seconds(repair)}.` },
    ],
  };
}

// ask(limit, args) runs kubectl until "limit" at most, on the same clock as passed().
// explain(drill, pod, limit) fills in drill.incident. pod: a copy of the app that runs. It never throws.
// incident: { real, verdict, timeline, problems }, and what is known of { id, state, suggested, reason, missing, why, summary, askedAt }.
// why: the reason in the log of incident-ai, if something of Kubernetes or all of Prometheus was missing.
// verdict: "right", "wrong", "no answer" or "not asked". problems: why the job is red, without a word of the AI except the cause itself.
export function createExplain({ ask, passed }) {
  return function explain(drill, pod, limit) {
    const incident = { real: drill.real, verdict: 'not asked', timeline: [], problems: [] };
    drill.incident = incident;

    function send(path, { wait, needs }, expected, body) {
      if (passed() + needs > limit) throw Object.assign(new Error('left out, because there was no time: the drills and the end of the hour come first'), { isUnsent: true });
      let found;
      try {
        const text = ask(Math.min(limit, passed() + needs), ['exec', pod, '--namespace', NAME, '--container', NAME, '--', 'node', '--input-type=module', '--eval', SEND, `${GATEWAY}${path}`, String(wait), ...(body ? [JSON.stringify(body)] : [])]);
        try { found = JSON.parse(text) ?? {}; } catch { found = { problem: 'it was cut off' }; } // the error would quote the answer
      } catch (error) {
        found = { problem: error.message };
      }
      if (found.problem) throw new Error(`the answer got lost: ${plain(found.problem)}`);
      const word = typeof found.error === 'string' && /^[a-z_]{1,40}$/.test(found.error) ? found.error : undefined;
      if (found.status !== expected) throw Object.assign(new Error(`the answer was ${[plain(found.status, 20) || 'nothing', word].filter(Boolean).join(' ')}, not ${expected}`), { word });
      return found;
    }

    const readLog = () => {
      try { return ask(Math.min(limit, passed() + LOG), ['logs', '--selector', `app.kubernetes.io/name=${AI}`, '--namespace', AI, '--container', AI, '--tail', '50', '--since', '40s']); } catch { return undefined; }
    };

    // The service itself wrote these errors, so its log names the reason, in one word.
    function sendToAi(path, expected, isRight) {
      try {
        const found = send(path, LONG, expected, { incidentId: incident.id });
        if (found.incidentId !== incident.id || found.model !== MODEL || !isRight(found)) throw new Error('the answer was 200, but not in the form of incident-ai');
        return found;
      } catch (error) {
        // The gateway itself would answer without a word, and the incident is there. So it is the path that nobody knows.
        if (path === '/investigations' && error.word === 'not_found') error.message += '. So probably an old version of incident-ai serves, which does not know /investigations: see the report of blue-green';
        if (['ai_unavailable', 'no_summary', 'no_cause', 'incidents_unavailable', 'facts_unavailable'].includes(error.word)) {
          const log = readLog();
          error.message += `. ${log === undefined ? 'The log of incident-ai could not be read' : causeIn(log, error.word)}`;
        }
        throw error;
      } finally {
        incident.askedAt = passed();
      }
    }

    // Returns undefined if it did not work. Then the reason is in the report, with the name of the step.
    const step = (name, work) => {
      try {
        return work();
      } catch (error) {
        incident.problems.push(`${name}: ${plain(error.message, 600)}`);
        return error.isUnsent ? undefined : null;
      }
    };
    const write = (entry) => {
      const { at } = send(`/incidents/${incident.id}/entries`, SHORT, 201, entry);
      incident.timeline.push({ at: entry.at ?? at, text: entry.text });
      return true;
    };

    if (!pod) {
      incident.problems.push('recording the incident: no copy of the app runs, so nobody could ask the gateway');
      return;
    }
    const words = wordsOf(drill);
    incident.id = step('recording the incident', () => {
      const { id } = send('/incidents', SHORT, 201, words.incident);
      if (!(Number.isInteger(id) && id > 0)) throw new Error('the answer was 201, but without the number of the incident');
      return id;
    }) ?? undefined;
    if (!incident.id) return;
    incident.state = 'open';
    incident.timeline.push({ at: words.incident.startedAt, text: `Began: ${words.incident.title}` });
    for (const entry of words.entries) if (!step('adding what clients noticed', () => write(entry))) return;
    if (drill.repair === undefined) {
      incident.problems.push('the incident stays open, and nobody asked for its cause, because not everything was healthy again');
      return;
    }
    const isResolved = step('resolving the incident', () => {
      const { resolvedAt } = send(`/incidents/${incident.id}/resolve`, SHORT, 200);
      incident.state = 'resolved';
      incident.timeline.push({ at: resolvedAt, text: 'Resolved' });
      return true;
    });
    if (!isResolved) return;

    const answer = step('asking for the cause', () => sendToAi('/investigations', 200, ({ cause, reason, missing }) => CAUSES.includes(cause) && isText(reason) && Array.isArray(missing) && missing.every(isText)));
    if (answer) {
      Object.assign(incident, { suggested: answer.cause, reason: answer.reason, missing: answer.missing, verdict: answer.cause === drill.real ? 'right' : 'wrong' });
      // Nobody else can read that log, and it is gone with the cluster.
      if (answer.missing.some((each) => each === 'prometheus' || each.startsWith('kubernetes'))) incident.why = missingIn(readLog() ?? '') ?? 'the reason could not be read';
      if (incident.verdict === 'wrong') incident.problems.push(`the suggested cause was ${answer.cause}, but the real one is ${drill.real}`);
    } else if (answer === null) {
      incident.verdict = 'no answer';
    }
    // Not before this line. Nobody asks for the cause of this incident again.
    if (!step('adding the real cause', () => write({ text: `The real cause: ${drill.real}. It was caused on purpose. ${drill.what}` }))) return;
    incident.summary = step('asking for a summary', () => sendToAi('/summaries', 200, ({ summary }) => isText(summary)))?.summary;
  };
}
