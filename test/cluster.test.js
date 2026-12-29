// The files in cluster/ themselves: where the parts of others come from, and that versions fit together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { CHARTS, imageOf, KUBERNETES } from '../scripts/charts.js';
import { readBefore, readIncidentAi, readVersion } from '../scripts/version.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));

test('every chart of others is unchanged, and says where it comes from', () => {
  const others = [];
  for (const chart of Object.keys(CHARTS)) {
    const { annotations, dependencies = [] } = parse(read(`cluster/${chart}/Chart.yaml`).toString());
    const files = existsSync(new URL(`../cluster/${chart}/charts`, import.meta.url)) ? readdirSync(new URL(`../cluster/${chart}/charts`, import.meta.url)) : [];
    assert.deepEqual(files, dependencies.map(({ name, version }) => `${name}-${version}.tgz`), chart);
    if (files.length === 0) continue;
    others.push(chart);
    assert.equal(createHash('sha256').update(read(`cluster/${chart}/charts/${files[0]}`)).digest('hex'), annotations.sha256, chart);
    assert.match(annotations.source, new RegExp(`^(https|oci)://.*${dependencies[0].version.replaceAll('.', '\\.')}`), chart);
  }
  assert.deepEqual(others, ['argo-cd', 'external-secrets', 'envoy-gateway', 'argo-rollouts']);
});

test('the certificates of the database are the ones that Amazon publishes', () => {
  // Read on 2026-12-27 from https://truststore.pki.rds.amazonaws.com/us-east-2/us-east-2-bundle.pem
  const text = read('cluster/notes-api/files/rds-us-east-2.pem').toString();
  const certificates = text.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g).map((each) => new X509Certificate(each));
  assert.deepEqual(certificates.map(({ subject, fingerprint256 }) => [/CN=(.*)/.exec(subject)[1], fingerprint256.replaceAll(':', '').slice(0, 24)]), [
    ['Amazon RDS us-east-2 Root CA RSA2048 G1', '68996553F8C736AA4C56DE48'],
    ['Amazon RDS us-east-2 Root CA RSA4096 G1', 'E48A40EB9CE3F24D9EDE8947'],
    ['Amazon RDS us-east-2 Root CA ECC384 G1', '6A02696387' + '5A74234CC4DEAE'],
  ]);
  assert.ok(certificates.every(({ ca, validTo }) => ca && new Date(validTo) > new Date('2060-01-01')));
});

test('the version of Kubernetes is the same everywhere', () => {
  const [, version] = /resource "aws_eks_cluster"[^]*?\n {2}version\s*=\s*"([\d.]+)"/.exec(read('environment/main.tf').toString());
  assert.equal(version, KUBERNETES);
  assert.match(imageOf('kubectl'), new RegExp(`:v${KUBERNETES.replace('.', '\\.')}\\.\\d+@`));
});

test('the version of the app is a full commit id, in one place', () => {
  const text = read('cluster/notes-api/version.yaml').toString();
  assert.match(parse(text).version, /^[0-9a-f]{40}$/);
  // scripts/version.js reads it without a package, so it must understand the file like helm does.
  const chosen = text.replace(parse(text).version, 'a1'.repeat(20));
  assert.equal(readVersion(chosen), parse(chosen).version);
  const { before } = parse(text);
  assert.match(before, /^[0-9a-f]{40}$/);
  const both = chosen.replace(`before: "${before}"`, `before: "${'b2'.repeat(20)}"`);
  assert.deepEqual([readVersion(both), readBefore(both)], [parse(both).version, parse(both).before]);
  assert.ok(!('version' in parse(read('cluster/notes-api/values.yaml').toString())));
  const { version: newer, before: older } = parse(read('cluster/incident-ai/version.yaml').toString());
  assert.deepEqual(readIncidentAi(), { version: newer, before: older });
  assert.ok(!('version' in parse(read('cluster/incident-ai/values.yaml').toString())));
});
