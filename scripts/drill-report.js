// Writes the report of the workflow "drills" for the page of the run in GitHub: Markdown, with one chart in Mermaid. scripts/drills.js measures.
// Two questions stay apart in it: did the app survive, and was the cause right that incident-ai suggested? Only calculates, so test/drill-report.test.js needs no cluster. What nobody measured is "missing", never 0.
import { quote, usageRows } from './blue-green-report.js';
import { MODEL } from './check-charts.js';
import { clean, count, duration, LOST, MISSING, percent, showLost, table } from './report.js';

const POINTS = 24; // more would not be readable in a chart
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const seconds = (time) => (isNumber(time) ? `${Math.round(time / 1000)} seconds` : MISSING);
const atMost = (time, none) => (isNumber(time) ? `at most ${seconds(time)}` : none);
const clock = (time) => (isNumber(time) ? `${new Date(time).toISOString().slice(11, 19)} UTC` : MISSING);

const timeOf = (time) => clock(typeof time === 'string' ? Date.parse(time) : undefined);

// The incident that scripts/drill-incident.js has recorded, and what the AI made of it. Its texts are quoted, because nobody can trust them.
function incidentSection({ incident }) {
  if (!incident) return ['### No incident', 'Nothing was broken, or nobody knows whether something was, or the environment was being removed.'];
  const { real, state, verdict, suggested, reason, missing, why, timeline, summary, problems } = incident;
  return [
    `### The cause: ${verdict}`,
    ...(problems.length > 0 ? [problems.map((problem) => `- ${clean(problem, 700)}`).join('\n')] : []),
    table(['', 'Cause'], [['Suggested by the AI', suggested ?? MISSING], ['Real', real]]),
    ...(suggested ? [
      'Its reason:', quote(reason),
      missing.length > 0 ? `What it could not see: ${clean(missing.join('; '), 900)}.` : 'It could see everything that it asks for.',
      ...(why ? [`Why, from the log of incident-ai: ${clean(why, 900)}.`] : []),
    ] : []),
    `### The incident: ${state ?? 'not recorded'}`,
    ...(timeline.length > 0 ? [table(['At', 'Timeline'], timeline.map(({ at, text }) => [timeOf(at), clean(text, 700)]))] : []),
    `### Its summary by the AI${summary ? '' : `: ${MISSING}`}`,
    ...(summary ? [quote(summary)] : []),
  ];
}

function section(drill, index) {
  const { title, outcome, isRight, reason, what, at, proof, requests, failed, lost, failing, atLeast, missing, repair, limits } = drill;
  const lines = [`## ${index + 1}. ${title}: ${outcome}`, `**${isRight ? 'As it should be' : 'Not as it should be'}.** ${clean(reason ?? MISSING, 900)}`];
  if (at === undefined) return lines.join('\n\n');
  const isPart = missing > 0 && atLeast > 0;
  return [
    ...lines,
    table(['', 'Measured', 'Limit'], [
      ['What was broken', clean(what, 500), ''],
      ['When', clock(at), ''],
      ['How we know that it happened', clean(proof ?? MISSING, 300), ''],
      ['Requests that failed', isNumber(failed) ? `${failed} of ${count(requests)}${showLost(lost)}` : MISSING, ''],
      ['Requests failed for', isPart ? `at least ${seconds(atLeast)}, the rest is ${MISSING}` : seconds(failing), atMost(limits.failing, 'none')],
      ['Everything was healthy again after', seconds(repair), atMost(limits.repair, 'no goal')],
    ]),
    ...(missing > 0 ? [`${missing} steps of 5 seconds have no numbers.`] : []),
    ...incidentSection(drill),
  ].join('\n\n');
}

