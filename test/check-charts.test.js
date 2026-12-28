// The rules of scripts/check-charts.js. Each one must find what it is for, in the charts that we really install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mebibytes, problemsIn, read, room, schemasFrom, SETTINGS } from '../scripts/check-charts.js';
import { CHARTS, imageOf, render, runLocked } from '../scripts/charts.js';

const needSettings = ['applications', 'notes-api'];
const rendered = JSON.stringify(Object.fromEntries(Object.keys(CHARTS)
  .map((chart) => [chart, read(render(chart, needSettings.includes(chart) ? SETTINGS : {}))])));
const copy = () => JSON.parse(rendered);

// The problems after a change. change gets a function that finds an object: chart, kind and, if it matters, name.
function after(change) {
  const charts = copy();
  const find = (chart, kind, name) => {
    const found = charts[chart].find((each) => each.kind === kind && (!name || each.metadata.name === name));
    assert.ok(found, `${chart} has no ${kind} ${name}`);
    return found;
  };
  change(find, charts);
  return problemsIn(charts);
}
const container = (object) => object.spec.template.spec.containers[0];

test('our charts keep every rule', () => {
  assert.deepEqual(problemsIn(copy()), []);
});

const service = (type) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'x' }, spec: { type } });
const broken = {
  'a load balancer': [(find, charts) => charts['argo-cd'].push(service('LoadBalancer')), /Service x has the type LoadBalancer/],
  'a port on every node': [(find, charts) => charts['argo-cd'].push(service('NodePort')), /Service x has the type NodePort/],
  'a load balancer for Envoy': [(find) => { find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyService.type = 'LoadBalancer'; }, /EnvoyProxy envoy would ask for a load balancer/],
  'no word about the service of Envoy': [(find) => { delete find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyService; }, /EnvoyProxy envoy would ask/],
  'a gateway class with the settings of Envoy Gateway': [(find) => { delete find('envoy-gateway', 'GatewayClass').spec.parametersRef; }, /GatewayClass envoy does not use our EnvoyProxy/],
  'a gateway of another class': [(find) => { find('notes-api', 'Gateway').spec.gatewayClassName = 'other'; }, /Gateway notes-api has a class/],
  'a gateway with its own settings': [(find) => { find('notes-api', 'Gateway').spec.infrastructure = {}; }, /Gateway notes-api has its own settings/],
  'a disk': [(find, charts) => charts['argo-cd'].push({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'x' }, spec: {} }), /PersistentVolumeClaim x must not exist/],
  'a disk of a pod': [(find) => { find('notes-api', 'Deployment').spec.template.spec.volumes.push({ name: 'x', persistentVolumeClaim: { claimName: 'x' } }); }, /asks for a disk/],
  'a disk for each copy': [(find) => { find('argo-cd', 'StatefulSet').spec.volumeClaimTemplates = [{}]; }, /asks for a disk/],

  'a quota with room for one load balancer': [(find) => { find('base', 'ResourceQuota').spec.hard['services.loadbalancers'] = '1'; }, /argocd has no quota/],
  'a namespace without a quota': [(find, charts) => { charts.base = charts.base.filter(({ kind, metadata }) => kind !== 'ResourceQuota' || metadata.namespace !== 'notes-api'); }, /notes-api has no quota/],
  'something in another namespace': [(find) => { find('envoy-gateway', 'EnvoyProxy').metadata.namespace = 'kube-system'; }, /EnvoyProxy envoy is in kube-system/],

  'an image without a digest': [(find) => { container(find('external-secrets', 'Deployment')).image = 'ghcr.io/x/y:v1'; }, /uses ghcr.io\/x\/y:v1/],
  'our image without a full commit id': [(find) => { container(find('notes-api', 'Deployment')).image = 'REGISTRY/notes-api:main'; }, /uses REGISTRY\/notes-api:main/],
  latest: [(find) => { container(find('notes-api', 'Job')).image = 'REGISTRY/notes-api:latest'; }, /uses "latest"/],

  'a password in git': [(find, charts) => charts['notes-api'].push({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'x' }, stringData: { a: 'b' } }), /Secret x contains data/],
  'the address of the database in the open': [(find) => { container(find('notes-api', 'Deployment')).env[0] = { name: 'DATABASE_URL', value: 'x' }; }, /has a password in its settings/],
  'an account number': [(find) => { container(find('notes-api', 'Deployment')).image = `${'1234'.repeat(3)}.dkr.ecr.us-east-2.amazonaws.com/x`; }, /something like an account number/],
  'an AWS key': [(find) => { find('base', 'Namespace').metadata.labels = { a: `${'AKIA'}${'ABCD'.repeat(4)}` }; }, /contains an AWS key/],

  'root in our pod': [(find) => { delete find('notes-api', 'Deployment').spec.template.spec.securityContext; }, /can run as root/],
  'root in one container': [(find) => { container(find('notes-api', 'Job')).securityContext.runAsUser = 0; }, /has too many rights/],
  'a writable container': [(find) => { container(find('notes-api', 'Deployment')).securityContext.readOnlyRootFilesystem = false; }, /has too many rights/],
  'access to Kubernetes': [(find) => { find('notes-api', 'Job').spec.template.spec.automountServiceAccountToken = true; }, /can reach Kubernetes/],
  'a container of others without a limit': [(find) => { delete container(find('argo-cd', 'StatefulSet')).resources.limits; }, /has no limit/],
  'our container without a limit for the processor': [(find) => { delete container(find('notes-api', 'Job')).resources.limits.cpu; }, /has no limit for the processor/],

  'migrations after the app': [(find) => { find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/sync-wave'] = '1'; }, /Deployment notes-api,Service notes-api is missing or comes too early/],
  'migrations at the same time as the password': [(find) => { find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/sync-wave'] = '-2'; }, /Job migrations is missing or comes too early/],
  'migrations that Argo CD does not wait for': [(find) => { delete find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/hook']; }, /no step of the release/],
  'migrations that only run once': [(find) => { delete find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/hook-delete-policy']; }, /no step of the release/],
  'migrations of another version': [(find) => { container(find('notes-api', 'Job')).image = `REGISTRY/notes-api:${'1'.repeat(40)}`; }, /belong to another version/],
  'migrations without a time limit': [(find) => { delete find('notes-api', 'Job').spec.activeDeadlineSeconds; }, /could try for too long/],
  'one limit for all clients': [(find) => { container(find('notes-api', 'Deployment')).env.pop(); }, /settings of the app are wrong/],

  'a database that is not checked': [(find) => { const { data } = find('notes-api', 'ExternalSecret').spec.target.template; data.url = data.url.replace('verify-full', 'require'); }, /address of the database is wrong/],
  'a password that is not encoded': [(find) => { const { data } = find('notes-api', 'ExternalSecret').spec.target.template; data.url = data.url.replace(' | urlquery', ''); }, /address of the database is wrong/],
  'no certificate': [(find) => { container(find('notes-api', 'Job')).volumeMounts = []; }, /cannot read the certificate/],

  'a route for everything': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches[0].path.value = '/'; }, /exactly one route/],
  'a second route': [(find, charts) => { charts['envoy-gateway'].push(structuredClone(find('notes-api', 'HTTPRoute'))); }, /exactly one route/],

  'a kind that is not allowed': [(find, charts) => charts['external-secrets'].push({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'x' }, spec: { containers: [] } }), /but the charts contain .*\/Pod/],
  'more kinds than needed': [(find) => { find('applications', 'AppProject').spec.namespaceResourceWhitelist.push({ group: '', kind: 'Secret' }); }, /namespaceResourceWhitelist has .*\/Secret/],
  'every kind': [(find) => { find('applications', 'AppProject').spec.clusterResourceWhitelist = [{ group: '*', kind: '*' }]; }, /clusterResourceWhitelist has \*\/\*/],
  'another repository': [(find) => { find('applications', 'AppProject').spec.sourceRepos.push('*'); }, /another repository/],
  'every namespace': [(find) => { find('applications', 'AppProject').spec.destinations[0].namespace = '*'; }, /another place/],
  'another branch': [(find) => { find('applications', 'Application', 'notes-api').spec.source.targetRevision = 'HEAD'; }, /notes-api installs something else/],
  'the project that may do everything': [(find) => { find('applications', 'Application', 'envoy-gateway').spec.project = 'default'; }, /envoy-gateway installs something else/],

  'readers of secrets': [(find) => { find('base', 'ClusterRole').rules[0].resources.push('secrets'); }, /rights of the readers/],
  'readers of everything': [(find) => { find('base', 'ClusterRole').rules[2].resources = ['*']; }, /rights of the readers/],
  'readers that may change something': [(find) => { find('base', 'ClusterRole').rules[0].verbs.push('delete'); }, /rights of the readers/],
  'readers with the role of an administrator': [(find) => { find('base', 'ClusterRoleBinding').roleRef.name = 'cluster-admin'; }, /ClusterRoleBinding notes-api-readers gives rights/],
  'rights for the readers from another chart': [(find) => { find('argo-cd', 'ClusterRoleBinding').subjects.push({ kind: 'Group', name: 'notes-api-readers' }); }, /gives rights to Group notes-api-readers/],
  'rights for everybody': [(find) => { find('argo-cd', 'RoleBinding').subjects.push({ kind: 'Group', name: 'system:authenticated' }); }, /gives rights to Group system:authenticated/],

  'too much memory': [(find) => { container(find('argo-cd', 'StatefulSet')).resources.limits.memory = '3Gi'; }, /all limits together/],
  'too many pods': [(find) => { find('notes-api', 'Deployment').spec.replicas = 12; }, /pods, and there must be room/],
};
for (const [name, [change, expected]] of Object.entries(broken)) {
  test(`the check finds ${name}`, () => {
    const problems = after(change);
    assert.ok(problems.some((problem) => expected.test(problem)), `found only: ${problems}`);
  });
}

test('the sum counts the system, every limit, and one more copy during a release', () => {
  const { pods, memory } = room(copy());
  assert.equal(pods, 20);
  assert.ok(memory > 4000 && memory < 6000, `${memory}`);
  const { pods: more, memory: moreMemory } = room({ ...copy(), base: [{ kind: 'Deployment', metadata: {}, spec: { replicas: 2, template: { spec: {
    initContainers: [{ resources: { limits: { memory: '1Gi' } } }],
    containers: [{ resources: { limits: { memory: '100Mi' } } }, { resources: { limits: { memory: '200Mi' } } }],
  } } } }] });
  assert.deepEqual([more - pods, moreMemory - memory], [3, 3 * 1024]);
  assert.ok(Number.isNaN(mebibytes(undefined)) && Number.isNaN(mebibytes('100M')));
});

test('the form of our own kinds refuses unknown fields, wrong values and missing fields', () => {
  const definition = { kind: 'CustomResourceDefinition', spec: { group: 'example.org', names: { kind: 'Thing' }, versions: [{ name: 'v1', schema: { openAPIV3Schema: {
    type: 'object', properties: { spec: { type: 'object', required: ['a'], properties: {
      a: { type: 'string', description: 'text' }, port: { 'x-kubernetes-int-or-string': true, anyOf: [{ type: 'integer' }, { type: 'string' }] },
      free: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true }, description: { type: 'string' },
    } } },
  } } }] } };
  const { 'thing-example-v1.json': schema } = schemasFrom([definition]);
  assert.equal(schema.properties.spec.additionalProperties, false);
  assert.equal(schema.properties.spec.properties.free.additionalProperties, undefined);
  assert.deepEqual(schema.properties.spec.properties.description, { type: 'string' }, 'a field with the name description stays');
});

test('the tools run without network, rights or a password, and without them the check stops', () => {
  let call;
  const run = (command, args, options) => { call = { command, args, options }; return { status: 0, stdout: 'x', stderr: '' }; };
  assert.equal(render('notes-api', { registry: 'a,b' }, [], run), 'x');
  const line = [call.command, ...call.args].join(' ');
  assert.match(line, /^docker run --rm --init --interactive --network none --read-only .*--cap-drop ALL --security-opt no-new-privileges/);
  assert.match(line, /dst=\/cluster,readonly .*alpine\/helm:[\d.]+@sha256:[0-9a-f]{64} template notes-api \/cluster\/notes-api --namespace notes-api --kube-version 1\.36 /);
  assert.match(line, / --values \/cluster\/notes-api\/version\.yaml --set-literal registry=a,b$/);
  assert.doesNotMatch(line, /docker\.sock|--privileged|AWS_/);
  assert.throws(() => runLocked('helm', {}, [], { run: () => ({ error: new Error('no docker') }) }), /helm did not run: no docker/);
  assert.throws(() => render('base', {}, [], () => ({ status: 1, stdout: '', stderr: 'broken' })), /could not render base: broken/);
  assert.throws(() => imageOf('other'), /other is not pinned/);
});
