// Renders every chart in cluster/ and checks the result: against Kubernetes 1.36, and against our own rules. It needs no network
// and no cluster. scripts/verify.sh runs it.
// cluster/schemas/ has the forms that Kubernetes 1.36.8 accepts, from github.com/yannh/kubernetes-json-schema, the folder
// v1.36.8-standalone-strict, without the descriptions. A new kind needs its file there. The forms of other kinds, such as Gateway,
// come from the definitions in the charts themselves. The definitions are not compared with a form: that project has none for them.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';
import { CHARTS, folder, render, runLocked } from './charts.js';

// Made-up values for what scripts/deploy.js fills in.
export const SETTINGS = { registry: 'REGISTRY/notes-api', databaseHost: 'DATABASE', databaseSecret: 'rds!db-SECRET' };
// Also with the program that only the job "blue-green" installs, so that the rules and the sum of the memory know it.
export const settingsFor = (chart) => ({ applications: SETTINGS, 'notes-api': SETTINGS, 'incident-ai': { registry: 'REGISTRY/incident-ai', load: 'on' } })[chart] ?? {};
const OURS = ['notes-api', 'incident-ai'];
const BY_ARGO_CD = ['external-secrets', 'envoy-gateway', 'argo-rollouts', 'prometheus', ...OURS];
export const MODEL = 'amazon.nova-lite-v1:0'; // the only one that the role in aws/foundation.yaml allows
export const FACTS = ['notes-api', 'envoy-gateway-system', 'kube-system']; // where incident-ai may list pods and events: NAMESPACES in its src/kubernetes.js
const REPOSITORY = 'https://github.com/pavan302-git/platform-gitops.git';
const WAVE = 'argocd.argoproj.io/sync-wave';
// What a node of the type t3.medium has for pods, in MiB: 4096, of which the machine shows about 3900, minus what EKS keeps for
// Kubernetes (255 + 11 for each of 17 pods) and for a full memory (100). AWS documents at most 17 pods.
export const NODE = { memory: 3900 - 442 - 100, pods: 17, number: 3 };
// What runs there without us. On each node: the network, the proxy and the Pod Identity agent. Once: two copies of the DNS server.
// Limits where AWS sets one, otherwise an estimate.
export const SYSTEM = { pods: 3 * NODE.number + 2, memory: 3 * NODE.number * 100 + 2 * 170 };

export function read(text) {
  return parseAllDocuments(text).flatMap((document) => {
    const [problem] = [...document.errors, ...document.warnings];
    if (problem) throw problem;
    return document.toJS() ?? [];
  });
}

const groupOf = ({ apiVersion }) => (apiVersion.includes('/') ? apiVersion.split('/')[0] : '');
const nameOf = ({ kind, metadata }) => `${kind} ${metadata.name}`;
const podOf = ({ kind, spec }) => (kind === 'Pod' ? spec : kind === 'CronJob' ? spec.jobTemplate.spec.template.spec
  : kind === 'AnalysisTemplate' ? spec.metrics.find(({ provider }) => provider.job)?.provider.job.spec.template.spec : spec?.template?.spec);
const containersOf = (object) => [...(podOf(object)?.initContainers ?? []), ...(podOf(object)?.containers ?? [])];
const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
// The same order on every computer, whatever its language.
const byText = (one, other) => (one < other ? -1 : Number(one > other));
const sorted = (list) => [...new Set(list)].sort(byText);

// "192Mi" in MiB. Missing or in another unit: not a number, so that every comparison fails.
export function mebibytes(text) {
  const [, number, unit] = /^(\d+)(Mi|Gi)$/.exec(text ?? '') ?? [];
  return Number(number) * (unit === 'Gi' ? 1024 : 1);
}

// Everything in all charts, with the name of its chart.
const everything = (charts) => Object.entries(charts).flatMap(([chart, objects]) => objects.map((object) => ({ chart, object })));

