// Renders the charts in cluster/, without network. Shared by scripts/check-charts.js, which checks them, and scripts/deploy.js,
// so what is checked is what is installed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const KUBERNETES = '1.36'; // the same as in environment/main.tf: test/cluster.test.js compares them
// The folder in cluster/: the name of the release, and the namespace. For Argo CD, both are part of the names in it.
export const CHARTS = {
  base: ['base', 'argocd'],
  'argo-cd': ['argocd', 'argocd'],
  applications: ['applications', 'argocd'],
  'external-secrets': ['external-secrets', 'external-secrets'],
  'envoy-gateway': ['envoy-gateway', 'envoy-gateway-system'],
  'argo-rollouts': ['argo-rollouts', 'argo-rollouts'],
  prometheus: ['prometheus', 'prometheus'],
  'notes-api': ['notes-api', 'notes-api'],
  'incident-ai': ['incident-ai', 'incident-ai'],
};
export const folder = fileURLToPath(new URL('../cluster', import.meta.url));

// The image of a tool, which .github/tools/Dockerfile pins by digest.
export function imageOf(name) {
  const text = readFileSync(new URL('../.github/tools/Dockerfile', import.meta.url), 'utf8');
  const image = new RegExp(`^FROM (\\S+@sha256:[0-9a-f]{64}) AS ${name}$`, 'm').exec(text)?.[1];
  if (!image) throw new Error(`${name} is not pinned by digest`);
  return image;
}

// Runs a tool without network, rights or access to anything but the given folders, which it can only read.
export function runLocked(tool, folders, args, { input, entrypoint, run = spawnSync } = {}) {
  const { status, stdout, stderr, error } = run('docker', [
    'run', '--rm', '--init', '--interactive', '--network', 'none', '--read-only', '--tmpfs', '/tmp', '-e', 'HOME=/tmp',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
    ...Object.entries(folders).flatMap(([target, source]) => ['--mount', `type=bind,src=${source},dst=${target},readonly`]),
    ...(entrypoint ? ['--entrypoint', entrypoint] : []), imageOf(tool), ...args,
  ], { encoding: 'utf8', input, timeout: 120_000, maxBuffer: 2 ** 28 });
  if (error) throw new Error(`${tool} did not run: ${error.message}`);
  return { status, stdout, stderr };
}

// settings: values that are not in git. more: other options of helm, such as --show-only.
export function render(chart, settings = {}, more = [], run = spawnSync) {
  const [release, namespace] = CHARTS[chart];
  const values = Object.entries(settings).flatMap(([key, value]) => ['--set-literal', `${key}=${value}`]);
  const { status, stdout, stderr } = runLocked('helm', { '/cluster': folder }, [
    'template', release, `/cluster/${chart}`, '--namespace', namespace, '--kube-version', KUBERNETES, '--include-crds',
    ...(['notes-api', 'incident-ai'].includes(chart) ? ['--values', `/cluster/${chart}/version.yaml`] : []), ...values, ...more,
  ], { run });
  if (status !== 0) throw new Error(`helm could not render ${chart}: ${stderr.trim()}`);
  return stdout;
}
