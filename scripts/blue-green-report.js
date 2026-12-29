// Writes the report of the job "blue-green" for the page of the run in GitHub, as Markdown. scripts/blue-green.js measures.
// Only calculates, so its tests need no cluster. What nobody measured is "missing", never 0.
import { clean, count, duration, MISSING, plain, table } from './report.js';

// USD for a million tokens of Amazon Nova Lite in us-east-2, from the public price list of AWS, read on 2026-12-28.
export const PRICES = { input: 0.06, output: 0.24 };
const WIDTH = 100;
const LONGEST = 2500; // the AI writes at most 300 tokens, which are about 1200 characters

// The text of the AI, which nobody can trust. In a block of code, GitHub makes no link, picture, name or HTML of it. Only a line of ` or ~ could
// end the block, so there is none. Signs that cannot be seen go too, because they could hide or turn text around.
export function quote(text) {
  const words = plain(String(text).replace(/\p{Cf}/gu, '').replace(/[`~]/g, "'"), LONGEST).split(' ')
    .flatMap((word) => word.match(new RegExp(`.{1,${WIDTH}}`, 'gu')) ?? []);
  const lines = [];
  for (const word of words) {
    if (lines.length > 0 && lines.at(-1).length + 1 + word.length <= WIDTH) lines[lines.length - 1] += ` ${word}`;
    else lines.push(word);
  }
  return ['```text', ...lines, '```'].join('\n');
}

// In cents. undefined: at least one of the two numbers is missing.
export const costOf = ({ input, output } = {}) => (input === undefined || output === undefined ? undefined : (input * PRICES.input + output * PRICES.output) / 1e6 * 100);

// Of all versions together. undefined stays undefined.
function totalOf(numbers, group, key) {
  const known = Object.values(numbers ?? {}).map((each) => each[group][key]).filter((value) => value !== undefined);
  return known.length > 0 ? known.reduce((sum, each) => sum + each, 0) : undefined;
}

// What the AI did, in all versions together. none: it answered, but without a usable summary or cause.
export function usageOf(numbers) {
  const calls = (key) => totalOf(numbers, 'calls', key);
  const noCause = calls('no_cause'); // appears only with the first one
  const none = calls('no_summary');
  return {
    calls: { ok: calls('ok'), none: noCause === undefined ? none : noCause + (none ?? 0), failed: calls('unavailable') },
    tokens: { input: totalOf(numbers, 'tokens', 'input'), output: totalOf(numbers, 'tokens', 'output') },
  };
}

// The last rows of a table, for a report. Every number can be missing.
export function usageRows({ calls, tokens }, kind) {
  const cost = costOf(tokens);
  return [
    [`AI calls: with ${kind} / without / failed`, [calls.ok, calls.none, calls.failed].map(count).join(' / ')],
    ['Tokens: read / written', `${count(tokens.input)} / ${count(tokens.output)}`],
    ['Cost, calculated', cost === undefined ? MISSING : `${cost.toFixed(4)} cents`],
  ];
}

function section({ title, outcome, isRight, reason, answers = {}, numbers, check, isBad }, index) {
  const { answer, jobs } = check ?? {};
  const got = numbers && Object.values(numbers.answers).reduce((sum, each) => sum + each, 0);
  return [
    `## ${index + 1}. ${title}: ${outcome === 'stopped' ? 'was stopped' : outcome === 'switched' ? 'was switched' : outcome}`,
    `**${isRight ? 'As it should be' : 'Not as it should be'}.** ${clean(reason, 600)}.`,
    table(['', 'Measured'], [
      ['Answer to the check of the new version', answer ? clean([answer.status, answer.error].filter(Boolean).join(' '), 60) || MISSING : MISSING],
      ['Requests that were lost', answers.total === undefined ? `${MISSING}${answers.isRestarted ? ', because the program that counts them started again' : ''}` : `${count(answers.lost)} of ${count(answers.total)}, in ${count(answers.seconds)} seconds${answers.what ? `: ${clean(answers.what, 300)}` : ''}`],
      [`Requests that the ${isBad ? 'bad' : 'new'} version got`, got === undefined ? MISSING : `${count(got)}, of which the check made ${count(jobs)}`],
    ]),
  ].join('\n\n');
}

const SERVING = { good: 'the good version gets all requests', bad: 'the bad version gets all requests, so every real summary fails', unknown: 'nobody knows which version answers' };

// summary: { text }, { reason } if there is none, or undefined if nobody asked. numbers: of each version, as scripts/blue-green.js reads them.
// problems: why the job is red. Empty means green. serving: who answers, only if the wrong model could not be taken back.
export function blueGreenReport({ versions = {}, model, summary, releases, numbers, problems, took, restored, serving }) {
  const { version, before } = versions;
  return [
    `# Blue/green: ${problems.length === 0 ? 'green' : 'red'}`,
    problems.length === 0 ? 'The first version wrote a real summary. The good release got all requests at once, and the bad one never got any.' : problems.map((problem) => `- ${clean(problem, 600)}`).join('\n'),
    table(['incident-ai', 'Version'], [['Before', clean(before ?? MISSING, 40)], ['Released', clean(version ?? MISSING, 40)]]),
    ...(version && version === before ? ['Both are the same image, so the good release brought nothing new: only an annotation of its pods is different. It shows that a switch works, not that a new version does.'] : []),
    `## A real summary: ${summary?.text ? 'written' : MISSING}`,
    ...(summary?.text ? [`${clean(model)} wrote this about a made-up incident, asked through the gateway:`, quote(summary.text)] : [summary ? `**Not as it should be.** ${clean(summary.reason)}.` : 'Nobody asked for one.']),
    ...releases.map(section),
    '## The AI in this environment',
    table(['', 'So far'], usageRows(usageOf(numbers), 'a summary')),
    `The wrong model: ${{ yes: 'taken back, and incident-ai is healthy', no: `**perhaps still there**. When the script looked last, ${SERVING[serving]}. The workflow down ends it`, unused: 'never used' }[restored]}. All of this took ${duration(took)} minutes.`,
    'Lost are all requests of the program in the cluster that did not get the right answer: a 404 of incident-ai, because it always asks for an incident that does not exist. That costs no AI call. '
      + `What each version got comes from Prometheus. The cost is worked out from the tokens and the prices of 2026-12-28: ${PRICES.input} USD for a million tokens read, and ${PRICES.output} written.`,
    '',
  ].join('\n\n');
}