const RULES = {
  // A load balancer or a disk costs money, and Terraform does not know it.
  'nothing that costs extra'(charts) {
    const problems = [];
    for (const { chart, object } of everything(charts)) {
      const { kind, spec } = object;
      const say = (what) => problems.push(`${chart}: ${nameOf(object)} ${what}`);
      if (kind === 'Service' && !['ClusterIP', undefined].includes(spec.type)) say(`has the type ${spec.type}`);
      if (['Ingress', 'PersistentVolumeClaim', 'PersistentVolume', 'StorageClass'].includes(kind)) say('must not exist');
      if (spec?.volumeClaimTemplates?.length || podOf(object)?.volumes?.some((volume) => volume.persistentVolumeClaim || volume.ephemeral)) say('asks for a disk');
      if (kind === 'EnvoyProxy' && spec.provider?.kubernetes?.envoyService?.type !== 'ClusterIP') say('would ask for a load balancer');
      if (kind === 'GatewayClass') {
        const { kind: to, name, namespace } = spec.parametersRef ?? {};
        const found = charts[chart].some((each) => each.kind === 'EnvoyProxy' && to === 'EnvoyProxy' && each.metadata.name === name && each.metadata.namespace === namespace);
        if (!found) say('does not use our EnvoyProxy, so it would ask for a load balancer');
      }
      if (kind === 'Gateway') {
        const classes = everything(charts).filter(({ object: each }) => each.kind === 'GatewayClass').map(({ object: each }) => each.metadata.name);
        if (!classes.includes(spec.gatewayClassName)) say('has a class that we do not define');
        if (spec.infrastructure || spec.addresses) say('has its own settings for the network');
      }
    }
    return problems;
  },

  'the cluster itself refuses what costs extra, in every place that we use'(charts) {
    const spaces = charts.base.filter(({ kind }) => kind === 'Namespace').map(({ metadata }) => metadata.name);
    const hard = { 'services.loadbalancers': '0', 'services.nodeports': '0', persistentvolumeclaims: '0' };
    const closed = charts.base.filter(({ kind, spec }) => kind === 'ResourceQuota' && same(spec, { hard })).map(({ metadata }) => metadata.namespace);
    const used = sorted(Object.values(CHARTS).map(([, namespace]) => namespace));
    return [
      ...(same(sorted(spaces), used) ? [] : [`base: the namespaces are ${sorted(spaces)}, not ${used}`]),
      ...used.filter((name) => !closed.includes(name)).map((name) => `base: ${name} has no quota`),
      // Whatever Argo CD installs must stay in these places.
      ...everything(charts).filter(({ object }) => object.metadata.namespace && !used.includes(object.metadata.namespace))
        .filter(({ chart, object }) => !(chart === 'base' && FACTS.includes(object.metadata.namespace) && ['Role incident-ai', 'RoleBinding incident-ai'].includes(nameOf(object))))
        .map(({ chart, object }) => `${chart}: ${nameOf(object)} is in ${object.metadata.namespace}`),
    ];
  },

  'every image is fixed: those of others by digest, ours by commit'(charts) {
    return everything(charts).flatMap(({ chart, object }) => containersOf(object).filter(({ image }) =>
      !(OURS.includes(chart) ? new RegExp(`^REGISTRY/${chart}:[0-9a-f]{40}$`) : /^[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/).test(image))
      .map(({ image }) => `${chart}: ${nameOf(object)} uses ${image}`));
  },

  'no secret, no account number and no "latest"'(charts) {
    // Definitions contain long texts with examples.
    return everything(charts).filter(({ object }) => object.kind !== 'CustomResourceDefinition').flatMap(({ chart, object }) => {
      const text = JSON.stringify(object);
      return [
        [object.kind === 'Secret' && (object.data || object.stringData), 'contains data'],
        [/(?<![\w.])\d{12}(?!\w)/.test(text), 'contains something like an account number'],
        [/:latest\b/.test(text), 'uses "latest"'],
        [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/.test(text), 'contains an AWS key'],
        [containersOf(object).some(({ env = [] }) => env.some(({ name, value }) => /PASSWORD|TOKEN|DATABASE_URL/.test(name) && value)), 'has a password in its settings'],
      ].filter(([found]) => found).map(([, what]) => `${chart}: ${nameOf(object)} ${what}`);
    });
  },

  'our containers have no rights, and every container has a limit'(charts) {
    const problems = [];
    for (const { chart, object } of everything(charts)) {
      if (object.spec?.replicas === 0) continue;
      const pod = podOf(object);
      for (const container of containersOf(object)) {
        const say = (what) => problems.push(`${chart}: ${nameOf(object)}, ${container.name}: ${what}`);
        const { requests, limits } = container.resources ?? {};
        if (!(mebibytes(limits?.memory) > 0) || !(mebibytes(requests?.memory) > 0) || !requests?.cpu) say('has no limit or request');
        if (!OURS.includes(chart)) continue;
        if (!limits?.cpu) say('has no limit for the processor');
        const { runAsNonRoot, runAsUser, seccompProfile } = pod.securityContext ?? {};
        if (runAsNonRoot !== true || runAsUser !== 1000 || seccompProfile?.type !== 'RuntimeDefault') say('can run as root');
        if (!same(container.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } })) say('has too many rights');
        // Only the service incident-ai asks Kubernetes. A rule below says what it may read.
        const mayAsk = chart === 'incident-ai' && nameOf(object) === 'Rollout incident-ai';
        if (pod.automountServiceAccountToken !== mayAsk || pod.hostNetwork || pod.hostPID || pod.hostIPC || pod.volumes?.some(({ hostPath }) => hostPath)) say('can reach Kubernetes or the node');
      }
    }
    return problems;
  },

  'the order is password, migrations, what a release needs, gateway, app'({ 'notes-api': objects }) {
    const find = (kind, name) => objects.find((each) => each.kind === kind && each.metadata.name === name);
    const order = [[['SecretStore', 'aws'], ['ConfigMap', 'database-certificate']], [['ExternalSecret', 'database']], [['Job', 'migrations']],
      [['Service', 'notes-api'], ['Service', 'notes-api-canary'], ['AnalysisTemplate', 'new-version'], ['ConfigMap', 'load']],
      [['Gateway', 'notes-api'], ['HTTPRoute', 'notes-api'], ['BackendTrafficPolicy', 'notes-api']], [['Rollout', 'notes-api'], ['Deployment', 'load']]];
    const problems = [];
    let before = -Infinity;
    for (const step of order) {
      const waves = step.map(([kind, name]) => Number(find(kind, name)?.metadata.annotations?.[WAVE] ?? Number.NaN));
      if (!waves.every((wave) => wave === waves[0] && wave > before)) problems.push(`notes-api: ${step.map((each) => each.join(' '))} is missing or comes too early`);
      [before] = waves;
    }
    if (objects.length !== order.flat().length) problems.push('notes-api: there is something without a place in the order');
    // The app comes last: Argo CD would wait for a release in any other step, and Argo Rollouts needs the services and the route.
    // Argo CD waits for a hook of the kind "Sync" and stops when it fails. PreSync would run before the password exists, and
    // PostSync after the app. Without a hook, a Job that has run once would never run again.
    const job = find('Job', 'migrations');
    const app = find('Rollout', 'notes-api');
    const { 'argocd.argoproj.io/hook': hook, 'argocd.argoproj.io/hook-delete-policy': deletion } = job?.metadata.annotations ?? {};
    if (hook !== 'Sync' || deletion !== 'BeforeHookCreation') problems.push('notes-api: the migrations are no step of the release');
    if (!same(job?.spec.template.spec.containers[0].command, ['node', 'src/migrate.js'])) problems.push('notes-api: the job does not run the migrations');
    if (job?.spec.template.spec.restartPolicy !== 'Never' || !(job?.spec.backoffLimit <= 2) || !(job?.spec.activeDeadlineSeconds <= 180)) problems.push('notes-api: the migrations could try for too long');
    const settings = (object) => object?.spec.template.spec.containers[0];
    if (settings(job)?.image !== settings(app)?.image) problems.push('notes-api: the migrations belong to another version');
    const address = [{ name: 'DATABASE_URL', valueFrom: { secretKeyRef: { name: 'database', key: 'url' } } }];
    if (!same(settings(job)?.env, address)) problems.push('notes-api: the migrations do not use the password from AWS');
    if (!same(settings(app)?.env, [...address, { name: 'TRUSTED_PROXY_HOPS', value: '1' }, { name: 'RATE_LIMIT_MAX', value: '300' }])) problems.push('notes-api: the settings of the app are wrong');
    return problems;
  },

  // Only the jobs "releases" and "blue-green" do that, and only in the running cluster. In git it would be a bad release for everybody.
  'git contains no wrong setting for the database, and no name of a release'(charts) {
    return everything(charts).filter(({ object }) => containersOf(object).some(({ env = [] }) => env.some(({ name }) => name === 'PGOPTIONS'))
      || object.spec?.template?.metadata?.annotations?.release !== undefined
      || ['version', 'release', 'databaseOptions', 'model'].some((key) => object.spec?.source?.helm?.valuesObject?.[key] !== undefined))
      .map(({ chart, object }) => `${chart}: ${nameOf(object)} has a setting that belongs only into a running cluster`);
  },

  'a new version gets 10 percent, then 50, then all, and Prometheus is asked before each increase'({ 'notes-api': objects }) {
    const { spec: { replicas, progressDeadlineSeconds, progressDeadlineAbort, strategy } = {} } = objects.find(({ kind }) => kind === 'Rollout') ?? {};
    const analysis = (atLeast) => ({ analysis: {
      templates: [{ templateName: 'new-version' }],
      args: [{ name: 'new-version', valueFrom: { podTemplateHashValue: 'Latest' } }, { name: 'at-least', value: atLeast }],
    } });
    const wait = { pause: { duration: '2m' } };
    const metrics = objects.find(({ kind }) => kind === 'AnalysisTemplate')?.spec.metrics ?? [];
    return [
      [same(strategy, { canary: {
        stableService: 'notes-api', canaryService: 'notes-api-canary',
        trafficRouting: { plugins: { 'argoproj-labs/gatewayAPI': { httpRoute: 'notes-api', disableInProgressLabel: true } } },
        steps: [{ setWeight: 10 }, wait, analysis('20'), { setWeight: 50 }, wait, analysis('100'), { setWeight: 100 }],
      } }), 'the steps of a release are different'],
      [replicas === 2 && progressDeadlineAbort === true && progressDeadlineSeconds <= 180, 'a version that never gets ready would not be stopped'],
      // Without a condition, any answer counts as good. With failureCondition too, an answer could be neither good nor bad.
      [same(metrics.map(({ name }) => name), ['requests', 'errors', 'slowest']) && metrics.every(({ successCondition, failureCondition, count, failureLimit, consecutiveErrorLimit, provider }) =>
        successCondition && !failureCondition && count === 1 && failureLimit === 0 && consecutiveErrorLimit <= 2
        && provider.prometheus?.address === 'http://prometheus.prometheus:9090' && provider.prometheus.query.includes('pod_template_hash="{{args.new-version}}"')), 'a question to Prometheus is missing or would let too much through'],
    ].filter(([isRight]) => !isRight).map(([, what]) => `notes-api: ${what}`);
  },

  'the program that sends requests knows nothing but the gateway'({ 'notes-api': objects }) {
    const pod = objects.find(({ kind, metadata }) => kind === 'Deployment' && metadata.name === 'load')?.spec;
    const [{ env, volumeMounts } = {}, ...others] = pod?.template.spec.containers ?? [];
    return pod?.replicas === 1 && others.length === 0 && same(env, [{ name: 'TARGET', value: 'http://gateway.envoy-gateway-system' }])
      && same(volumeMounts, [{ name: 'load', mountPath: '/load', readOnly: true }]) ? [] : ['notes-api: the load program has other settings'];
  },

  'Prometheus sees only the pods of the two services, and keeps its data on the node'({ prometheus: objects }) {
    const find = (kind) => objects.filter((each) => each.kind === kind);
    const roles = [...find('Role'), ...find('RoleBinding')];
    const [{ data = {} } = {}] = find('ConfigMap');
    const jobs = read(data['prometheus.yml'] ?? '')[0]?.scrape_configs ?? [];
    return [
      [same(roles.map(({ kind, metadata }) => `${kind} ${metadata.namespace}`), ['Role notes-api', 'Role incident-ai', 'RoleBinding notes-api', 'RoleBinding incident-ai']) && find('ClusterRole').length + find('ClusterRoleBinding').length === 0
        && find('Role').every(({ rules }) => same(rules, [{ apiGroups: [''], resources: ['pods'], verbs: ['get', 'list', 'watch'] }]))
        && find('RoleBinding').every(({ subjects }) => same(subjects, [{ kind: 'ServiceAccount', name: 'prometheus', namespace: 'prometheus' }])), 'it has other rights than to list the pods of the services'],
      [same(jobs.map((job) => [job.job_name, job.kubernetes_sd_configs]), OURS.map((name) => [name, [{ role: 'pod', namespaces: { names: [name] } }]])), 'it collects from somewhere else'],
      [find('Deployment').length === 1 && find('Deployment')[0].spec.template.spec.volumes.every(({ configMap, emptyDir }) => configMap || emptyDir), 'it keeps its data somewhere else'],
      // Kubernetes counts the data and the logs together, and removes the pod above the limit. Then a release has no answers.
      [find('Deployment').every(({ spec: { template: { spec: { containers, volumes } } } }) => mebibytes(containers[0].resources?.limits?.['ephemeral-storage'])
        > volumes.filter(({ emptyDir }) => emptyDir).reduce((sum, { emptyDir }) => sum + mebibytes(emptyDir.sizeLimit), 0)), 'its data can reach the limit for storage of the whole pod'],
    ].filter(([isRight]) => !isRight).map(([, what]) => `prometheus: ${what}`);
  },

  'Argo Rollouts reads no secrets outside its own namespace'({ 'argo-rollouts': objects }) {
    const canRead = objects.filter(({ rules }) => rules?.some(({ resources = [] }) => resources.some((each) => ['*', 'secrets'].includes(each))));
    return canRead.every(({ kind, metadata }) => kind === 'Role' && metadata.namespace === 'argo-rollouts') ? [] : ['argo-rollouts: it can read secrets outside its own namespace'];
  },

  'the controller downloads exactly one file, and compares it'({ 'argo-rollouts': objects }) {
    const text = objects.find(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === 'argo-rollouts-config')?.data.trafficRouterPlugins;
    const [plugin, ...others] = read(text ?? ''); // a list becomes its entries
    return others.length === 0 && plugin?.name === 'argoproj-labs/gatewayAPI' && /^[0-9a-f]{64}$/.test(plugin.sha256)
      && /^https:\/\/github\.com\/argoproj-labs\/rollouts-plugin-trafficrouter-gatewayapi\/releases\/download\/v[\d.]+\/gatewayapi-plugin-linux-amd64$/.test(plugin.location)
      ? [] : ['argo-rollouts: the plugin comes from somewhere else, or is not compared'];
  },

  'the password comes from AWS, and the app checks the certificate of the database'({ 'notes-api': objects }) {
    const secret = objects.find(({ kind }) => kind === 'ExternalSecret')?.spec;
    const certificate = objects.find(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === 'database-certificate');
    const url = 'postgres://notes:{{ .password | urlquery | replace "+" "%20" }}@DATABASE:5432/notes?sslmode=verify-full&sslrootcert=/etc/database/rds-us-east-2.pem';
    return [
      [same(secret?.target.template.data, { url }), 'the address of the database is wrong'],
      [secret?.data.length === 1 && secret.data[0].remoteRef.key === SETTINGS.databaseSecret && secret.data[0].remoteRef.property === 'password', 'the password comes from somewhere else'],
      [same(Object.keys(certificate?.data ?? {}), ['rds-us-east-2.pem']), 'the certificate is missing'],
      // The program that sends requests has a rule of its own.
      [objects.filter((object) => podOf(object) && nameOf(object) !== 'Deployment load').every((object) => containersOf(object).every(({ volumeMounts }) =>
        same(volumeMounts, [{ name: 'database-certificate', mountPath: '/etc/database', readOnly: true }]))), 'a container cannot read the certificate'],
    ].filter(([isRight]) => !isRight).map(([, what]) => `notes-api: ${what}`);
  },

  'losing a node leaves one copy of the gateway, and the other one finds a place again'({ 'envoy-gateway': objects, 'notes-api': app }) {
    const { replicas, pod } = objects.find(({ kind }) => kind === 'EnvoyProxy')?.spec.provider.kubernetes.envoyDeployment ?? {};
    // Envoy Gateway gives its copies these labels. Required, because otherwise both could end up on one node after a loss and stay there.
    const apart = { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{
      topologyKey: 'kubernetes.io/hostname',
      labelSelector: { matchLabels: { 'app.kubernetes.io/component': 'proxy', 'gateway.envoyproxy.io/owning-gateway-name': 'notes-api' } },
    }] } };
    const [spread, ...others] = app.find(({ kind }) => kind === 'Rollout')?.spec.template.spec.topologySpreadConstraints ?? [];
    return [
      [replicas === 2 && replicas < NODE.number && same(pod, { affinity: apart }), 'envoy-gateway: the gateway does not have two copies on different nodes'],
      // Not required: a release needs more copies than there are nodes.
      [others.length === 0 && spread?.topologyKey === 'kubernetes.io/hostname' && spread.whenUnsatisfiable === 'ScheduleAnyway'
        && same(spread.matchLabelKeys, ['rollouts-pod-template-hash']), 'notes-api: the copies of one version are not spread over the nodes'],
    ].filter(([isRight]) => !isRight).map(([, what]) => what);
  },

  // The exact text, because more would be dangerous. With "passive", the 5xx of a bad new version would take it away from Prometheus.
  // With another reason to repeat a request, an incident could be stored twice, or a summary paid twice.
  // connectionIdleTimeout: less than the 5 seconds after which Node closes an idle connection, or a request could arrive just then. More than the
  // 2 seconds between two questions to /ready, or each of them would need a new connection.
  'the gateway leaves out a copy that does not answer, and nothing else'(charts) {
    const policies = everything(charts).filter(({ object }) => object.kind === 'BackendTrafficPolicy');
    const isRight = (name) => same(policies.filter(({ chart }) => chart === name).map(({ object }) => object.spec), [{
      targetRefs: [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name }],
      timeout: { tcp: { connectTimeout: '1s' }, http: { connectionIdleTimeout: '3s' } },
      retry: { numRetries: 2, retryOn: { triggers: ['connect-failure'] } },
      healthCheck: {
        panicThreshold: 30,
        active: { type: 'HTTP', http: { path: '/ready', hostname: name }, interval: '2s', timeout: '1s', unhealthyThreshold: 2, healthyThreshold: 1 },
      },
    }]);
    return OURS.filter((name) => policies.length !== OURS.length || !isRight(name)).map((name) => `${name}: the gateway treats the copies of the app in another way`);
  },

  'the gateway passes on /incidents, and /summaries with /investigations, each with one route and one rule, and nobody else can add a route'(charts) {
    const routes = everything(charts).filter(({ object }) => /Route$|^ListenerSet$/.test(object.kind));
    const rules = [{
      matches: [{ path: { type: 'PathPrefix', value: '/incidents' } }],
      backendRefs: [['notes-api', 100], ['notes-api-canary', 0]].map(([name, weight]) => ({ group: '', kind: 'Service', name, port: 80, weight })),
    }];
    const summaries = [{
      matches: ['/summaries', '/investigations'].map((value) => ({ path: { type: 'Exact', value } })),
      timeouts: { request: '20s' }, // an investigation can take 17. Without this, Envoy stops after 15
      backendRefs: [{ group: '', kind: 'Service', name: 'incident-ai', namespace: 'incident-ai', port: 80, weight: 100 }],
    }];
    const isRight = (chart, expected) => {
      const found = routes.filter((each) => each.chart === chart).map(({ object }) => object);
      return found.length === 1 && found[0].kind === 'HTTPRoute' && found[0].metadata.name === chart && same(found[0].spec.rules, expected);
    };
    const gateway = charts['notes-api'].find(({ kind }) => kind === 'Gateway');
    // Without a permission, no route can reach a service in another namespace. This one is for exactly one.
    const grants = everything(charts).filter(({ object }) => object.kind === 'ReferenceGrant');
    return [
      [routes.length === 2 && isRight('notes-api', rules), 'notes-api: there must be exactly one route, with one rule for only /incidents'],
      [routes.length === 2 && isRight('incident-ai', summaries), 'incident-ai: there must be exactly one route, with one rule for only /summaries and /investigations'],
      [gateway?.spec.listeners.every(({ allowedRoutes }) => same(allowedRoutes, { namespaces: { from: 'Same' } })), 'notes-api: routes of other namespaces could use the gateway'],
      [grants.length === 1 && grants[0].chart === 'incident-ai' && grants[0].object.metadata.namespace === undefined && same(grants[0].object.spec, {
        from: [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', namespace: 'notes-api' }], to: [{ group: '', kind: 'Service', name: 'incident-ai' }],
      }), 'incident-ai: routes could reach more than this one service'],
    ].filter(([isGood]) => !isGood).map(([, what]) => what);
  },

  // Compared as a whole: one more verb, kind or namespace is an error, and so is any other binding for this account.
  'incident-ai may list pods and events in three namespaces, and nodes, and nothing else'(charts) {
    const subjects = [{ kind: 'ServiceAccount', name: 'incident-ai', namespace: 'incident-ai' }];
    const right = (resources) => [{ apiGroups: [''], resources, verbs: ['list'] }];
    const roleRef = (kind) => ({ apiGroup: 'rbac.authorization.k8s.io', kind, name: 'incident-ai' });
    const expected = [
      ...FACTS.flatMap((place) => [['Role', place, right(['pods', 'events'])], ['RoleBinding', place, { roleRef: roleRef('Role'), subjects }]]),
      ['ClusterRole', undefined, right(['nodes'])], ['ClusterRoleBinding', undefined, { roleRef: roleRef('ClusterRole'), subjects }],
    ].map((each) => JSON.stringify(each));
    const isAccount = ({ kind, name, namespace }) => kind === 'ServiceAccount' && name === 'incident-ai' && namespace === 'incident-ai';
    const found = everything(charts).filter(({ object: { kind, metadata, subjects: list = [] } }) => /^(Cluster)?Role(Binding)?$/.test(kind) && (metadata.name === 'incident-ai' || list.some(isAccount)));
    const shown = found.map(({ object: { kind, metadata, rules, aggregationRule, roleRef: to, subjects: list } }) =>
      JSON.stringify([kind, metadata.namespace, aggregationRule ?? rules ?? { roleRef: to, subjects: list }]));
    return same(shown.toSorted(byText), expected.toSorted(byText)) && found.every(({ chart }) => chart === 'base') ? [] : ['base: the rights of incident-ai are different'];
  },

  'incident-ai asks the real AI, and only the model that its role allows'({ 'incident-ai': objects, prometheus }) {
    const pod = objects.find(({ kind }) => kind === 'Rollout')?.spec.template.spec;
    const { env = [] } = pod?.containers[0] ?? {};
    const valueOf = (name) => env.find((each) => each.name === name)?.value;
    const service = prometheus.find(({ kind }) => kind === 'Service');
    const accounts = objects.filter((object) => podOf(object)?.serviceAccountName).map(nameOf);
    return [
      [valueOf('AI') === 'bedrock', `AI is ${valueOf('AI')}: only "bedrock" is the real one`],
      // Such a model may answer from another region, which would leave the region that was decided on. The role refuses it too.
      [!/^(us|eu|apac|global)\./.test(valueOf('AI_MODEL')), `the model ${valueOf('AI_MODEL')} may answer from other regions`],
      [valueOf('AI_MODEL') === MODEL, `the model is not ${MODEL}`],
      [same(env, [{ name: 'AI', value: 'bedrock' }, { name: 'AI_MODEL', value: valueOf('AI_MODEL') }, { name: 'AWS_REGION', value: 'us-east-2' },
        { name: 'INCIDENTS_URL', value: 'http://gateway.envoy-gateway-system' },
        { name: 'PROMETHEUS_URL', value: `http://${service?.metadata.name}.${CHARTS.prometheus[1]}:${service?.spec.ports[0].port}` },
        // The name that every cluster has for itself. It is in the certificate of the cluster.
        { name: 'KUBERNETES_URL', value: 'https://kubernetes.default.svc' }]), 'the settings of the service are wrong'],
      [same(accounts, ['Rollout incident-ai']) && pod.serviceAccountName === 'incident-ai', 'not only the service uses the account that may ask the AI'],
      // It serves 5 seconds after the signal to stop, and then waits up to 18 for an investigation that still runs.
      [pod?.terminationGracePeriodSeconds >= 25, 'a stop could cut off a summary or an investigation'],
    ].filter(([isRight]) => !isRight).map(([, what]) => `incident-ai: ${what}`);
  },

  'a new version of incident-ai gets no request before it has written one summary'({ 'incident-ai': objects }) {
    const find = (kind, name) => objects.find((each) => each.kind === kind && each.metadata.name === name);
    const { spec: { replicas, progressDeadlineSeconds, progressDeadlineAbort, strategy, template } = {} } = find('Rollout', 'incident-ai') ?? {};
    const metrics = find('AnalysisTemplate', 'one-summary')?.spec.metrics ?? [];
    const [{ count, failureLimit, consecutiveErrorLimit, provider } = {}] = metrics;
    const { backoffLimit, activeDeadlineSeconds, template: job } = provider?.job?.spec ?? {};
    const [{ command, env, image } = {}] = job?.spec.containers ?? [];
    const [spread, ...others] = template?.spec.topologySpreadConstraints ?? [];
    const load = find('Deployment', 'load')?.spec;
    const [order, ...rest] = [
      [['ServiceAccount', 'incident-ai'], ['Service', 'incident-ai'], ['Service', 'incident-ai-preview'], ['AnalysisTemplate', 'one-summary'], ['ConfigMap', 'programs'], ['ReferenceGrant', 'incident-ai']],
      [['HTTPRoute', 'incident-ai'], ['BackendTrafficPolicy', 'incident-ai']], [['Rollout', 'incident-ai']],
    ].map((step, wave) => step.every(([kind, name]) => find(kind, name)?.metadata.annotations?.[WAVE] === String(wave)));
    return [
      [same(strategy, { blueGreen: {
        activeService: 'incident-ai', previewService: 'incident-ai-preview', autoPromotionEnabled: true,
        prePromotionAnalysis: { templates: [{ templateName: 'one-summary' }] }, scaleDownDelaySeconds: 60, abortScaleDownDelaySeconds: 30,
      } }), 'the steps of a release are different'],
      [replicas === 2 && progressDeadlineAbort === true && progressDeadlineSeconds <= 120, 'a version that never gets ready would not be stopped'],
      // Each try can cost an AI call.
      [metrics.length === 1 && count === 1 && failureLimit === 0 && consecutiveErrorLimit <= 2 && backoffLimit === 0 && activeDeadlineSeconds <= 60 && job.spec.restartPolicy === 'Never'
        && same(command, ['node', '/programs/ask.mjs']) && same(env, [{ name: 'TARGET', value: 'http://incident-ai-preview' }])
        && image === template?.spec.containers[0].image, 'the question for a summary is missing, or could be asked more than once'],
      [order && rest.every(Boolean) && objects.length === 10, 'something is missing, has no place in the order or comes too early'],
      [others.length === 0 && spread?.topologyKey === 'kubernetes.io/hostname' && spread.whenUnsatisfiable === 'ScheduleAnyway'
        && same(spread.matchLabelKeys, ['rollouts-pod-template-hash']), 'the copies of one version are not spread over the nodes'],
      [load?.replicas === 1 && same(load.template.spec.containers[0].command, ['node', '/programs/load.mjs'])
        && same(load.template.spec.containers[0].env, [{ name: 'TARGET', value: 'http://gateway.envoy-gateway-system' }]), 'the load program has other settings'],
    ].filter(([isRight]) => !isRight).map(([, what]) => `incident-ai: ${what}`);
  },

  'Argo CD may install exactly what our charts contain, from main of this repository'(charts) {
    const problems = [];
    const { spec } = charts.applications.find(({ kind }) => kind === 'AppProject') ?? { spec: {} };
    const objects = BY_ARGO_CD.flatMap((chart) => charts[chart]);
    // A definition says whether its kind belongs to a namespace. For the kinds of Kubernetes, these are the ones that do not.
    const everywhere = new Set(['CustomResourceDefinition', 'ClusterRole', 'ClusterRoleBinding', 'Namespace', 'PersistentVolume',
      'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding', 'ValidatingWebhookConfiguration', 'MutatingWebhookConfiguration',
      ...objects.filter(({ kind, spec: each }) => kind === 'CustomResourceDefinition' && each.scope === 'Cluster').map(({ spec: each }) => each.names.kind)]);
    const kinds = (inCluster) => sorted(objects.filter(({ kind }) => everywhere.has(kind) === inCluster).map((object) => `${groupOf(object)}/${object.kind}`));
    const allowed = (list = []) => sorted(list.map(({ group, kind }) => `${group}/${kind}`));
    for (const [name, list, needed] of [['clusterResourceWhitelist', allowed(spec.clusterResourceWhitelist), kinds(true)], ['namespaceResourceWhitelist', allowed(spec.namespaceResourceWhitelist), kinds(false)]]) {
      if (!same(list, needed)) problems.push(`applications: ${name} has ${list}, but the charts contain ${needed}`);
    }
    const server = 'https://kubernetes.default.svc';
    const places = BY_ARGO_CD.map((chart) => CHARTS[chart][1]);
    if (!same(spec.sourceRepos, [REPOSITORY])) problems.push('applications: another repository is allowed');
    if (!same(spec.destinations, places.map((namespace) => ({ server, namespace })))) problems.push('applications: another place is allowed');

    const applications = charts.applications.filter(({ kind }) => kind === 'Application');
    if (!same(sorted(applications.map(({ metadata }) => metadata.name)), sorted(BY_ARGO_CD))) problems.push('applications: there is another application');
    // Argo Rollouts changes these during a release. Argo CD must neither call that a difference nor set it back.
    const ignored = [
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', jqPathExpressions: ['.spec.rules[].backendRefs[].weight'] },
      { kind: 'Service', jsonPointers: ['/spec/selector/rollouts-pod-template-hash'] },
    ];
    for (const { metadata: { name }, spec: { project, source: { helm, ...source }, destination, syncPolicy, ignoreDifferences } } of applications) {
      const [release, namespace] = CHARTS[name] ?? [];
      const right = release === name && project === 'notes-api' && same(source, { repoURL: REPOSITORY, targetRevision: 'main', path: `cluster/${name}` })
        && same(destination, { server, namespace })
        && same(helm, OURS.includes(name) ? { valueFiles: ['values.yaml', 'version.yaml'], valuesObject: name === 'notes-api' ? { databaseHost: 'DATABASE', databaseSecret: 'rds!db-SECRET', registry: 'REGISTRY/notes-api' } : { registry: 'REGISTRY/incident-ai' } } : undefined)
        && same(syncPolicy.automated, { prune: true, selfHeal: false }) && syncPolicy.retry.limit <= 3
        && same(ignoreDifferences, OURS.includes(name) ? ignored : undefined)
        && same(syncPolicy.syncOptions, ['ServerSideApply=true', ...(OURS.includes(name) ? ['RespectIgnoreDifferences=true'] : [])]);
      if (!right) problems.push(`applications: ${name} installs something else`);
    }
    if (applications.length + 1 !== charts.applications.length) problems.push('applications: there is something else');
    return problems;
  },

  'readers see pods, events, nodes, Argo CD and the gateway, but no secrets'(charts) {
    const problems = [];
    const READERS = 'notes-api-readers';
    const role = charts.base.find(({ kind, metadata }) => kind === 'ClusterRole' && metadata.name === READERS);
    const verbs = ['get', 'list', 'watch'];
    if (!same(role?.rules, [
      { apiGroups: [''], resources: ['events', 'namespaces', 'nodes', 'pods'], verbs },
      { apiGroups: ['events.k8s.io'], resources: ['events'], verbs },
      { apiGroups: ['argoproj.io'], resources: ['applications', 'appprojects'], verbs },
      { apiGroups: ['gateway.networking.k8s.io'], resources: ['gatewayclasses', 'gateways', 'httproutes'], verbs },
    ]) || role.aggregationRule) problems.push('base: the rights of the readers are different');
    // Nobody else may give this group more, or give something to everybody who can sign in.
    for (const { chart, object } of everything(charts).filter(({ object: { kind } }) => /^(Cluster)?RoleBinding$/.test(kind))) {
      const groups = (object.subjects ?? []).filter(({ kind }) => kind !== 'ServiceAccount').map(({ kind, name }) => `${kind} ${name}`);
      const isOurs = chart === 'base' && object.kind === 'ClusterRoleBinding' && same(object.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: READERS });
      if (!same(groups, isOurs ? [`Group ${READERS}`] : [])) problems.push(`${chart}: ${nameOf(object)} gives rights to ${groups}`);
    }
    return problems;
  },

  'everything fits on three small nodes'(charts) {
    const { pods, memory, largest } = room(charts);
    // One node must be able to hold the largest pod after everything else is spread, so that much is kept free.
    const space = NODE.number * NODE.memory - largest;
    return [
      ...(memory <= space ? [] : [`all limits together are ${memory} MiB, and there is room for ${space}`]),
      ...(pods <= NODE.number * NODE.pods - 6 ? [] : [`${pods} pods, and there must be room for 6 more than that`]),
    ];
  },
};

