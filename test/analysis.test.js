// Asks the real Prometheus the questions from cluster/notes-api about prepared numbers, and decides like Argo Rollouts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { imageOf, render, runLocked } from '../scripts/charts.js';
import { QUERY, readNumbers } from '../scripts/blue-green.js';
import { read, settingsFor, SETTINGS } from '../scripts/check-charts.js';

const objects = read(render('notes-api', SETTINGS));
const { metrics } = objects.find(({ kind }) => kind === 'AnalysisTemplate').spec;
const { steps } = objects.find(({ kind }) => kind === 'Rollout').spec.strategy.canary;
const [few, many] = steps.filter(({ analysis }) => analysis).map(({ analysis }) => analysis.args.find(({ name }) => name === 'at-least').value);
const prometheus = read(render('prometheus'));
const config = prometheus.find(({ kind }) => kind === 'ConfigMap').data['prometheus.yml'];

const folder = mkdtempSync(join(tmpdir(), 'platform-gitops-analysis-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const promtool = (...args) => runLocked('prometheus', { '/work': folder }, args, { entrypoint: '/bin/promtool' });

// answers: how many of each status. slow: how many of all took between half a second and 1 second, the others at most 5 milliseconds.
const copyOf = (hash, pod, answers, slow = 0) => {
  const all = Object.values(answers).reduce((sum, each) => sum + each, 0);
  const name = `pod="${pod}",pod_template_hash="${hash}"`;
  return [
    ...Object.entries(answers).map(([status, number]) => [`http_requests_total{${name},method="GET",route="/incidents",status="${status}"}`, number]),
    ...[['0.005', all - slow], ['0.5', all - slow], ['1', all], ['+Inf', all]].map(([le, number]) => [`http_request_duration_seconds_bucket{${name},method="GET",route="/incidents",le="${le}"}`, number]),
  ];
};
const old = (answers = { 200: 500 }, slow = 0) => copyOf('old', 'old-1', answers, slow);
const fresh = (answers, slow) => copyOf('new', 'new-1', answers, slow);

// expected: what Prometheus must answer to requests, errors and slowest. undefined: no answer at all.
// good: whether each one passes when 20 requests are enough.
const cases = {
  'good numbers': [[...old(), ...fresh({ 200: 52, 201: 3 })], [55, 0, 0.00475], [true, true, true]],
  'answers of the kind 4xx, which are the fault of the client': [[...old(), ...fresh({ 200: 40, 404: 20 })], [60, 0, 0.00475], [true, true, true]],
  'exactly 5 percent errors': [[...old(), ...fresh({ 200: 57, 503: 3 })], [60, 0.05, 0.00475], [true, true, true]],
  'one error more': [[...old(), ...fresh({ 200: 60, 500: 2, 503: 2 })], [64, 0.0625, 0.00475], [true, false, true]],
  'only errors, as with a wrong setting for the database': [[...old(), ...fresh({ 503: 55 })], [55, 1, 0.00475], [true, false, true]],
  'one request in ten is slow': [[...old(), ...fresh({ 200: 50 }, 5)], [50, 0, 0.75], [true, true, false]],
  'the old version has errors and is slow, the new one not': [[...old({ 503: 500 }, 500), ...fresh({ 200: 50 })], [50, 0, 0.00475], [true, true, true]],
  'the old version is good, the new one not': [[...old({ 200: 9000 }), ...fresh({ 200: 32, 503: 32 })], [64, 0.5, 0.00475], [true, false, true]],
  'two copies of the new version, one of them bad': [[...fresh({ 200: 24 }), ...copyOf('new', 'new-2', { 503: 8 })], [32, 0.25, 0.00475], [true, false, true]],
  'exactly enough requests': [[...old(), ...fresh({ 200: 20 })], [20, 0, 0.00475], [true, true, true]],
  'one request too few': [[...old(), ...fresh({ 200: 19 })], [19, 0, 0.00475], [false, true, true]],
  'enough only with those over the rate limit': [[...old(), ...fresh({ 200: 16, 429: 90 })], [16, 0, 0.00475], [false, true, true]],
  'errors between many answers of the rate limit': [[...old(), ...fresh({ 503: 24, 429: 900 })], [24, 1, 0.00475], [true, false, true]],
  'only the old version': [old(), [0, undefined, undefined], [false, undefined, undefined]],
  'nothing at all': [[], [0, undefined, undefined], [false, undefined, undefined]],
};

// Like Argo Rollouts: result is the list of values. A condition that cannot be worked out is an error, never a pass.
function decide({ successCondition }, value, atLeast) {
  const condition = successCondition.replace('{{args.at-least}}', atLeast);
  assert.match(condition, /^len\(result\) == 1 && result\[0\] [<>]= [\d.]+$/);
  return new Function('result', 'len', `return ${condition}`)(value === undefined ? [] : [value], (list) => list.length);
}

test('Prometheus gives the expected answer to every question, for every kind of numbers', () => {
  writeFileSync(join(folder, 'cases.yml'), JSON.stringify({
    evaluation_interval: '5s', fuzzy_compare: true,
    tests: Object.entries(cases).map(([name, [series, expected]]) => ({
      name, interval: '5s',
      input_series: series.map(([each, number]) => ({ series: each, values: `${number}x24` })),
      promql_expr_test: metrics.map(({ provider }, index) => ({
        expr: provider.prometheus.query.replaceAll('{{args.new-version}}', 'new'), eval_time: '2m',
        exp_samples: expected[index] === undefined ? [] : [{ labels: '{}', value: expected[index] }],
      })),
    })),
  }));
  const { status, stdout, stderr } = promtool('test', 'rules', '/work/cases.yml');
  assert.equal(status, 0, stdout + stderr);
});

test('good numbers pass; errors, slow answers, too few requests and no data do not', () => {
  for (const [name, [, answers, good]] of Object.entries(cases)) {
    // No answer is an empty list, and len(result) == 1 refuses it.
    assert.deepEqual(metrics.map((metric, index) => decide(metric, answers[index], few)), good.map((each) => each ?? false), name);
  }
  const [requests] = metrics;
  assert.deepEqual([19, 20].map((number) => decide(requests, number, few)), [false, true]);
  assert.deepEqual([99, 100].map((number) => decide(requests, number, many)), [false, true]);
  // 0 divided by 0. In Argo Rollouts too, every comparison with it is false.
  for (const metric of metrics) assert.equal(decide(metric, Number.NaN, few), false);
});

test('the question of blue-green counts each version for itself, also a pod that is gone, and never notes-api', () => {
  const pod = (hash, name) => `job="incident-ai",pod="${name}",pod_template_hash="${hash}"`;
  const requests = (labels, status, values, route = '/summaries') => ({ series: `http_requests_total{${labels},method="POST",route="${route}",status="${status}"}`, values });
  const calls = (labels, result, values) => ({ series: `ai_calls_total{${labels},result="${result}"}`, values });
  const expected = {
    old: { answers: { 200: 1, 404: 90 }, calls: { ok: 1 }, tokens: { input: 300, output: 100 } },
    bad: { answers: { 503: 1 }, calls: { unavailable: 1 }, tokens: {} },
  };
  const samples = Object.entries(expected).flatMap(([hash, { answers, calls: made, tokens }]) => [['status', answers], ['result', made], ['kind', tokens]]
    .flatMap(([label, values]) => Object.entries(values).map(([key, value]) => ({ labels: `{${label}="${key}",pod_template_hash="${hash}"}`, value }))));
  writeFileSync(join(folder, 'blue-green.yml'), JSON.stringify({ evaluation_interval: '5s', tests: [{
    interval: '5s',
    input_series: [
      // The first one is gone after 25 seconds, and the last number of it counts.
      requests(pod('old', 'one'), 404, '10+10x4 stale'), requests(pod('old', 'two'), 404, '40x60'), requests(pod('old', 'two'), 200, '1x60'), requests(pod('bad', 'three'), 503, '1x4 stale'),
      requests(pod('bad', 'three'), 404, '7x60', 'unmatched'), requests('job="notes-api",pod="four",pod_template_hash="other"', 404, '99x60'),
      calls(pod('old', 'two'), 'ok', '1x60'), calls(pod('bad', 'three'), 'unavailable', '1x4 stale'),
      { series: `ai_tokens_total{${pod('old', 'two')},kind="input"}`, values: '300x60' }, { series: `ai_tokens_total{${pod('old', 'two')},kind="output"}`, values: '100x60' },
    ],
    promql_expr_test: [{ expr: QUERY, eval_time: '4m', exp_samples: samples }],
  }] }));
  const { status, stdout, stderr } = promtool('test', 'rules', '/work/blue-green.yml');
  assert.equal(status, 0, stdout + stderr);
  // The script reads such an answer back into the same numbers.
  const result = samples.map(({ labels, value }) => ({ metric: Object.fromEntries([...labels.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, each]) => [key, each])), value: [0, String(value)] }));
  assert.deepEqual(readNumbers(JSON.stringify({ status: 'success', data: { result } })), expected);
});

