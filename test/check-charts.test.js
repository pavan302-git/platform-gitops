// The rules of scripts/check-charts.js. Each one must find what it is for, in the charts that we really install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mebibytes, problemsIn, read, room, schemasFrom, settingsFor } from '../scripts/check-charts.js';
import { CHARTS, imageOf, render, runLocked } from '../scripts/charts.js';

const rendered = JSON.stringify(Object.fromEntries(Object.keys(CHARTS)
  .map((chart) => [chart, read(render(chart, settingsFor(chart)))])));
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
function without(object, setting) {
  const index = object.env.findIndex(({ name }) => name === setting);
  assert.ok(index >= 0, setting);
  object.env.splice(index, 1);
}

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
  'a disk of a pod': [(find) => { find('notes-api', 'Rollout').spec.template.spec.volumes.push({ name: 'x', persistentVolumeClaim: { claimName: 'x' } }); }, /asks for a disk/],
  'a disk for each copy': [(find) => { find('argo-cd', 'StatefulSet').spec.volumeClaimTemplates = [{}]; }, /asks for a disk/],

  'a quota with room for one load balancer': [(find) => { find('base', 'ResourceQuota').spec.hard['services.loadbalancers'] = '1'; }, /argocd has no quota/],
  'a namespace without a quota': [(find, charts) => { charts.base = charts.base.filter(({ kind, metadata }) => kind !== 'ResourceQuota' || metadata.namespace !== 'notes-api'); }, /notes-api has no quota/],
  'something in another namespace': [(find) => { find('envoy-gateway', 'EnvoyProxy').metadata.namespace = 'kube-system'; }, /EnvoyProxy envoy is in kube-system/],

  'an image without a digest': [(find) => { container(find('external-secrets', 'Deployment')).image = 'ghcr.io/x/y:v1'; }, /uses ghcr.io\/x\/y:v1/],
  'our image without a full commit id': [(find) => { container(find('notes-api', 'Rollout')).image = 'REGISTRY/notes-api:main'; }, /uses REGISTRY\/notes-api:main/],
  latest: [(find) => { container(find('notes-api', 'Job')).image = 'REGISTRY/notes-api:latest'; }, /uses "latest"/],

  'a password in git': [(find, charts) => charts['notes-api'].push({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'x' }, stringData: { a: 'b' } }), /Secret x contains data/],
  'the address of the database in the open': [(find) => { container(find('notes-api', 'Rollout')).env[0] = { name: 'DATABASE_URL', value: 'x' }; }, /has a password in its settings/],
  'an account number': [(find) => { container(find('notes-api', 'Rollout')).image = `${'1234'.repeat(3)}.dkr.ecr.us-east-2.amazonaws.com/x`; }, /something like an account number/],
  'an AWS key': [(find) => { find('base', 'Namespace').metadata.labels = { a: `${'AKIA'}${'ABCD'.repeat(4)}` }; }, /contains an AWS key/],

  'root in our pod': [(find) => { delete find('notes-api', 'Rollout').spec.template.spec.securityContext; }, /can run as root/],
  'root in one container': [(find) => { container(find('notes-api', 'Job')).securityContext.runAsUser = 0; }, /has too many rights/],
  'a writable container': [(find) => { container(find('notes-api', 'Rollout')).securityContext.readOnlyRootFilesystem = false; }, /has too many rights/],
  'access to Kubernetes': [(find) => { find('notes-api', 'Job').spec.template.spec.automountServiceAccountToken = true; }, /can reach Kubernetes/],
  'a container of others without a limit': [(find) => { delete container(find('argo-cd', 'StatefulSet')).resources.limits; }, /has no limit/],
  'our container without a limit for the processor': [(find) => { delete container(find('notes-api', 'Job')).resources.limits.cpu; }, /has no limit for the processor/],

  'migrations after the app': [(find) => { find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/sync-wave'] = '3'; }, /Service notes-api,.* is missing or comes too early/],
  'migrations at the same time as the password': [(find) => { find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/sync-wave'] = '-2'; }, /Job migrations is missing or comes too early/],
  'migrations that Argo CD does not wait for': [(find) => { delete find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/hook']; }, /no step of the release/],
  'migrations that only run once': [(find) => { delete find('notes-api', 'Job').metadata.annotations['argocd.argoproj.io/hook-delete-policy']; }, /no step of the release/],
  'migrations of another version': [(find) => { container(find('notes-api', 'Job')).image = `REGISTRY/notes-api:${'1'.repeat(40)}`; }, /belong to another version/],
  'migrations without a time limit': [(find) => { delete find('notes-api', 'Job').spec.activeDeadlineSeconds; }, /could try for too long/],
  'one limit for all clients': [(find) => without(container(find('notes-api', 'Rollout')), 'TRUSTED_PROXY_HOPS'), /settings of the app are wrong/],
  'a limit that is too low for the load program': [(find) => without(container(find('notes-api', 'Rollout')), 'RATE_LIMIT_MAX'), /settings of the app are wrong/],

  'a database that is not checked': [(find) => { const { data } = find('notes-api', 'ExternalSecret').spec.target.template; data.url = data.url.replace('verify-full', 'require'); }, /address of the database is wrong/],
  'an app before the services that a release needs': [(find) => { find('notes-api', 'Rollout').metadata.annotations['argocd.argoproj.io/sync-wave'] = '0'; }, /Rollout notes-api,Deployment load is missing or comes too early/],
  'an analysis that comes with the app': [(find) => { find('notes-api', 'AnalysisTemplate').metadata.annotations['argocd.argoproj.io/sync-wave'] = '2'; }, /AnalysisTemplate new-version,ConfigMap load is missing/],

  'the wrong setting for the database in git': [(find) => { container(find('notes-api', 'Rollout')).env.push({ name: 'PGOPTIONS', value: '-c search_path=x' }); }, /Rollout notes-api has a setting that belongs only into a running cluster/],
  'the wrong setting in the application of Argo CD': [(find) => { find('applications', 'Application', 'notes-api').spec.source.helm.valuesObject.databaseOptions = 'x'; }, /Application notes-api has a setting that belongs only/],
  'a version in the application of Argo CD': [(find) => { find('applications', 'Application', 'notes-api').spec.source.helm.valuesObject.version = 'x'; }, /Application notes-api has a setting that belongs only/],
  'the name of a release in git': [(find) => { find('notes-api', 'Rollout').spec.template.metadata.annotations = { release: 'x' }; }, /Rollout notes-api has a setting that belongs only/],

  'a release that starts with more': [(find) => { find('notes-api', 'Rollout').spec.strategy.canary.steps[0].setWeight = 20; }, /steps of a release are different/],
  'a release that asks nobody at 50 percent': [(find) => { find('notes-api', 'Rollout').spec.strategy.canary.steps.splice(5, 1); }, /steps of a release are different/],
  'a new version that never gets ready': [(find) => { delete find('notes-api', 'Rollout').spec.progressDeadlineAbort; }, /never gets ready/],
  'a question without a condition': [(find) => { delete find('notes-api', 'AnalysisTemplate').spec.metrics[0].successCondition; }, /question to Prometheus is missing/],
  'a question with a second condition': [(find) => { find('notes-api', 'AnalysisTemplate').spec.metrics[1].failureCondition = 'result[0] > 0.9'; }, /question to Prometheus is missing/],
  'a question about both versions together': [(find) => { find('notes-api', 'AnalysisTemplate').spec.metrics[1].provider.prometheus.query = 'sum(x)'; }, /question to Prometheus is missing/],
  'a question less': [(find) => { find('notes-api', 'AnalysisTemplate').spec.metrics.pop(); }, /question to Prometheus is missing/],
  'a load program that knows the database': [(find) => { container(find('notes-api', 'Deployment', 'load')).env.push({ name: 'X', value: 'y' }); }, /load program has other settings/],
  'two load programs': [(find) => { find('notes-api', 'Deployment', 'load').spec.replicas = 2; }, /load program has other settings/],
  'a Prometheus that may read more': [(find) => { find('prometheus', 'Role').rules[0].resources.push('secrets'); }, /prometheus: it has other rights/],
  'a Prometheus that sees every namespace': [(find) => { find('prometheus', 'Role').metadata.namespace = 'argocd'; }, /prometheus: it has other rights/],
  'a Prometheus that collects from everywhere': [(find) => { const { data } = find('prometheus', 'ConfigMap'); data['prometheus.yml'] = data['prometheus.yml'].replace('[notes-api]', '[]'); }, /collects from somewhere else/],
  'a Prometheus with a disk': [(find) => { find('prometheus', 'Deployment').spec.template.spec.volumes.push({ name: 'x', persistentVolumeClaim: { claimName: 'x' } }); }, /prometheus: Deployment prometheus asks for a disk/],
  'a Prometheus whose data alone reaches its limit': [(find) => { container(find('prometheus', 'Deployment')).resources.limits['ephemeral-storage'] = '1Gi'; }, /prometheus: its data can reach the limit/],
  'a Prometheus without a limit for storage': [(find) => { delete container(find('prometheus', 'Deployment')).resources.limits['ephemeral-storage']; }, /prometheus: its data can reach the limit/],
  'a Prometheus whose data has no limit': [(find) => { delete find('prometheus', 'Deployment').spec.template.spec.volumes.find(({ emptyDir }) => emptyDir).emptyDir.sizeLimit; }, /prometheus: its data can reach the limit/],
  'a plugin that nobody compares': [(find) => { const { data } = find('argo-rollouts', 'ConfigMap', 'argo-rollouts-config'); data.trafficRouterPlugins = data.trafficRouterPlugins.replace(/sha256: .*/, ''); }, /plugin comes from somewhere else/],
  'a plugin from another place': [(find) => { const { data } = find('argo-rollouts', 'ConfigMap', 'argo-rollouts-config'); data.trafficRouterPlugins = data.trafficRouterPlugins.replace('github.com', 'example.org'); }, /plugin comes from somewhere else/],
  'Argo Rollouts that reads every secret': [(find) => { find('argo-rollouts', 'ClusterRole').rules.push({ apiGroups: [''], resources: ['secrets'], verbs: ['get'] }); }, /argo-rollouts: it can read secrets outside its own namespace/],
  'Argo Rollouts that reads everything': [(find) => { find('argo-rollouts', 'ClusterRole').rules.push({ apiGroups: ['*'], resources: ['*'], verbs: ['get'] }); }, /argo-rollouts: it can read secrets/],
  'Argo Rollouts that reads the secrets of the app': [(find) => { find('argo-rollouts', 'Role').metadata.namespace = 'notes-api'; }, /argo-rollouts: it can read secrets/],
  'weights that Argo CD sets back': [(find) => { find('applications', 'Application', 'notes-api').spec.ignoreDifferences.shift(); }, /notes-api installs something else/],
  'weights that are only not shown': [(find) => { find('applications', 'Application', 'notes-api').spec.syncPolicy.syncOptions.pop(); }, /notes-api installs something else/],
  'differences that nobody would see': [(find) => { find('applications', 'Application', 'prometheus').spec.ignoreDifferences = []; }, /prometheus installs something else/],

  'a password that is not encoded': [(find) => { const { data } = find('notes-api', 'ExternalSecret').spec.target.template; data.url = data.url.replace(' | urlquery', ''); }, /address of the database is wrong/],
  'no certificate': [(find) => { container(find('notes-api', 'Job')).volumeMounts = []; }, /cannot read the certificate/],

  'only one copy of the gateway': [(find) => { find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyDeployment.replicas = 1; }, /not have two copies on different nodes/],
  'two copies of the gateway that may share a node': [(find) => { delete find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyDeployment.pod; }, /not have two copies on different nodes/],
  'copies of the gateway that are only preferred apart': [(find) => {
    const { podAntiAffinity: rule } = find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyDeployment.pod.affinity;
    rule.preferredDuringSchedulingIgnoredDuringExecution = [{ weight: 100, podAffinityTerm: rule.requiredDuringSchedulingIgnoredDuringExecution[0] }];
    delete rule.requiredDuringSchedulingIgnoredDuringExecution;
  }, /not have two copies on different nodes/],
  'as many copies of the gateway as nodes': [(find) => { find('envoy-gateway', 'EnvoyProxy').spec.provider.kubernetes.envoyDeployment.replicas = 3; }, /not have two copies on different nodes/],
  'old copies of the app that count for the new version': [(find) => { delete find('notes-api', 'Rollout').spec.template.spec.topologySpreadConstraints[0].matchLabelKeys; }, /not spread over the nodes/],
  'a gateway that hides the errors of a bad version': [(find) => { find('notes-api', 'BackendTrafficPolicy').spec.healthCheck.passive = { consecutive5XxErrors: 5 }; }, /treats the copies of the app in another way/],
  'a gateway that could store an incident twice': [(find) => { find('notes-api', 'BackendTrafficPolicy').spec.retry.retryOn.triggers.push('reset'); }, /treats the copies of the app in another way/],
  'a gateway that keeps idle connections longer than the app': [(find) => { delete find('notes-api', 'BackendTrafficPolicy').spec.timeout.http; }, /notes-api: the gateway treats the copies of the app in another way/],
  'a gateway that keeps idle connections longer than incident-ai': [(find) => { find('incident-ai', 'BackendTrafficPolicy').spec.timeout.http.connectionIdleTimeout = '6s'; }, /incident-ai: the gateway treats the copies of the app in another way/],
  'a gateway that asks nobody': [(find, charts) => { charts['notes-api'] = charts['notes-api'].filter(({ kind }) => kind !== 'BackendTrafficPolicy'); }, /treats the copies of the app in another way/],

  'a route for everything': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches[0].path.value = '/'; }, /exactly one route/],
  'a route without /incidents': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches.pop(); }, /exactly one route/],
  'a route for /notes too': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches.unshift({ path: { type: 'PathPrefix', value: '/notes' } }); }, /exactly one route/],
  'a route for /metrics too': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches.push({ path: { type: 'PathPrefix', value: '/metrics' } }); }, /exactly one route/],
  'a route for everything that begins like /incidents': [(find) => { find('notes-api', 'HTTPRoute').spec.rules[0].matches[0].path = { type: 'RegularExpression', value: '/incidents.*' }; }, /exactly one route/],
  'a second rule, whose shares could differ': [(find) => { const { rules } = find('notes-api', 'HTTPRoute').spec; rules.push(structuredClone(rules[0])); }, /exactly one route, with one rule/],
  'a second route': [(find, charts) => { charts['envoy-gateway'].push(structuredClone(find('notes-api', 'HTTPRoute'))); }, /exactly one route/],

  'a kind that is not allowed': [(find, charts) => charts['external-secrets'].push({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'x' }, spec: { containers: [] } }), /but the charts contain .*\/Pod/],
  'more kinds than needed': [(find) => { find('applications', 'AppProject').spec.namespaceResourceWhitelist.push({ group: '', kind: 'Secret' }); }, /namespaceResourceWhitelist has .*\/Secret/],
  'every kind': [(find) => { find('applications', 'AppProject').spec.clusterResourceWhitelist = [{ group: '*', kind: '*' }]; }, /clusterResourceWhitelist has \*\/\*/],
  'another repository': [(find) => { find('applications', 'AppProject').spec.sourceRepos.push('*'); }, /another repository/],
  'every namespace': [(find) => { find('applications', 'AppProject').spec.destinations[0].namespace = '*'; }, /another place/],
  'another branch': [(find) => { find('applications', 'Application', 'notes-api').spec.source.targetRevision = 'HEAD'; }, /notes-api installs something else/],
  'the project that may do everything': [(find) => { find('applications', 'Application', 'envoy-gateway').spec.project = 'default'; }, /envoy-gateway installs something else/],

  'readers of secrets': [(find) => { find('base', 'ClusterRole', 'notes-api-readers').rules[0].resources.push('secrets'); }, /rights of the readers/],
  'readers of everything': [(find) => { find('base', 'ClusterRole', 'notes-api-readers').rules[2].resources = ['*']; }, /rights of the readers/],
  'readers that may change something': [(find) => { find('base', 'ClusterRole', 'notes-api-readers').rules[0].verbs.push('delete'); }, /rights of the readers/],
  'readers with the role of an administrator': [(find) => { find('base', 'ClusterRoleBinding', 'notes-api-readers').roleRef.name = 'cluster-admin'; }, /ClusterRoleBinding notes-api-readers gives rights/],
  'rights for the readers from another chart': [(find) => { find('argo-cd', 'ClusterRoleBinding').subjects.push({ kind: 'Group', name: 'notes-api-readers' }); }, /gives rights to Group notes-api-readers/],
  'rights for everybody': [(find) => { find('argo-cd', 'RoleBinding').subjects.push({ kind: 'Group', name: 'system:authenticated' }); }, /gives rights to Group system:authenticated/],

  'the pretend AI': [(find) => { container(find('incident-ai', 'Rollout')).env[0].value = 'pretend'; }, /AI is pretend: only "bedrock" is the real one/],
  'no word about the AI': [(find) => without(container(find('incident-ai', 'Rollout')), 'AI'), /AI is undefined/],
  'a model that may answer from other regions': [(find) => { container(find('incident-ai', 'Rollout')).env[1].value = 'us.amazon.nova-lite-v1:0'; }, /us\.amazon\.nova-lite-v1:0 may answer from other regions/],
  'a model that may answer from the whole world': [(find) => { container(find('incident-ai', 'Rollout')).env[1].value = 'global.amazon.nova-2-lite-v1:0'; }, /may answer from other regions/],
  'another model': [(find) => { container(find('incident-ai', 'Rollout')).env[1].value = 'amazon.no-such-model-v1:0'; }, /the model is not amazon\.nova-lite-v1:0/],
  'another region for the AI': [(find) => { container(find('incident-ai', 'Rollout')).env[2].value = 'us-east-1'; }, /settings of the service are wrong/],
  'another program with the account for the AI': [(find) => { find('incident-ai', 'Deployment', 'load').spec.template.spec.serviceAccountName = 'incident-ai'; }, /not only the service uses the account/],
  'an investigator that asks another Prometheus': [(find) => { container(find('incident-ai', 'Rollout')).env[4].value = 'http://prometheus.other:9090'; }, /settings of the service are wrong/],
  'a Prometheus at another port': [(find) => { find('prometheus', 'Service').spec.ports[0].port = 80; }, /settings of the service are wrong/],
  'an investigator without Kubernetes': [(find) => without(container(find('incident-ai', 'Rollout')), 'KUBERNETES_URL'), /settings of the service are wrong/],
  'a service without its token, which would not start': [(find) => { find('incident-ai', 'Rollout').spec.template.spec.automountServiceAccountToken = false; }, /Rollout incident-ai, incident-ai: can reach Kubernetes or the node/],
  'a load program with a token': [(find) => { find('incident-ai', 'Deployment', 'load').spec.template.spec.automountServiceAccountToken = true; }, /Deployment load, load: can reach Kubernetes/],
  'an investigator that reads logs': [(find) => { find('base', 'Role', 'incident-ai').rules[0].resources.push('pods/log'); }, /the rights of incident-ai are different/],
  'an investigator that reads settings': [(find) => { find('base', 'Role', 'incident-ai').rules.push({ apiGroups: [''], resources: ['configmaps'], verbs: ['list'] }); }, /the rights of incident-ai are different/],
  'an investigator that may watch': [(find) => { find('base', 'Role', 'incident-ai').rules[0].verbs.push('watch'); }, /the rights of incident-ai are different/],
  'an investigator that may delete a node': [(find) => { find('base', 'ClusterRole', 'incident-ai').rules[0].verbs.push('delete'); }, /the rights of incident-ai are different/],
  'an investigator that reads the pods of every namespace': [(find) => { find('base', 'ClusterRole', 'incident-ai').rules[0].resources.push('pods'); }, /the rights of incident-ai are different/],
  'an investigator that reads another namespace': [(find) => { find('base', 'RoleBinding', 'incident-ai').metadata.namespace = 'argocd'; }, /the rights of incident-ai are different/],
  'an investigator that cannot see the DNS server': [(find, charts) => { charts.base = charts.base.filter(({ kind, metadata }) => kind !== 'Role' || metadata.namespace !== 'kube-system'); }, /the rights of incident-ai are different/],
  'rights of the investigator for another account': [(find) => { find('base', 'ClusterRoleBinding', 'incident-ai').subjects.push({ kind: 'ServiceAccount', name: 'default', namespace: 'incident-ai' }); }, /the rights of incident-ai are different/],
  'more rights for the investigator from another chart': [(find) => { find('argo-cd', 'ClusterRoleBinding').subjects.push({ kind: 'ServiceAccount', name: 'incident-ai', namespace: 'incident-ai' }); }, /the rights of incident-ai are different/],
  'something else of ours in kube-system': [(find, charts) => { charts.base.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'incident-ai', namespace: 'kube-system' } }); }, /base: ConfigMap incident-ai is in kube-system/],
  'a stop that cuts off a summary': [(find) => { delete find('incident-ai', 'Rollout').spec.template.spec.terminationGracePeriodSeconds; }, /cut off a summary/],
  'a model in the application of Argo CD': [(find) => { find('applications', 'Application', 'incident-ai').spec.source.helm.valuesObject.model = 'x'; }, /Application incident-ai has a setting that belongs only/],
  'a switch that asks nobody': [(find) => { delete find('incident-ai', 'Rollout').spec.strategy.blueGreen.prePromotionAnalysis; }, /incident-ai: the steps of a release are different/],
  'an old version of incident-ai that goes too early': [(find) => { find('incident-ai', 'Rollout').spec.strategy.blueGreen.scaleDownDelaySeconds = 5; }, /incident-ai: the steps of a release are different/],
  'a new version of incident-ai that never gets ready': [(find) => { delete find('incident-ai', 'Rollout').spec.progressDeadlineAbort; }, /incident-ai: a version that never gets ready/],
  'a question that asks the old version': [(find) => { find('incident-ai', 'AnalysisTemplate').spec.metrics[0].provider.job.spec.template.spec.containers[0].env[0].value = 'http://incident-ai'; }, /question for a summary is missing/],
  'a question that is asked again': [(find) => { find('incident-ai', 'AnalysisTemplate').spec.metrics[0].provider.job.spec.backoffLimit = 3; }, /could be asked more than once/],
  'a question with too many rights': [(find) => { delete find('incident-ai', 'AnalysisTemplate').spec.metrics[0].provider.job.spec.template.spec.automountServiceAccountToken; }, /AnalysisTemplate one-summary, ask: can reach Kubernetes/],
  'an incident-ai that comes before its route': [(find) => { find('incident-ai', 'Rollout').metadata.annotations['argocd.argoproj.io/sync-wave'] = '0'; }, /incident-ai: something is missing, has no place in the order/],
  'copies of incident-ai on one node': [(find) => { delete find('incident-ai', 'Rollout').spec.template.spec.topologySpreadConstraints; }, /incident-ai: the copies of one version are not spread/],
  'two programs that ask incident-ai': [(find) => { find('incident-ai', 'Deployment', 'load').spec.replicas = 2; }, /incident-ai: the load program has other settings/],
  'an image of another registry': [(find) => { container(find('incident-ai', 'Rollout')).image = `REGISTRY/notes-api:${'1'.repeat(40)}`; }, /incident-ai: Rollout incident-ai uses REGISTRY\/notes-api/],
  'a route for more than /summaries': [(find) => { find('incident-ai', 'HTTPRoute').spec.rules[0].matches[0].path.value = '/'; }, /only \/summaries/],
  'a route without /investigations': [(find) => { find('incident-ai', 'HTTPRoute').spec.rules[0].matches.pop(); }, /only \/summaries and \/investigations/],
  'a route for what is below /investigations': [(find) => { find('incident-ai', 'HTTPRoute').spec.rules[0].matches[1].path.type = 'PathPrefix'; }, /only \/summaries and \/investigations/],
  'a route that stops a slow investigation': [(find) => { find('incident-ai', 'HTTPRoute').spec.rules[0].timeouts.request = '15s'; }, /only \/summaries and \/investigations/],
  'a route that stops a slow summary': [(find) => { delete find('incident-ai', 'HTTPRoute').spec.rules[0].timeouts; }, /only \/summaries/],
  'a route to the version that nobody has checked': [(find) => { find('incident-ai', 'HTTPRoute').spec.rules[0].backendRefs[0].name = 'incident-ai-preview'; }, /only \/summaries/],
  'a gateway for the routes of everybody': [(find) => { find('notes-api', 'Gateway').spec.listeners[0].allowedRoutes.namespaces.from = 'All'; }, /routes of other namespaces could use the gateway/],
  'a permission for every service': [(find) => { delete find('incident-ai', 'ReferenceGrant').spec.to[0].name; }, /more than this one service/],
  'a permission for every namespace': [(find) => { find('incident-ai', 'ReferenceGrant').spec.from.push({ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', namespace: 'argocd' }); }, /more than this one service/],
  'a second permission': [(find, charts) => { charts['notes-api'].push(structuredClone(find('incident-ai', 'ReferenceGrant'))); }, /more than this one service/],
  'a gateway that pays for a summary twice': [(find) => { find('incident-ai', 'BackendTrafficPolicy').spec.retry.retryOn.triggers.push('retriable-4xx'); }, /incident-ai: the gateway treats the copies/],
  'numbers of only one service': [(find) => { const { data } = find('prometheus', 'ConfigMap'); data['prometheus.yml'] = data['prometheus.yml'].replace('job_name: incident-ai', 'job_name: notes-api'); }, /collects from somewhere else/],
  'too much memory': [(find) => { container(find('argo-cd', 'StatefulSet')).resources.limits.memory = '3Gi'; }, /all limits together/],
  'too many pods': [(find) => { find('notes-api', 'Rollout').spec.replicas = 12; }, /pods, and there must be room/],
};
for (const [name, [change, expected]] of Object.entries(broken)) {
  test(`the check finds ${name}`, () => {
    const problems = after(change);
    assert.ok(problems.some((problem) => expected.test(problem)), `found only: ${problems}`);
  });
}

test('the sum counts the system, every limit, and one more copy during a release', () => {
  const { pods, memory } = room(copy());
  assert.equal(pods, 35);
  assert.ok(memory > 4000 && memory < 9000, `${memory}`);
  const { pods: more, memory: moreMemory } = room({ ...copy(), base: [{ kind: 'Deployment', metadata: {}, spec: { replicas: 2, template: { spec: {
    initContainers: [{ resources: { limits: { memory: '1Gi' } } }],
    containers: [{ resources: { limits: { memory: '100Mi' } } }, { resources: { limits: { memory: '200Mi' } } }],
  } } } }] });
  assert.deepEqual([more - pods, moreMemory - memory], [3, 3 * 1024]);
  // At the end of a release, all copies of the old and of the new version of the app run for a short time.
  const rollout = { kind: 'Rollout', metadata: {}, spec: { replicas: 2, template: { spec: { containers: [{ resources: { limits: { memory: '100Mi' } } }] } } } };
  assert.equal(room({ ...copy(), base: [rollout] }).pods - pods, 4);
  assert.ok(Number.isNaN(mebibytes(undefined)) && Number.isNaN(mebibytes('100M')));
});

test('Argo Rollouts has all rights of its chart, except for secrets, which it only reads in its own namespace', () => {
  const rulesOf = (objects, kind) => objects.find((each) => each.kind === kind && each.metadata.name === 'argo-rollouts').rules;
  const theirs = rulesOf(read(render('argo-rollouts', { 'argo-rollouts.controller.createClusterRole': 'true' }, ['--show-only', 'charts/argo-rollouts/templates/controller/clusterrole.yaml'])), 'ClusterRole');
  const isSecret = ({ resources }) => resources.includes('secrets');
  const ours = copy()['argo-rollouts'];
  assert.deepEqual(rulesOf(ours, 'ClusterRole'), theirs.filter((rule) => !isSecret(rule)));
  assert.deepEqual(rulesOf(ours, 'Role'), theirs.filter(isSecret));
  assert.equal(theirs.filter(isSecret).length, 1);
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
