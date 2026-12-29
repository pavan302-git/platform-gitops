// Writes the report of the job "releases" for the page of the run in GitHub: Markdown, with charts in Mermaid. scripts/releases.js measures.
// Only calculates, except for publish(), so test/report.test.js needs no cluster. What nobody measured is "missing", never 0.
import { appendFileSync, writeFileSync } from 'node:fs';
import { safe } from './deploy.js';

export const MISSING = 'missing';
const POINTS = 24; // more would not be readable in a chart

// A text from the cluster, for the log and the report: everything private goes before it is cut, also ids of machines. safe() has made ": :" of "::".
export const plain = (text, length = 400) => safe(text, Infinity).replace(/\barn:aws[\w-]*:(?:\S| (?=:))+/g, '(an address in AWS)')
  .replace(/(?<![\w-])i-[\da-f]+(?![\w-])/g, '(a machine)').slice(0, length);

// For the report, every sign that Markdown or HTML could use is made harmless too.
export function clean(text, length = 300) {
  return plain(text, length).replace(/[^\p{L}\p{N}\s.,:;()'"=/+%-]/gu, (sign) => `\\${sign}`);
}

// Puts a report on the page of the run, and the same text into the file that the next step of the job uploads. All three reports use it. Without
// the file, the page is still there, so that is only a line in the log.
export function publish(text, { env = process.env, log = console.log } = {}) {
  try {
    writeFileSync(env.REPORT_FILE, text);
  } catch (error) {
    log(`The report is not saved as a file: ${plain(error.message)}`);
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, text);
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const sum = (values) => values.reduce((all, each) => all + each, 0);
// digits: how many after the point.
const rounded = (value, digits) => Number(value.toFixed(digits));
export const percent = (share, digits = 1) => (isNumber(share) ? `${rounded(share * 100, digits)} %` : MISSING);
export const count = (value) => (isNumber(value) ? String(value) : MISSING);
// What the program "load" counts as failed: cluster/notes-api/files/load.mjs. The rate limit, 429, is none.
export const isFailed = (status) => status === 'none' || status === 'lost' || status.startsWith('5');
// Beside the number of failed requests, only if there were any.
export const showLost = (lost) => (lost > 0 ? `, ${lost} of them lost` : '');
export const LOST = 'A 404 for the incident that this program had already read is "lost": a stored incident has disappeared, or the gateway itself answered 404.';
const milliseconds = (seconds, digits = 0) => (isNumber(seconds) ? `${Math.max(1, rounded(seconds * 1000, digits))} ms` : MISSING);
export const duration = (time) => (isNumber(time) ? `${Math.floor(time / 60_000)}:${String(Math.floor(time / 1000) % 60).padStart(2, '0')}` : MISSING);
export const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');

// The time that 95 percent of the requests stay below, worked out like in Prometheus. buckets: how many took at most so many seconds.
export function quantile(buckets, part = 0.95) {
  const sorted = Object.entries(buckets).map(([le, number]) => [le === '+Inf' ? Infinity : Number(le), number]).sort(([one], [other]) => one - other);
  const all = sorted.at(-1)?.[0] === Infinity ? sorted.at(-1)[1] : 0;
  if (!(all > 0)) return undefined;
  const index = sorted.findIndex(([, number]) => number >= all * part);
  const [end, upTo] = sorted[index];
  const [start, before] = sorted[index - 1] ?? [0, 0];
  if (end === Infinity) return start;
  return start + (end - start) * ((all * part - before) / (upTo - before));
}

// What one side got between two measurements. isOurs: whether a version belongs to it. undefined: at least one of the two is missing.
export function between(from, to, isOurs) {
  if (!from?.numbers || !to?.numbers) return undefined;
  const collect = (kind) => {
    const result = {};
    for (const [hash, values] of Object.entries(to.numbers)) {
      if (!isOurs(hash)) continue;
      for (const [key, value] of Object.entries(values[kind])) result[key] = (result[key] ?? 0) + value - (from.numbers[hash]?.[kind][key] ?? 0);
    }
    return result;
  };
  const answers = Object.entries(collect('answers'));
  const requests = sum(answers.filter(([status]) => status !== '429').map(([, value]) => value));
  const errors = sum(answers.filter(([status]) => status.startsWith('5')).map(([, value]) => value));
  return { requests, errors, share: requests > 0 ? errors / requests : undefined, slowest: quantile(collect('buckets')) };
}

export const sidesOf = ({ hash }) => ({ fresh: (each) => hash !== undefined && each === hash, old: (each) => each !== hash });

// The measurements in a row with the same share belong to one step. It ends where the next one begins.
export function stepsOf({ samples }) {
  const steps = [];
  for (const sample of samples) {
    if (sample.weight === undefined) continue; // the cluster did not answer
    if (steps.at(-1)?.weight === sample.weight) continue;
    if (steps.length > 0) steps.at(-1).to = sample;
    steps.push({ weight: sample.weight, from: sample, to: samples.at(-1) });
  }
  return steps;
}

function stepTable(release) {
  const { fresh, old } = sidesOf(release);
  return table(['Share for the new version', 'After', 'Lasted', 'Requests new / old', 'Errors new / old', '95 % faster than, new / old'], stepsOf(release).map(({ weight, from, to }, index) => {
    const [one, other] = [between(from, to, fresh), between(from, to, old)];
    const pair = (show) => `${show(one)} / ${show(other)}`;
    return [
      weight === 0 ? (index === 0 ? '0 %, starting' : '0 %, taken back') : `${weight} %`, duration(from.at), duration(to.at - from.at), pair((each) => count(each?.requests)),
      // Without a request there is no share. That is not the same as a number that is missing.
      pair((each) => (each?.requests === 0 ? '-' : percent(each?.share))), pair((each) => (each?.requests === 0 ? '-' : milliseconds(each?.slowest))),
    ];
  }));
}

const QUESTIONS = {
  requests: ['Requests to the new version', count, 'at least'], errors: ['Share of answers with 5xx', percent, 'at most'], slowest: ['95 % faster than', milliseconds, 'at most'],
};
export const showValue = (name, value, digits) => (QUESTIONS[name]?.[1] ?? count)(value, digits);
// Beside its limit, a number gets as many digits as it needs to look different from it.
export function showBeside(name, value, limit) {
  if (!isNumber(value) || !isNumber(limit) || value === limit) return showValue(name, value);
  let shown = showValue(name, value);
  for (let digits = 1; digits <= 9 && shown === showValue(name, limit); digits += 1) shown = showValue(name, value, digits);
  return shown;
}
export const showLimit = (name, limit) => (isNumber(limit) ? `${QUESTIONS[name]?.[2] ?? ''} ${showValue(name, limit)}`.trim() : MISSING);

const questionTable = ({ analyses }) => table(['After', 'Question to Prometheus', 'Answer', 'Limit', 'Good'], analyses.flatMap(({ step, results }) => results.map(({ name, value, limit, phase }) => [
  isNumber(step) ? `${step} %` : MISSING, QUESTIONS[name]?.[0] ?? clean(name, 60), showBeside(name, value, limit), showLimit(name, limit), phase === 'Successful' ? 'yes' : `**no** (${clean(phase ?? MISSING, 40)})`,
])));

// bars: the new version. line: what to compare it with. A point without both is left out, and the text says how many.
function chart(title, points) {
  const known = points.filter(({ bar, line }) => isNumber(bar) && isNumber(line));
  if (known.length === 0) return `${title}: ${MISSING}.`;
  const every = Math.ceil(known.length / POINTS);
  const shown = known.filter((_, index) => index % every === 0 || index === known.length - 1);
  const list = (key) => shown.map((each) => Math.round(each[key] * 1000) / 10).join(', ');
  return [
    '```mermaid', 'xychart-beta', `  title "${title}"`, `  x-axis "minutes since the start" [${shown.map(({ at }) => `"${duration(at)}"`).join(', ')}]`,
    '  y-axis "percent" 0 --> 100', `  bar [${list('bar')}]`, `  line [${list('line')}]`, '```',
  ].join('\n');
}

function charts(release) {
  const { fresh, old } = sidesOf(release);
  const { samples } = release;
  const points = samples.slice(1).map((sample, index) => ({ at: sample.at, weight: samples[index].weight, one: between(samples[index], sample, fresh), other: between(samples[index], sample, old) }));
  const lost = points.filter(({ one, other }) => !one || !other).length;
  return [
    chart('Share of the requests', points.map(({ at, weight, one, other }) => ({ at, bar: one && other && one.requests + other.requests > 0 ? one.requests / (one.requests + other.requests) : undefined, line: weight / 100 }))),
    'Bars: what the new version really got. Line: what the gateway was told to give it.',
    chart('Share of errors', points.map(({ at, one, other }) => ({ at, bar: one?.share, line: other?.share }))),
    'Bars: the new version. Line: the old one. Only times at which both had requests.',
    ...(lost > 0 ? [`${lost} of ${points.length} measurements are missing, so the charts leave them out.`] : []),
  ].join('\n\n');
}

function section(release, index) {
  const { title, outcome, isRight, reason, answers, samples, analyses } = release;
  return [
    `## ${index + 1}. ${title}: ${outcome}`,
    `**${isRight ? 'As it should be' : 'Not as it should be'}.** ${clean(reason, 600)}.`,
    ...(samples.length > 0 ? [
      `Requests that failed${answers?.what ? ` ${answers.what}` : ''}: ${count(answers?.failed)} of ${count(answers?.total)}${showLost(answers?.lost)}, so ${showBeside('errors', answers?.share, answers?.limit)}. The limit is ${percent(answers?.limit)}.`,
      stepTable(release),
      analyses.length > 0 ? questionTable(release) : `Questions to Prometheus: ${MISSING}. None was asked, or the cluster did not say.`,
      charts(release),
    ] : []),
  ].join('\n\n');
}

// What the check of the incident does, in this order. scripts/releases.js runs them.
export const INCIDENT_STEPS = ['opening the tunnel', 'creating it', 'adding an entry', 'resolving it', 'reading it back'];

function incidentSection(incident) {
  if (!incident) return '## Incident: not checked\n\nNobody knows whether incidents work in this version. The first lines of the report say what went wrong before.';
  const { steps, failed, reason } = incident;
  return [
    `## Incident: ${failed ? `${clean(failed, 60)} failed` : 'created, resolved and read back'}`,
    failed ? `**Not as it should be.** ${clean(reason, 600)}.` : '**As it should be.** All of it through the gateway, after the good release.',
    table(['Step', 'Result'], INCIDENT_STEPS.map((name) => {
      const done = steps.find((each) => each.name === name);
      return [name, done ? clean(done.text) : name === failed ? '**failed**' : 'not tried'];
    })),
  ].join('\n\n');
}

const SEEN = {
  old: 'the old version gets all requests',
  part: 'the bad version still gets a part of the requests, and those get a 503',
  bad: 'the bad version gets all requests, so every request gets a 503',
  unknown: 'nobody knows which version answers',
};
const notRestored = ({ isOut = false, serving = 'unknown' } = {}) => `${isOut
  ? '**no longer in the application in Argo CD, but the app was not healthy in time**' : '**perhaps still in the application in Argo CD**, because nothing confirmed the change back'}. When the script looked last: ${SEEN[serving]}. The workflow down ends it`;

// releases: what scripts/releases.js has measured, in their order. problems: why the job is red. Empty means green.
// incident: undefined if it was not checked. steps: those that worked, with a text each. failed: the name of the one that did not, and reason: why.
// left: only if the wrong setting could not be taken back. isOut: the change back has arrived in Argo CD. serving: who answers.
export function report({ version, before, releases, incident, problems, took, restored, left }) {
  const [good, ...others] = releases.map(section);
  return [
    `# Releases: ${problems.length === 0 ? 'green' : 'red'}`,
    problems.length === 0 ? 'The good release went through, an incident could be recorded, and the bad release was stopped because of its numbers.' : problems.map((problem) => `- ${clean(problem, 600)}`).join('\n'),
    table(['', 'Version'], [['Before', clean(before ?? MISSING, 40)], ['Released', clean(version ?? MISSING, 40)]]),
    ...(version && version === before ? ['Both are the same, so the good release brought nothing new. It only shows that a release works.'] : []),
    ...(good ? [good] : []),
    incidentSection(incident),
    ...others,
    `The wrong setting: ${{ yes: 'taken back, and everything is healthy', no: notRestored(left), unused: 'never used' }[restored]}. All of this took ${duration(took)} minutes.`,
    'Requests over the rate limit (429) count for no version. The failed requests come from the program in the cluster that sends them, everything else from Prometheus. '
      + `A request failed if it got a 5xx, no answer, or was lost. ${LOST}`,
    '',
  ].join('\n\n');
}