// The most that can run at the same time: every limit is used, and every job and one more copy of a new version run too.
// At the end of a release, all copies of both versions run for a short time. Both services are counted like that, also if they never release together.
export function room(charts) {
  const found = everything(charts).filter(({ object }) => podOf(object)).map(({ object: { kind, spec }, object }) => ({
    copies: ['Job', 'AnalysisTemplate'].includes(kind) ? 1 : (spec.replicas ?? 1) * (kind === 'Rollout' ? 2 : 1) + (kind === 'Deployment' && spec.replicas > 1 ? 1 : 0),
    // Containers that start one after the other share the room with those that stay.
    memory: Math.max(...(podOf(object).initContainers ?? []).map(({ resources }) => mebibytes(resources?.limits?.memory)),
      podOf(object).containers.reduce((sum, { resources }) => sum + mebibytes(resources?.limits?.memory), 0)),
  })).filter(({ copies }) => copies > 0);
  // Envoy itself is in no chart: Envoy Gateway starts it, with a second small container that gets 32 Mi and no limit.
  for (const { object: { spec } } of everything(charts).filter(({ object }) => object.kind === 'EnvoyProxy')) {
    const { replicas = 1, container } = spec.provider.kubernetes.envoyDeployment;
    // Like above: with several copies, a new version runs one more for a short time.
    found.push({ copies: replicas + (replicas > 1 ? 1 : 0), memory: mebibytes(container.resources.limits.memory) + 64 });
  }
  return {
    pods: found.reduce((sum, { copies }) => sum + copies, SYSTEM.pods),
    memory: found.reduce((sum, { copies, memory }) => sum + copies * memory, SYSTEM.memory),
    largest: Math.max(...found.map(({ memory }) => memory)),
  };
}