// One line for all drills. A step without numbers leaves no point, and the text says how many there are.
function chart(drills) {
  const points = drills.flatMap(({ startedAt, steps = [] }) => (isNumber(startedAt) ? steps.map(({ at, total, failed }) => ({ at: startedAt + at, share: total > 0 ? failed / total : undefined })) : []));
  const known = points.filter(({ share }) => isNumber(share));
  if (known.length === 0) return `Share of failed requests: ${MISSING}.`;
  // Several steps become one point, with the worst of them, so that a short failure stays visible.
  const size = Math.ceil(known.length / POINTS);
  const shown = Array.from({ length: Math.ceil(known.length / size) }, (_, index) => known.slice(index * size, (index + 1) * size))
    .map((group) => ({ at: group[0].at, share: Math.max(...group.map(({ share }) => share)) }));
  const lost = points.length - known.length;
  return [
    [
      '```mermaid', 'xychart-beta', '  title "Share of failed requests"', `  x-axis "minutes since the start" [${shown.map(({ at }) => `"${duration(at)}"`).join(', ')}]`,
      '  y-axis "percent" 0 --> 100', `  line [${shown.map(({ share }) => Math.round(share * 1000) / 10).join(', ')}]`, '```',
    ].join('\n'),
    `Only the time of the drills, not between them.${size > 1 ? ` Each point is the worst of ${size} steps of 5 seconds.` : ''} The highest share was ${percent(Math.max(...known.map(({ share }) => share)))}.`,
    ...(lost > 0 ? [`${lost} of ${points.length} steps are missing, so the chart leaves them out.`] : []),
  ].join('\n\n');
}

// The first lines: one answer to each question.
function answers(drills) {
  const all = drills.length;
  const survived = drills.filter(({ isRight }) => isRight).length;
  const number = (verdict) => drills.filter(({ incident }) => (incident?.verdict ?? 'not asked') === verdict).length;
  const [right, wrong, silent, unasked] = ['right', 'wrong', 'no answer', 'not asked'].map(number);
  return [
    `**Did the app survive?** ${survived === all ? 'Yes. All three failures really happened, and everything stayed within the limits.' : `Not shown for all: ${survived} of ${all} failures happened and stayed within their limits.`}`,
    `**Was the cause right?** ${right === all ? 'Yes. incident-ai suggested the real cause for all three, without being told what was broken.'
      : `${wrong > 0 ? 'No' : 'Not known for all'}: ${right} right, ${wrong} wrong, ${silent} without an answer, ${unasked} not asked.`}`,
  ];
}

// drills: what scripts/drills.js has measured, in their order. problems: why the job is red. Empty means green. notes: what had no time.
// used: the AI calls and tokens of this run, as usageOf() gives them.
export function drillReport({ drills, problems, notes = [], used = { calls: {}, tokens: {} }, took }) {
  return [
    `# Drills: ${problems.length === 0 ? 'green' : 'red'}`,
    ...answers(drills),
    ...(problems.length > 0 ? [problems.map((problem) => `- ${clean(problem, 900)}`).join('\n')] : []),
    ...(notes.length > 0 ? [`Said before the first drill: ${notes.map((note) => clean(note)).join('. ')}.`] : []),
    table(['Drill', 'Result', 'Requests failed for', 'Repaired after', 'Suggested cause', 'Real cause'],
      drills.map(({ title, outcome, failing, repair, incident }) => [title, outcome, seconds(failing), seconds(repair), incident?.suggested ?? incident?.verdict ?? 'not asked', incident?.real ?? '-'])),
    chart(drills),
    ...drills.map(section),
    '## The AI in these drills',
    table(['', MODEL], usageRows(used, 'an answer')),
    `All of this took ${duration(took)} minutes.`,
    `A request failed if it got a 5xx, no answer, or was lost. ${LOST} `
      + '"Requests failed for" is the sum of all steps of 5 seconds in which at least one request failed, from the failure until 10 seconds after everything was healthy again. '
      + 'It comes from one program in the cluster that keeps its connections open. A new client could notice more, above all after the loss of a node. The repair time is only exact to about 10 seconds.',
    'The incident says only what clients noticed. The real cause was added after the answer of the AI. The AI calls and tokens come from Prometheus, and are missing if that was on the machine that was ended. '
      + 'The cost is worked out from the tokens and the public price, not taken from a bill.',
    '',
  ].join('\n\n');
}