test('Prometheus accepts its settings, and gives each number the version that it belongs to', () => {
  writeFileSync(join(folder, 'prometheus.yml'), config);
  const { status, stdout, stderr } = promtool('check', 'config', '--syntax-only', '/work/prometheus.yml');
  assert.equal(status, 0, stdout + stderr);
  const [{ scrape_configs: [{ relabel_configs: rules }, { job_name: other, relabel_configs: others }] }] = read(config);
  // The same for incident-ai, except for its name.
  assert.deepEqual(JSON.parse(JSON.stringify(others).replaceAll('incident-ai', 'notes-api')), rules);
  const beside = read(render('incident-ai', settingsFor('incident-ai')));
  const { template } = beside.find(({ kind }) => kind === 'Rollout').spec;
  assert.deepEqual([template.metadata.labels['app.kubernetes.io/name'], template.spec.containers[0].ports[0].name], [other, 'http']);
  assert.ok(beside.filter(({ kind }) => kind !== 'Rollout').every((each) => !JSON.stringify(each.spec?.template ?? {}).includes('"app.kubernetes.io/name":"incident-ai"')), 'not from the load program');
  // Argo Rollouts gives each pod the label rollouts-pod-template-hash. Prometheus writes _ for every other sign.
  assert.deepEqual(rules.filter((rule) => rule.target_label), [
    { source_labels: ['__meta_kubernetes_pod_name'], target_label: 'pod' },
    { source_labels: ['__meta_kubernetes_pod_label_rollouts_pod_template_hash'], target_label: 'pod_template_hash' },
  ]);
  const app = objects.find(({ kind }) => kind === 'Rollout').spec.template;
  const [name, port] = rules.filter(({ action }) => action === 'keep').map(({ regex }) => regex);
  assert.deepEqual([app.metadata.labels['app.kubernetes.io/name'], app.spec.containers[0].ports[0].name], [name, port]);
  assert.notEqual(objects.find(({ kind }) => kind === 'Deployment').spec.template.metadata.labels['app.kubernetes.io/name'], name, 'not from the load program');
});

test('the cluster runs the same Prometheus as this test', () => {
  assert.equal(prometheus.find(({ kind }) => kind === 'Deployment').spec.template.spec.containers[0].image, imageOf('prometheus'));
});