export function problemsIn(charts) {
  return Object.entries(RULES).flatMap(([name, rule]) => rule(charts).map((problem) => `${problem} (${name})`));
}

// The form of a kind, from its definition: strict, so an unknown field is an error, as when Kubernetes itself is asked.
function strictly(schema) {
  if (Array.isArray(schema)) return schema.map(strictly);
  if (schema === null || typeof schema !== 'object') return schema;
  const { description, 'x-kubernetes-int-or-string': either, 'x-kubernetes-preserve-unknown-fields': open, nullable, properties, ...rest } = schema;
  const result = Object.fromEntries(Object.entries(rest).filter(([key]) => !key.startsWith('x-kubernetes-') && key !== 'default')
    .map(([key, value]) => [key, ['items', 'additionalProperties', 'allOf', 'anyOf', 'oneOf', 'not'].includes(key) ? strictly(value) : value]));
  if (properties) {
    result.properties = Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, strictly(value)]));
    // Without a type, it is only a condition on something that is described elsewhere.
    if (!open && !('additionalProperties' in result) && result.type === 'object') result.additionalProperties = false;
  }
  if (either) delete result.type;
  if (nullable && result.type) result.type = [result.type, 'null'];
  return result;
}

export function schemasFrom(objects) {
  return Object.fromEntries(objects.filter(({ kind }) => kind === 'CustomResourceDefinition').flatMap(({ spec }) =>
    spec.versions.map(({ name, schema: { openAPIV3Schema } }) => {
      const schema = strictly(openAPIV3Schema);
      schema.properties = { ...schema.properties, apiVersion: { type: 'string' }, kind: { type: 'string' }, metadata: { type: 'object' } };
      return [`${spec.names.kind}-${spec.group.split('.')[0]}-${name}.json`.toLowerCase(), schema];
    })));
}

