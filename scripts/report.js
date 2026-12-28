// Writes the report of the job "releases" for the page of the run in GitHub: Markdown, with charts in Mermaid. scripts/releases.js measures.
// Only calculates, so test/report.test.js needs no cluster. What nobody measured is "missing", never 0.
import { safe } from './deploy.js';

const MISSING = 'missing';
const POINTS = 24; // more would not be readable in a chart

// A text from the cluster: like in the log, and without addresses in AWS. Then every sign that Markdown or HTML could use is made harmless.
export function clean(text, length = 300) {
  return safe(text, 20_000).replace(/arn:aws[\w-]*:\S+/g, '(an address in AWS)').replace(/[\w.*/:@-]+\.amazonaws\.com[\w.:/@-]*/g, '(an address in AWS)')
    .slice(0, length).replace(/[^\p{L}\p{N}\s.,:;()'"=/+%-]/gu, (sign) => `\\${sign}`);
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const sum = (values) => values.reduce((all, each) => all + each, 0);
export const percent = (share) => (isNumber(share) ? `${Math.round(share * 1000) / 10} %` : MISSING);
const count = (value) => (isNumber(value) ? String(value) : MISSING);
const milliseconds = (seconds) => (isNumber(seconds) ? `${Math.max(1, Math.round(seconds * 1000))} ms` : MISSING);
const duration = (time) => (isNumber(time) ? `${Math.floor(time / 60_000)}:${String(Math.floor(time / 1000) % 60).padStart(2, '0')}` : MISSING);
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');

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
export const showValue = (name, value) => (QUESTIONS[name]?.[1] ?? count)(value);
export const showLimit = (name, limit) => (isNumber(limit) ? `${QUESTIONS[name]?.[2] ?? ''} ${showValue(name, limit)}`.trim() : MISSING);

const questionTable = ({ analyses }) => table(['After', 'Question to Prometheus', 'Answer', 'Limit', 'Good'], analyses.flatMap(({ step, results }) => results.map(({ name, value, limit, phase }) => [
  isNumber(step) ? `${step} %` : MISSING, QUESTIONS[name]?.[0] ?? clean(name, 60), showValue(name, value), showLimit(name, limit), phase === 'Successful' ? 'yes' : `**no** (${clean(phase ?? MISSING, 40)})`,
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
      `Requests that failed${answers?.what ? ` ${answers.what}` : ''}: ${count(answers?.failed)} of ${count(answers?.total)}, so ${percent(answers?.share)}. The limit is ${percent(answers?.limit)}.`,
      stepTable(release),
      analyses.length > 0 ? questionTable(release) : `Questions to Prometheus: ${MISSING}. None was asked, or the cluster did not say.`,
      charts(release),
    ] : []),
  ].join('\n\n');
}

// releases: what scripts/releases.js has measured, in their order. problems: why the job is red. Empty means green.
export function report({ version, before, releases, problems, took, restored }) {
  return [
    `# Releases: ${problems.length === 0 ? 'green' : 'red'}`,
    problems.length === 0 ? 'The good release went through, and the bad one was stopped because of its numbers.' : problems.map((problem) => `- ${clean(problem, 600)}`).join('\n'),
    table(['', 'Version'], [['Before', clean(before ?? MISSING, 40)], ['Released', clean(version ?? MISSING, 40)]]),
    ...(version && version === before ? ['Both are the same, so the good release brought nothing new. It only shows that a release works.'] : []),
    ...releases.map(section),
    `The wrong setting: ${{ yes: 'taken back, and everything is healthy', no: '**still in the cluster, or nobody could check**', unused: 'never used' }[restored]}. All of this took ${duration(took)} minutes.`,
    'Requests over the rate limit (429) count for no version. The failed requests come from the program in the cluster that sends them, everything else from Prometheus.',
    '',
  ].join('\n\n');
}