function checkForms(charts) {
  const objects = Object.values(charts).flat();
  const forms = mkdtempSync(join(tmpdir(), 'platform-gitops-charts-'));
  try {
    for (const [file, schema] of Object.entries(schemasFrom(objects))) writeFileSync(join(forms, file), JSON.stringify(schema));
    const place = '{{.ResourceKind}}{{.KindSuffix}}.json';
    const others = objects.filter(({ kind }) => kind !== 'CustomResourceDefinition');
    const { status, stdout, stderr } = runLocked('kubeconform', { '/forms': forms, '/schemas': join(folder, 'schemas') }, [
      '-strict', '-summary', '-kubernetes-version', '1.36.8', '-schema-location', `/schemas/${place}`, '-schema-location', `/forms/${place}`, '-',
    ], { input: others.map((object) => JSON.stringify(object)).join('\n---\n') });
    // The summary is the proof that it has looked at all of them.
    const all = `${others.length} resources found parsing stdin - Valid: ${others.length}, Invalid: 0, Errors: 0, Skipped: 0`;
    return status === 0 && stdout.includes(all) ? [] : [`not all are valid for Kubernetes 1.36:\n${stdout}${stderr}`];
  } finally {
    rmSync(forms, { recursive: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const charts = Object.fromEntries(Object.keys(CHARTS).map((chart) => [chart, read(render(chart, settingsFor(chart)))]));
  const problems = [...checkForms(charts), ...problemsIn(charts)];
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  const { pods, memory } = room(charts);
  console.log(`${Object.values(charts).flat().length} objects are valid. At most ${pods} pods and ${memory} MiB, on ${NODE.number} nodes with ${NODE.pods} and ${NODE.memory} each.`);
}
