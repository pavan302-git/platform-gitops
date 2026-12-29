// Runs scripts/environment.js against a pretend AWS, a pretend Terraform and a pretend GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAws } from '../scripts/check-foundation.js';
import {
  createEnvironment, createTerraform, decide, isExpired, namesToHide, passOn, readSchedule, UNTIL, waitUntilOver,
} from '../scripts/environment.js';
import { readIncidentAi, readVersion } from '../scripts/version.js';
import { readTemplate } from './cloudformation.js';

const NOW = Date.parse('2026-01-31T12:00:00Z');
const LATER = '2026-01-31T13:00:00Z'; // 1 hour ahead, what "up" writes
const EARLIER = '2026-01-31T11:00:00Z';
const VERSION = 'a1'.repeat(20);
const OTHER_APP = 'c3'.repeat(20); // the version of incident-ai
const OLDER = 'b2'.repeat(20); // a version that the registry does not have
// The same order on every computer, whatever its language.
const byText = (one, other) => (one < other ? -1 : Number(one > other));

const BY_NAME = ['cluster', 'nodegroup', 'db-instance', 'db-subnet-group'];
const network = [
  ['vpc', 1], ['subnet', 4], ['internet-gateway', 1], ['route-table', 1], ['security-group', 1], ['security-group-rule', 1],
  ...BY_NAME.map((type) => [type, 1]),
].flatMap(([type, number]) => Array.from({ length: number }, (_, index) => ({ type, id: `${type}-${index}` })));
const inAws = (expiresAt, resources = network) => resources.map((each) => ({ ...each, expiresAt }));
const inState = (expiresAt) => ({
  version: 4,
  resources: [
    { mode: 'managed', type: 'aws_vpc', name: 'this', instances: [{ attributes: { tags: { 'expires-at': expiresAt } } }] },
    { mode: 'managed', type: 'aws_route_table_association', name: 'public', instances: [{ attributes: { id: 'x' } }] },
  ],
});
const EMPTY_STATE = { version: 4, resources: [] };

// Terraform creates and removes resources in the pretend AWS, unless a test says what else it does.
const LISTS = {
  'describe-vpcs': ['vpc', 'Vpcs', 'VpcId'],
  'describe-subnets': ['subnet', 'Subnets', 'SubnetId'],
  'describe-internet-gateways': ['internet-gateway', 'InternetGateways', 'InternetGatewayId'],
  'describe-route-tables': ['route-table', 'RouteTables', 'RouteTableId'],
  'describe-security-groups': ['security-group', 'SecurityGroups', 'GroupId'],
  'describe-security-group-rules': ['security-group-rule', 'SecurityGroupRules', 'SecurityGroupRuleId'],
};
const OUR_TAGS = ['--filters', 'Name=tag:project,Values=notes-api', 'Name=tag:layer,Values=temporary'];
const IN_OUR_VPC = 'Name=vpc-id,Values=vpc-0';
const refusal = (code) => Object.assign(new Error(`could not check: An error occurred (${code})`), { code });

// What EKS and RDS create for us, without our tags.
const related = () => ({
  nodes: ['i-0', 'i-1', 'i-2'].map((InstanceId, index) => ({
    InstanceId, State: { Name: 'running' }, BlockDeviceMappings: [{ Ebs: { VolumeId: `vol-${index}` } }],
  })),
  interfaces: ['eni-0'],
  groups: [
    { GroupId: 'sg-default', GroupName: 'default', IpPermissions: [{ UserIdGroupPairs: [{ GroupId: 'sg-default' }] }] },
    { GroupId: 'sg-eks', GroupName: 'eks-cluster-sg-notes-api-1', IpPermissions: [{ UserIdGroupPairs: [{ GroupId: 'sg-eks' }], IpRanges: [] }] },
    { GroupId: 'security-group-0', GroupName: 'notes-api-database', IpPermissions: [] },
  ],
  volumes: ['vol-0', 'vol-1', 'vol-2'],
  tagOnVolumes: true, // whether the disks have the tag of EKS
  snapshots: [],
  backups: [],
  secrets: ['rds!db-ours'],
});
const nothingRelated = () => ({ nodes: [], interfaces: [], groups: [], volumes: [], snapshots: [], backups: [], secrets: [] });
const secret = (Name, owner = 'notes-api') => ({
  Name, ARN: `arn-of-${Name}`, Tags: [{ Key: 'aws:rds:primaryDBInstanceArn', Value: `arn:aws:rds:us-east-2:ACCOUNT:db:${owner}` }],
});
const tagsOf = ({ expiresAt }) => Object.entries({ project: 'notes-api', layer: 'temporary', 'expires-at': expiresAt })
  .filter(([, Value]) => Value !== undefined).map(([Key, Value]) => ({ Key, Value }));

// changes: what an answer of EKS or RDS says differently, by type. left: what is related to us in AWS.
// broken: AWS refuses this one command.
function pretend({
  resources = [], state, schedule = 'active', reader, version = () => VERSION, before = version, incidentAi = () => ({ version: OTHER_APP, before: OTHER_APP }), noAi = false, extraTags = [], now = () => NOW, clock = () => 0, changes = {}, broken,
  left = resources.length > 1 ? related() : nothingRelated(), ...terraformDoes
} = {}) {
  const world = { resources, state, changes, left, commands: [], sleeps: 0, logs: [], passedOn: [] };
  const byName = {
    'describe-cluster': ['cluster', ['--name', 'notes-api'], 'ResourceNotFoundException',
      (tags, change) => ({ cluster: { status: 'ACTIVE', tags, ...change } })],
    'describe-nodegroup': ['nodegroup', ['--cluster-name', 'notes-api', '--nodegroup-name', 'notes-api'],
      // The address of a group ends in an id, and without the group there is none. So AWS could refuse this question.
      'AccessDeniedException',
      (tags, change) => ({ nodegroup: { status: 'ACTIVE', tags, health: { issues: [] }, resources: { autoScalingGroups: [{ name: 'eks-1' }] }, ...change } })],
    'describe-db-instances': ['db-instance', ['--db-instance-identifier', 'notes-api'], 'DBInstanceNotFound',
      (_, change, TagList) => ({
        DBInstances: [{
          DBInstanceStatus: 'available', TagList, PubliclyAccessible: false, StorageEncrypted: true, BackupRetentionPeriod: 0,
          MasterUserSecret: { SecretArn: 'arn-of-rds!db-ours' }, ...change,
        }],
      })],
    'describe-db-subnet-groups': ['db-subnet-group', ['--db-subnet-group-name', 'notes-api'], 'DBSubnetGroupNotFoundFault',
      () => ({ DBSubnetGroups: [{ DBSubnetGroupName: 'notes-api' }] })],
  };
  const relatedTo = {
    'list-nodegroups': (args) => {
      assert.deepEqual(args, ['--cluster-name', 'notes-api']);
      const has = (wanted) => world.resources.some(({ type }) => type === wanted);
      if (!has('cluster') && !has('nodegroup')) throw refusal('ResourceNotFoundException');
      return { nodegroups: has('nodegroup') ? ['notes-api'] : [] };
    },
    'describe-instances': ([filters, vpc, states]) => {
      assert.deepEqual([filters, vpc, states],
        ['--filters', IN_OUR_VPC, 'Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped']);
      return { Reservations: world.left.nodes.map((node) => ({ Instances: [node] })) };
    },
    'describe-network-interfaces': (args) => {
      assert.deepEqual(args, ['--filters', IN_OUR_VPC]);
      return { NetworkInterfaces: world.left.interfaces.map((each) => (typeof each === 'string' ? { NetworkInterfaceId: each } : each)) };
    },
    'describe-volumes': ([, filter]) => {
      const ids = filter === 'Name=tag:eks:cluster-name,Values=notes-api'
        ? world.left.volumes.filter(() => world.left.tagOnVolumes)
        : world.left.volumes.filter((id) => /^Name=volume-id,Values=(.*)$/.exec(filter)[1].split(',').includes(id));
      return { Volumes: ids.map((VolumeId) => ({ VolumeId })) };
    },
    'describe-db-snapshots': (args) => {
      assert.deepEqual(args, ['--db-instance-identifier', 'notes-api']);
      return { DBSnapshots: world.left.snapshots.map((DBSnapshotIdentifier) => ({ DBSnapshotIdentifier })) };
    },
    'describe-db-instance-automated-backups': (args) => {
      assert.deepEqual(args, ['--db-instance-identifier', 'notes-api']);
      return { DBInstanceAutomatedBackups: world.left.backups.map((DbiResourceId) => ({ DbiResourceId })) };
    },
    'list-secrets': () => ({ SecretList: world.left.secrets.map((each) => (typeof each === 'string' ? secret(each) : each)) }),
    'describe-secret': ([, arn]) => {
      if (world.left.oldSecrets?.includes(arn)) throw refusal('ResourceNotFoundException');
      return { ARN: arn, ...world.left.settings };
    },
    'describe-images': (args) => {
      if (args[3] === `imageTag=${OLDER}`) throw refusal('ImageNotFoundException');
      if (args[1] === 'incident-ai') {
        assert.deepEqual(args.slice(2), ['--image-ids', `imageTag=${OTHER_APP}`]);
        if (noAi) throw refusal('ImageNotFoundException');
        return { imageDetails: [{}] };
      }
      assert.deepEqual(args, ['--repository-name', 'notes-api', '--image-ids', `imageTag=${VERSION}`]);
      if (terraformDoes.image instanceof Error) throw terraformDoes.image;
      return terraformDoes.image ?? { imageDetails: [{}] };
    },
    'describe-scaling-activities': (args) => {
      assert.deepEqual(args, ['--auto-scaling-group-name', 'eks-1']);
      return { Activities: world.activities ?? [] };
    },
  };
  const aws = (service, command, ...args) => {
    if (world.failure) throw world.failure;
    world.onAsk?.(command);
    if (command === (world.broken ?? broken)) throw refusal('AccessDenied');
    if (command in byName) {
      const [type, expected, none, answer] = byName[command];
      assert.deepEqual(args, expected);
      const found = world.resources.find((each) => each.type === type);
      if (!found) throw refusal(none);
      return answer(Object.fromEntries(tagsOf(found).map(({ Key, Value }) => [Key, Value])), world.changes[type], tagsOf(found));
    }
    if (command in relatedTo) return relatedTo[command](args);
    if (command === 'describe-security-groups' && args[1] === IN_OUR_VPC) return { SecurityGroups: world.left.groups };
    if (command in LISTS) {
      assert.deepEqual(args, OUR_TAGS);
      const [type, name, idName] = LISTS[command];
      return { [name]: world.resources.filter((each) => each.type === type).map((each) => ({ [idName]: each.id, Tags: tagsOf(each) })) };
    }
    if (command === 'describe-tags') {
      assert.deepEqual(args, ['--filters', 'Name=key,Values=project,layer,expires-at']);
      return {
        Tags: [...extraTags, ...world.resources.filter(({ type }) => !BY_NAME.includes(type)).flatMap((each) =>
          tagsOf(each).map((tag) => ({ ResourceId: each.id, ResourceType: each.type, ...tag })))],
      };
    }
    if (command === 'list-objects-v2') return world.state ? { Contents: [{ Key: 'environment.tfstate' }] } : {};
    if (command === 'cp') return world.state;
    throw new Error(`unexpected: ${service} ${command}`);
  };
  const normal = {
    apply(args) {
      const expiresAt = args.find((arg) => arg.startsWith('-var=expires_at=')).split('=')[2];
      Object.assign(world, { resources: inAws(expiresAt), state: inState(expiresAt), left: related() });
      return 0;
    },
    plan: () => 0,
    destroy() {
      if (world.state?.resources.length) Object.assign(world, { resources: [], left: nothingRelated() });
      world.state = EMPTY_STATE;
      return 0;
    },
  };
  const terraform = (command, ...args) => {
    world.commands.push([command, ...args].join(' '));
    return (terraformDoes[command] ?? normal[command])(args, world);
  };
  const environment = createEnvironment({
    account: 'ACCOUNT', aws, terraform, reader, version, before, incidentAi, now, clock,
    schedule: async () => { if (schedule instanceof Error) throw schedule; return schedule; },
    sleep: async (duration) => { world.sleeps += 1; terraformDoes.onSleep?.(world, duration); },
    log: (line) => world.logs.push(line),
    passOn: (...output) => { if (terraformDoes.passOn) terraformDoes.passOn(); world.passedOn.push(output); },
  });
  const ran = () => world.commands.map((command) => command.split(' ')[0]);
  return { world, environment, ran };
}

test('a time is expired from the exact moment on, and whenever it is in doubt', () => {
  for (const [expiresAt, expected] of [
    ['2026-01-31T12:00:01Z', false],
    ['2026-01-31T12:00:00Z', true],
    ['2026-01-31T11:59:59Z', true],
    [LATER, false],
    ['2026-01-31T16:00:00Z', false], // exactly 4 hours ahead
    ['2026-01-31T16:00:01Z', true],
    ['2027-01-31T12:30:00Z', true],
    [undefined, true],
    [null, true],
    ['', true],
    ['soon', true],
    ['2026-01-31T13:00:00', true], // no time zone
    ['2026-01-31T13:00:00+00:00', true],
    ['2026-01-32T13:00:00Z', true],
  ]) {
    assert.equal(isExpired(expiresAt, NOW), expected, String(expiresAt));
  }
  // A day that does not exist, which Date.parse can move to the next month.
  assert.equal(isExpired('2026-02-31T13:00:00Z', Date.parse('2026-03-03T12:00:00Z')), true);
});

test('the decision uses the tags, the state, or both', () => {
  const tagged = (expiresAt) => [{ id: 'vpc-0', expiresAt }];
  const recorded = (expiresAt) => [{ id: 'aws_vpc.this', canHaveTags: true, expiresAt }];
  const association = { id: 'aws_route_table_association.public', canHaveTags: false };
  for (const [found, expected] of [
    [{ tagged: [], recorded: [] }, 'nothing'],
    [{ tagged: tagged(LATER), recorded: recorded(LATER) }, 'keep'],
    [{ tagged: tagged(EARLIER), recorded: recorded(EARLIER) }, 'remove'],
    [{ tagged: tagged(undefined), recorded: recorded(LATER) }, 'remove'],
    // State without resources.
    [{ tagged: [], recorded: recorded(LATER) }, 'keep'],
    [{ tagged: [], recorded: recorded(EARLIER) }, 'remove'],
    [{ tagged: [], recorded: [association] }, 'remove'],
    [{ tagged: [], recorded: [association, ...recorded(LATER)] }, 'keep'],
    // Resources without state.
    [{ tagged: tagged(LATER), recorded: [] }, 'keep'],
    [{ tagged: tagged(EARLIER), recorded: [] }, 'remove'],
    // One of several is enough.
    [{ tagged: [...tagged(LATER), ...tagged(EARLIER)], recorded: [] }, 'remove'],
  ]) {
    assert.equal(decide(found, NOW), expected, JSON.stringify(found));
  }
});

test('remove-expired removes only what is expired', async () => {
  for (const [expiresAt, commands] of [[LATER, []], [EARLIER, ['destroy']], [undefined, ['destroy']]]) {
    const { world, environment, ran } = pretend({ resources: inAws(expiresAt), state: inState(expiresAt) });
    assert.equal(await environment.decideNow(), commands.length ? 'remove' : 'keep');
    assert.deepEqual(ran(), [], 'looking changes nothing');
    await environment.removeExpired();
    assert.deepEqual(ran(), commands);
    assert.equal(world.resources.length, commands.length ? 0 : network.length);
  }
  const { environment, ran } = pretend();
  await environment.removeExpired();
  assert.deepEqual(ran(), [], 'nothing exists');
});

test('remove-expired looks again after the queue, because "up" can have made a new environment', async () => {
  const { world, environment, ran } = pretend({ resources: inAws(EARLIER), state: inState(EARLIER) });
  assert.equal(await environment.decideNow(), 'remove');
  Object.assign(world, { resources: inAws(LATER), state: inState(LATER) });
  await environment.removeExpired();
  assert.deepEqual(ran(), []);
});

test('expired resources without state: red, with their ids', async () => {
  const { environment } = pretend({ resources: inAws(EARLIER) });
  await assert.rejects(environment.removeExpired(), /AWS still has: vpc vpc-0, subnet subnet-0.*README/);
});

test('when AWS does not answer, every operation is red and Terraform changes nothing', async () => {
  for (const operation of ['removeExpired', 'up', 'verify', 'decideNow']) {
    const { world, environment, ran } = pretend({ resources: inAws(EARLIER), state: inState(EARLIER) });
    world.failure = new Error('could not check: RequestTimeout');
    await assert.rejects(async () => environment[operation](), /could not check/, operation);
    assert.deepEqual(ran(), [], operation);
  }
  const { world, environment } = pretend();
  world.failure = new Error('could not check: RequestTimeout');
  await assert.rejects(environment.down(), /could not check/);
});

test('an answer that is not a list of tags, or a state of another form, is not "nothing"', async () => {
  const none = {
    'describe-vpcs': { Vpcs: [] }, 'describe-subnets': { Subnets: [] }, 'describe-route-tables': { RouteTables: [] },
    'describe-internet-gateways': { InternetGateways: [] }, 'describe-tags': { Tags: [] },
    'describe-security-groups': { SecurityGroups: [] }, 'describe-security-group-rules': { SecurityGroupRules: [] },
    'describe-volumes': { Volumes: [] }, 'describe-db-snapshots': { DBSnapshots: [] },
    'describe-db-instance-automated-backups': { DBInstanceAutomatedBackups: [] }, 'list-secrets': { SecretList: [] },
  };
  const named = {
    'describe-cluster': 'ResourceNotFoundException', 'list-nodegroups': 'ResourceNotFoundException',
    'describe-db-instances': 'DBInstanceNotFound', 'describe-db-subnet-groups': 'DBSubnetGroupNotFoundFault',
  };
  const read = (answers) => createEnvironment({
    account: 'ACCOUNT', now: () => NOW, log() {}, sleep: async () => {},
    aws(_, command) {
      if (answers[command]) return answers[command];
      if (command in named) throw refusal(named[command]);
      return {};
    },
  }).decideNow();
  assert.equal(await read(none), 'nothing');
  for (const command of Object.keys(named)) {
    await assert.rejects(read({ ...none, [command]: {} }), new RegExp(`did not answer ${command} with a`), command);
  }
  const group = { 'list-nodegroups': { nodegroups: ['notes-api'] }, 'describe-nodegroup': {} };
  await assert.rejects(read({ ...none, ...group }), /did not answer describe-nodegroup with a nodegroup/);
  for (const [answer, expected] of [
    ...Object.keys(none).map((command) => [{ ...none, [command]: {} }, new RegExp(`did not answer ${command} with a list`)]),
    [{ ...none, 'list-objects-v2': { Contents: [{ Key: 'environment.tfstate' }] }, cp: {} }, /unknown form/],
    [{ ...none, 'list-objects-v2': { Contents: [{ Key: 'environment.tfstate' }] }, cp: { version: 5, resources: [] } }, /unknown form/],
  ]) {
    await assert.rejects(read(answer), expected);
  }
});

test('an empty bucket, for which the AWS command line prints nothing, means that there is no state', async () => {
  const lists = {
    'describe-volumes': 'Volumes', 'describe-db-snapshots': 'DBSnapshots', 'list-secrets': 'SecretList',
    'describe-db-instance-automated-backups': 'DBInstanceAutomatedBackups',
    'describe-tags': 'Tags', ...Object.fromEntries(Object.entries(LISTS).map(([command, [, name]]) => [command, name])),
  };
  // These four are asked by name, and AWS answers with an error when there is none.
  const errors = {
    'describe-cluster': 'ResourceNotFoundException', 'list-nodegroups': 'ResourceNotFoundException',
    'describe-db-instances': 'DBInstanceNotFound', 'describe-db-subnet-groups': 'DBSubnetGroupNotFoundFault',
  };
  const aws = createAws((_, [, command]) => {
    if (command in errors) return { status: 254, stderr: `An error occurred (${errors[command]}) when calling X: No.` };
    return { status: 0, stdout: command === 'list-objects-v2' ? '' : JSON.stringify({ [lists[command]]: [] }) };
  });
  assert.equal(await createEnvironment({ account: 'ACCOUNT', aws, now: () => NOW, log() {} }).decideNow(), 'nothing');
});

test('only resources with both of our tags are ours', async () => {
  const other = (id, Key, Value) => ({ ResourceId: id, ResourceType: id.split('-')[0], Key, Value });
  const { environment } = pretend({
    extraTags: [
      other('natgateway-permanent', 'project', 'notes-api'), other('natgateway-permanent', 'layer', 'permanent'),
      other('natgateway-other', 'project', 'other'), other('natgateway-other', 'layer', 'temporary'),
    ],
  });
  assert.equal(await environment.decideNow(), 'nothing');
  await environment.down();

  const unexpected = [other('natgateway-ours', 'project', 'notes-api'), other('natgateway-ours', 'layer', 'temporary')];
  await assert.rejects(pretend({ extraTags: unexpected }).environment.down(), /AWS still has: natgateway natgateway-ours/);
});

test('a deleted VPC that is still in the list of tags does not count', async () => {
  const { environment } = pretend({
    extraTags: tagsOf({ expiresAt: EARLIER }).map((tag) => ({ ResourceId: 'vpc-deleted', ResourceType: 'vpc', ...tag })),
  });
  assert.equal(await environment.decideNow(), 'nothing');
  await environment.down();
});

test('up creates the environment for exactly 1 hour, and checks it', async () => {
  const { world, environment, ran } = pretend();
  await environment.up();
  assert.deepEqual(ran(), ['apply', 'plan']);
  assert.deepEqual(new Set(world.resources.map(({ expiresAt }) => expiresAt)), new Set([LATER]));
});

test('the check of up does not see a change when AWS returns the setting of the DNS server as the same JSON in another form', () => {
  const [coredns] = /^resource "aws_eks_addon" "coredns" \{[^]*?^\}/m.exec(readFileSync(new URL('../environment/main.tf', import.meta.url), 'utf8'));
  assert.match(coredns, /^ {2}lifecycle \{\n {4}ignore_changes = \[configuration_values\]\n {2}\}$/m); // only this one
});

test('up passes on exactly the time that it wrote into the tags', async () => {
  let time = NOW;
  const { world, environment } = pretend({ now: () => { time += 1500; return time; } });
  await environment.up();
  const [expiresAt, ...others] = new Set(world.resources.map((each) => each.expiresAt));
  assert.deepEqual(others, []);
  assert.deepEqual(world.passedOn, [['expires-at', expiresAt]]);
});

test('up passes on the time before it creates anything, so that the removal also runs when it breaks off', async () => {
  let passedOnBefore;
  const { environment } = pretend({ apply(_, world) { passedOnBefore = [...world.passedOn]; throw new Error('broken off'); } });
  await assert.rejects(environment.up());
  assert.deepEqual(passedOnBefore, [['expires-at', LATER]]);
});

test('a refused up passes on nothing, so nobody waits for a running environment and removes it', async () => {
  for (const [name, found] of Object.entries({
    'something exists': { resources: inAws(LATER), state: inState(LATER) },
    'the schedule is off': { schedule: 'disabled_manually' },
    'AWS does not answer': { broken: 'describe-cluster' },
  })) {
    const { environment, world, ran } = pretend(found);
    await assert.rejects(environment.up(), undefined, name);
    assert.deepEqual([world.passedOn, ran()], [[], []], name);
  }
});

test('up passes on no time when it fails, and removes the environment when it cannot pass it on', async () => {
  // GitHub uses the last value: an empty one is none.
  const lastOf = ({ passedOn }) => passedOn.at(-1);
  const failed = pretend({ plan: () => 2 });
  await assert.rejects(failed.environment.up(), /what it created is removed/);
  assert.deepEqual(lastOf(failed.world), ['expires-at', '']);

  // But if something is left, "remove" must try again after the hour.
  const stuck = pretend({ plan: () => 2, destroy: () => 1 });
  await assert.rejects(stuck.environment.up(), /Removing it failed too/);
  assert.deepEqual(lastOf(stuck.world), ['expires-at', LATER]);

  const { world, environment } = pretend({ passOn() { throw new Error('disk full'); } });
  await assert.rejects(environment.up(), /what it created is removed: disk full/);
  assert.deepEqual(world.resources, []);
});

test('what is passed on is a line in the file that GitHub names', () => {
  const folder = mkdtempSync(join(tmpdir(), 'environment-'));
  try {
    const env = { GITHUB_OUTPUT: join(folder, 'output') };
    passOn('expires-at', LATER, env);
    passOn('expired', true, env);
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), `expires-at=${LATER}\nexpired=true\n`);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

// A pretend clock, which only moves while waiting. early: how much too early the timer ends, once.
async function waitFor(expiresAt, early = 0) {
  let time = NOW;
  const sleeps = [];
  const logs = [];
  await waitUntilOver(expiresAt, {
    now: () => time, log: (line) => logs.push(line),
    async sleep(duration) { sleeps.push(duration); time += duration - early; early = 0; },
  });
  return { sleeps, logs };
}

test('wait sleeps until 1 minute after the hour, and shows the time', async () => {
  const { sleeps, logs } = await waitFor(LATER);
  assert.deepEqual(sleeps, [61 * 60_000]);
  assert.match(logs.join(), new RegExp(LATER));
  // A timer can end a moment too early.
  assert.deepEqual((await waitFor(LATER, 5)).sleeps, [61 * 60_000, 5]);
  assert.deepEqual((await waitFor('2026-01-31T16:00:00Z')).sleeps, [241 * 60_000], 'exactly 4 hours ahead');
});

test('wait does not sleep when the hour is already over', async () => {
  assert.deepEqual((await waitFor(EARLIER)).sleeps, []);
  assert.deepEqual((await waitFor('2026-01-31T11:59:00Z')).sleeps, [], 'exactly 1 minute ago');
  assert.deepEqual((await waitFor('2026-01-31T11:59:30Z')).sleeps, [30_000], 'only the rest of the minute');
});

test('wait is red at once without a time, with an unreadable one, and with one more than 4 hours ahead', async () => {
  const sleep = () => assert.fail('it must not sleep');
  for (const [expiresAt, expected] of [
    [undefined, /no readable time/],
    ['', /no readable time/],
    ['soon', /no readable time/],
    ['2026-01-31T13:00:00', /no readable time/],
    ['2026-02-31T13:00:00Z', /no readable time/],
    ['x\n::warning::y', /^Error: [^\n]*$/], // never a second line, which GitHub could read as a command
    ['2026-01-31T16:00:01Z', /more than 4 hours ahead/],
    ['2027-01-31T12:30:00Z', /more than 4 hours ahead/],
  ]) {
    await assert.rejects(waitUntilOver(expiresAt, { now: () => NOW, sleep, log() {} }), expected, String(expiresAt));
  }
});

test('the command "wait" reads the time from EXPIRES_AT and needs nothing of AWS', () => {
  const script = fileURLToPath(new URL('../scripts/environment.js', import.meta.url));
  const run = (EXPIRES_AT) => {
    const { AWS_ACCOUNT_ID, ...env } = process.env;
    return spawnSync(process.execPath, [script, 'wait'], { env: { ...env, EXPIRES_AT }, encoding: 'utf8' });
  };
  const over = run(EARLIER);
  assert.equal(over.status, 0, over.stdout + over.stderr);
  assert.match(over.stdout, /WAIT PASSED/);
  const missing = run('');
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^::error::.*no readable time/m);
});

test('up refuses when remove-expired is not on, and says how to switch it on', async () => {
  for (const schedule of ['disabled_inactivity', 'disabled_manually', 'unknown']) {
    const { environment, ran } = pretend({ schedule });
    await assert.rejects(environment.up(), /refuses.*remove-expired is off.*Enable workflow/);
    assert.deepEqual(ran(), []);
  }
  const { environment, ran } = pretend({ schedule: new Error('could not check whether remove-expired is on') });
  await assert.rejects(environment.up(), /could not check/);
  assert.deepEqual(ran(), []);
});

test('up refuses when anything exists, so it never extends the time and never removes it', async () => {
  for (const [name, found] of Object.entries({
    'a running environment': { resources: inAws(LATER), state: inState(LATER) },
    'one resource without state': { resources: inAws(LATER, network.slice(0, 1)) },
    'only the state': { state: inState(LATER) },
  })) {
    const { environment, ran } = pretend(found);
    await assert.rejects(environment.up(), /up refuses: something exists already/, name);
    assert.deepEqual(ran(), [], name);
  }
  // The state file that "down" leaves behind contains nothing.
  await pretend({ state: EMPTY_STATE }).environment.up();
});

test('when up fails, it removes what it created and stays red', async () => {
  const partly = (_, world) => {
    Object.assign(world, { resources: inAws(LATER, network.slice(0, 3)), state: inState(LATER) });
    return 1;
  };
  for (const [name, does, expected] of [
    ['creating stops halfway', { apply: partly }, /what it created is removed: terraform apply failed/],
    ['the check finds a difference', { plan: () => 2 }, /what it created is removed: AWS is not as environment/],
    ['the check cannot run', { plan: () => 1 }, /what it created is removed: could not check/],
  ]) {
    const { world, environment, ran } = pretend(does);
    await assert.rejects(environment.up(), expected, name);
    assert.equal(ran().at(-1), 'destroy', name);
    assert.deepEqual(world.resources, [], name);
  }
  const { environment } = pretend({ apply: partly, destroy: () => 1 });
  await assert.rejects(environment.up(), /terraform apply failed.*Removing it failed too: AWS still has: vpc vpc-0/);
});

test('down fails when AWS still lists one resource, although Terraform reports success', async () => {
  const left = inAws(LATER, [{ type: 'subnet', id: 'subnet-left' }]);
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER),
    destroy(_, all) { Object.assign(all, { resources: left, left: nothingRelated() }); return 0; },
  });
  await assert.rejects(environment.down(), /AWS still has: subnet subnet-left/);
  assert.equal(world.sleeps, 5, 'it asked more than once');
});

test('down passes with nothing to remove, and when the list of AWS is a moment late', async () => {
  await pretend().environment.down();
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER), destroy: () => 0,
    onSleep(all) { Object.assign(all, { resources: [], left: nothingRelated() }); },
  });
  await environment.down();
  assert.equal(world.sleeps, 1);
});

test('down is red when Terraform fails, also if AWS lists nothing, and names the lock', async () => {
  const { environment } = pretend({ destroy: () => 1 });
  await assert.rejects(environment.down(), /terraform destroy failed.*locked.*README/);
});

// One case for each kind that the contract names. Terraform reports success, and exactly this is left.
const leftovers = {
  'the cluster': [{ resources: ['cluster'] }, /cluster notes-api \(ACTIVE\)/],
  'a cluster that is still being deleted': [{ resources: ['cluster'], changes: { cluster: { status: 'DELETING' } } }, /cluster notes-api \(DELETING\)/],
  'the group of nodes': [{ resources: ['nodegroup'] }, /nodegroup notes-api/],
  'a node': [{ resources: ['vpc'], left: { nodes: [{ InstanceId: 'i-9', State: { Name: 'shutting-down' } }] } }, /instance i-9/],
  'a disk with the tag of EKS': [{ left: { volumes: ['vol-9'], tagOnVolumes: true } }, /volume vol-9/],
  'a disk without any tag, that a node had': [{ left: { volumes: ['vol-1'], tagOnVolumes: false } }, /volume vol-1/],
  'a network interface of EKS': [{ resources: ['vpc'], left: { interfaces: ['eni-9'] } }, /network-interface eni-9/],
  'a load balancer that something in the cluster made': [{
    resources: ['vpc'],
    left: { interfaces: [{ NetworkInterfaceId: 'eni-9', Description: 'ELB net/k8s-envoy/1' }], groups: [{ GroupId: 'sg-9', GroupName: 'k8s-elb-1' }] },
  }, /network-interface eni-9 \(ELB net\/k8s-envoy\/1\), security-group sg-9/],
  'a firewall group of EKS': [{ resources: ['vpc'], left: { groups: [{ GroupId: 'sg-9', GroupName: 'eks-cluster-sg-1' }] } }, /security-group sg-9/],
  'the database': [{ resources: ['db-instance'] }, /db-instance notes-api \(available\)/],
  'a database that is still being deleted': [
    { resources: ['db-instance'], changes: { 'db-instance': { DBInstanceStatus: 'deleting' } } }, /db-instance notes-api \(deleting\)/],
  'the subnets of the database': [{ resources: ['db-subnet-group'] }, /db-subnet-group notes-api/],
  'a snapshot': [{ left: { snapshots: ['snapshot-9'] } }, /db-snapshot snapshot-9/],
  'a backup': [{ left: { backups: ['db-9'] } }, /db-backup db-9/],
  'the secret with the password': [{ left: { secrets: ['rds!db-ours'] } }, /secret rds!db-ours/],
  'a secret of RDS that names no database': [{ left: { secrets: [{ Name: 'rds!db-9', ARN: 'x' }] } }, /secret rds!db-9/],
};
for (const [name, [{ resources = [], changes = {}, left = {} }, expected]] of Object.entries(leftovers)) {
  test(`down is red, and the next runs too, when AWS still has ${name}`, async () => {
    const rest = network.filter(({ type }) => resources.includes(type));
    const { environment } = pretend({
      resources: inAws(LATER), state: inState(LATER),
      destroy(_, world) {
        Object.assign(world, { resources: inAws(LATER, rest), changes, left: { ...nothingRelated(), ...left }, state: EMPTY_STATE });
        return 0;
      },
    });
    await assert.rejects(environment.down(), (error) => {
      assert.match(error.message, /^AWS still has: /);
      assert.match(error.message, expected);
      return true;
    });
    assert.notEqual(await environment.decideNow(), 'nothing');
    await assert.rejects(environment.up(), /up refuses: something exists already/);
  });
}

test('what belongs to others, or is already gone, does not count as left', async () => {
  const { environment } = pretend({
    left: {
      ...nothingRelated(), volumes: ['vol-other'], tagOnVolumes: false,
      secrets: [secret('rds!db-other', 'other'), { Name: 'other', ARN: 'x' }, 'rds!db-gone'],
      oldSecrets: ['arn-of-rds!db-gone'], // the list of AWS can be 5 minutes old
    },
  });
  assert.equal(await environment.decideNow(), 'nothing');
  await environment.down();
  // A secret that waits for its deletion cannot be read and costs nothing.
  const deleted = { ...nothingRelated(), secrets: ['rds!db-ours'], settings: { DeletedDate: '2026-01-31' } };
  await pretend({ left: deleted }).environment.down();
});

test('nodes, disks and secrets have no time, so they never make a running environment expire', async () => {
  const { environment } = pretend({ resources: inAws(LATER), state: inState(LATER) });
  assert.equal(await environment.decideNow(), 'keep');
  // The time of the cluster and of the database counts, like every other one.
  for (const type of ['cluster', 'nodegroup', 'db-instance']) {
    const resources = network.map((each) => ({ ...each, expiresAt: each.type === type ? EARLIER : LATER }));
    assert.equal(await pretend({ resources, state: inState(LATER) }).environment.decideNow(), 'remove', type);
  }
});

// Every command that looking at a complete environment needs.
const QUESTIONS = [
  ...Object.keys(LISTS), 'describe-tags', 'describe-cluster', 'list-nodegroups', 'describe-nodegroup', 'describe-db-instances',
  'describe-db-subnet-groups', 'describe-instances', 'describe-network-interfaces', 'describe-volumes', 'describe-db-snapshots',
  'describe-db-instance-automated-backups', 'list-secrets', 'describe-secret', 'list-objects-v2', 'cp',
];

test('the list of questions is complete', async () => {
  const { environment, world } = pretend({ resources: inAws(LATER), state: inState(LATER) });
  const asked = new Set();
  world.onAsk = (command) => asked.add(command);
  assert.equal(await environment.decideNow(), 'keep');
  assert.deepEqual([...asked].sort(byText), [...QUESTIONS].sort(byText));
});

for (const broken of QUESTIONS) {
  test(`without an answer to ${broken}, what is expired is still removed, and a running environment is not`, async () => {
    const expired = pretend({ resources: inAws(EARLIER), state: inState(EARLIER), broken });
    assert.equal(await expired.environment.decideNow(), 'remove');
    assert.equal(expired.world.sleeps, 0, 'one expired time is enough');
    assert.match(expired.world.logs.join('\n'), /could not check.*AccessDenied/);
    await expired.environment.removeExpired().catch(() => {}); // red or not is the matter of "down"
    assert.deepEqual(expired.ran(), ['destroy']);

    const running = pretend({ resources: inAws(LATER), state: inState(LATER), broken });
    await assert.rejects(running.environment.decideNow(), /could not decide.*could not check/);
    assert.equal(running.world.sleeps, 5);
    await assert.rejects(running.environment.removeExpired(), /could not decide.*could not check/);
    await assert.rejects(running.environment.up(), /could not check/);
    assert.deepEqual([running.ran(), running.world.passedOn], [[], []]);

    // Answers after a moment.
    const late = pretend({ resources: inAws(LATER), state: inState(LATER), onSleep(all) { all.broken = 'none'; } });
    late.world.broken = broken;
    assert.equal(await late.environment.decideNow(), 'keep');
    assert.equal(late.world.sleeps, 1);
  });
}

test('without an answer, "nothing" is not certain either', async () => {
  // These are also asked when nothing exists.
  for (const broken of QUESTIONS.filter((command) => ![
    'describe-nodegroup', 'describe-instances', 'describe-network-interfaces', 'describe-secret', 'cp',
  ].includes(command))) {
    await assert.rejects(pretend({ broken }).environment.decideNow(), /could not decide.*could not check/, broken);
  }
});

test('failed questions never turn missing times into "expired"', () => {
  const problems = ['could not check: RequestTimeout'];
  const node = { id: 'i-0', canHaveTags: false };
  const association = { id: 'aws_route_table_association.public', canHaveTags: false };
  const vpc = (expiresAt) => ({ id: 'vpc-0', expiresAt });
  for (const [name, tagged, recorded, expected, complete] of [
    ['nothing was read', [], [], 'unknown', 'nothing'],
    ['only things without times were read', [node], [], 'unknown', 'remove'],
    ['only an association in the state', [], [association], 'unknown', 'remove'],
    ['a good time', [vpc(LATER), node], [], 'unknown', 'keep'],
    ['an expired time', [vpc(EARLIER)], [], 'remove', 'remove'],
    ['an expired time only in the state', [], [{ ...vpc(EARLIER), canHaveTags: true }], 'remove', 'remove'],
    ['different times', [vpc(LATER), vpc(EARLIER)], [], 'remove', 'remove'],
    ['AWS answered, and the time is not there', [vpc(undefined)], [], 'remove', 'remove'],
  ]) {
    assert.equal(decide({ tagged, recorded, problems }, NOW), expected, name);
    assert.equal(decide({ tagged, recorded, problems: [] }, NOW), complete, name);
  }
});

test('looking ends in time when AWS hangs, so the job can still say why it is red', async () => {
  const workflow = readFileSync(new URL('../.github/workflows/environment-job.yml', import.meta.url), 'utf8');
  const [, job] = /^ {2}look:[^]*?timeout-minutes: (\d+)/m.exec(workflow);
  for (const seconds of [1, 20, 120]) {
    let time = 0;
    const { environment, world } = pretend({
      resources: inAws(LATER), state: inState(LATER), broken: 'describe-vpcs', clock: () => time, onSleep(_, duration) { time += duration; },
    });
    world.onAsk = () => { time += seconds * 1000; };
    await assert.rejects(environment.decideNow(), /could not decide/);
    assert.ok(time <= (job - 3) * 60_000, `${seconds}: ${time}`);
  }
});

test('the clock is checked before each command, also when one question needs two', async () => {
  for (const [first, second] of [['list-nodegroups', 'describe-nodegroup'], ['list-objects-v2', 'cp']]) {
    let time = 0;
    const asked = [];
    const { environment, world } = pretend({ resources: inAws(LATER), state: inState(LATER), clock: () => time });
    world.onAsk = (command) => { asked.push(command); if (command === first) time = 60 * 60_000; };
    await assert.rejects(environment.decideNow(), /no time left/);
    assert.ok(!asked.includes(second), second);
  }
});

test('"could not check" makes down red, but never stops the removal itself', async () => {
  for (const broken of QUESTIONS.filter((command) => ![
    'describe-nodegroup', 'describe-instances', 'describe-network-interfaces', 'describe-secret', 'list-objects-v2', 'cp',
  ].includes(command))) {
    const { environment, ran } = pretend({ resources: inAws(LATER), state: inState(LATER), broken });
    await assert.rejects(environment.down(), (error) => {
      assert.match(error.message, /could not check/);
      assert.doesNotMatch(error.message, /by hand/, 'nothing is known to be left');
      return true;
    }, broken);
    assert.deepEqual(ran(), ['destroy'], broken);
  }
});

test('down waits while AWS still works on something, and then removes again', async () => {
  for (const [type, change, done] of [
    ['cluster', { status: 'CREATING' }, { status: 'ACTIVE' }],
    ['cluster', { status: 'DELETING' }, { status: 'FAILED' }],
    ['nodegroup', { status: 'CREATING' }, { status: 'CREATE_FAILED' }],
    ['db-instance', { DBInstanceStatus: 'creating' }, { DBInstanceStatus: 'available' }],
  ]) {
    let rounds = 0;
    const { environment, world, ran } = pretend({
      resources: inAws(LATER), state: inState(LATER), changes: { [type]: change },
      destroy(_, all) {
        if (all.changes[type] === change) return 1;
        Object.assign(all, { resources: [], left: nothingRelated() });
        return 0;
      },
      onSleep(all) { rounds += 1; if (rounds === 3) all.changes = { [type]: done }; },
    });
    await environment.down();
    assert.deepEqual(ran(), ['destroy', 'destroy'], type);
    assert.equal(world.sleeps, 3, type);
    assert.match(world.logs.join('\n'), new RegExp(`still working on: ${type} notes-api`));
  }
});

// After the drill that ends a node: AWS has not replaced it yet, or its replacement is just starting.
test('down and remove-expired work with two nodes, and with one that is just starting', async () => {
  const [first, second, third] = related().nodes;
  for (const nodes of [[first, second], [first, second, { ...third, State: { Name: 'pending' } }], [first, second, { ...third, State: { Name: 'shutting-down' } }]]) {
    for (const [operation, time] of [['down', LATER], ['remove-expired', EARLIER]]) {
      const before = { resources: inAws(time), state: inState(time), left: { ...related(), nodes } };
      const { environment, world, ran } = pretend(before);
      await (operation === 'down' ? environment.down() : environment.removeExpired());
      assert.deepEqual(ran(), ['destroy'], operation);
      assert.deepEqual(world.left.nodes, [], operation);
      // The last machine is still in the list a moment longer, and with it the network.
      let rounds = 0;
      const late = pretend({
        ...before,
        destroy(_, all) { Object.assign(all, { resources: inAws(time, network.filter(({ type }) => type === 'vpc')), state: EMPTY_STATE, left: { ...nothingRelated(), nodes: nodes.slice(-1) } }); return 0; },
        onSleep(all) { rounds += 1; if (rounds === 2) Object.assign(all, { resources: [], left: nothingRelated() }); },
      });
      await (operation === 'down' ? late.environment.down() : late.environment.removeExpired());
      assert.equal(rounds, 2, operation);
    }
  }
});

test('down stops waiting before its sign-in ends, and is red', async () => {
  let time = 0;
  const { environment, ran } = pretend({
    resources: inAws(LATER), state: inState(LATER), changes: { cluster: { status: 'CREATING' } },
    clock: () => time, onSleep(_, duration) { time += duration; }, destroy: () => 1,
  });
  await assert.rejects(environment.down(), /AWS still has: .*cluster notes-api \(CREATING\).*terraform destroy failed.*was still working on: cluster/);
  assert.deepEqual(ran(), ['destroy']);
  assert.ok(time <= UNTIL.destroy + 60_000);
});

test('down tries again when what blocked it changed while Terraform was still running', async () => {
  // AWS refuses the group of nodes, because it is still being created. Terraform goes on with the database for some
  // minutes. When it ends, the group is ready, so nothing looks busy.
  for (const done of ['ACTIVE', 'CREATE_FAILED']) {
    const { environment, world, ran } = pretend({
      resources: inAws(LATER), state: inState(LATER), changes: { nodegroup: { status: 'CREATING' } },
      destroy(_, all) {
        if (all.changes.nodegroup.status === 'CREATING') {
          all.resources = all.resources.filter(({ type }) => type !== 'db-instance');
          all.changes = { nodegroup: { status: done } };
          return 1;
        }
        Object.assign(all, { resources: [], left: nothingRelated(), state: EMPTY_STATE });
        return 0;
      },
    });
    await environment.down();
    assert.deepEqual(ran(), ['destroy', 'destroy'], done);
    assert.deepEqual(world.resources, []);
  }
});

test('down gives up after 3 tries in a row while AWS is not working on anything, for example because of a lock', async () => {
  const locked = pretend({ resources: inAws(LATER), state: inState(LATER), destroy: () => 1 });
  await assert.rejects(locked.environment.down(), /AWS still has: vpc vpc-0.*terraform destroy failed.*3 times/);
  assert.deepEqual(locked.ran(), ['destroy', 'destroy', 'destroy']);

  // While AWS works on something, the tries before do not count: what blocks can be another thing now.
  let round = 0;
  const { environment, ran } = pretend({
    resources: inAws(LATER), state: inState(LATER),
    destroy(_, all) {
      round += 1;
      if (round === 3) all.changes = { cluster: { status: 'DELETING' } };
      if (round < 5) return 1;
      Object.assign(all, { resources: [], left: nothingRelated(), state: EMPTY_STATE });
      return 0;
    },
    onSleep(all) { all.changes = {}; },
  });
  await environment.down();
  assert.equal(ran().length, 5);
});

test('AWS that is seen working only later also makes the earlier tries not count', async () => {
  let waits = 0;
  const { environment, ran } = pretend({
    resources: inAws(LATER), state: inState(LATER),
    destroy(_, all) {
      if (ran().length < 5) return 1;
      Object.assign(all, { resources: [], left: nothingRelated(), state: EMPTY_STATE });
      return 0;
    },
    // After the second failure nothing is busy at first. During the wait AWS starts to work, and is done with the next one.
    onSleep(all) { waits += 1; all.changes = waits === 2 ? { cluster: { status: 'UPDATING' } } : {}; },
  });
  await environment.down();
  assert.equal(ran().length, 5);
});

test('README explains the message for what Terraform does not know, with the same words', async () => {
  const { environment } = pretend({ resources: inAws(LATER) });
  const words = 'Terraform reported success';
  await assert.rejects(environment.down(), new RegExp(`^Error: AWS still has: vpc vpc-0.*\\. ${words}.*README.md says how to remove them by hand$`));
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(`- **"AWS still has: ... ${words}":**`));
});

test('while it is not known whether AWS is done, down waits and asks again, and then goes on', async () => {
  for (const broken of ['describe-cluster', 'list-nodegroups', 'describe-db-instances']) {
    let sleeps = 0;
    const { environment, world, ran } = pretend({
      resources: inAws(LATER), state: inState(LATER),
      destroy(_, all) {
        if (ran().length === 1) { all.broken = broken; return 1; }
        assert.equal(sleeps, 3, 'no try before AWS answers');
        Object.assign(all, { resources: [], left: nothingRelated(), state: EMPTY_STATE });
        return 0;
      },
      onSleep(all) { sleeps += 1; if (sleeps === 3) all.broken = 'none'; },
    });
    await environment.down();
    assert.deepEqual(ran(), ['destroy', 'destroy'], broken);
    assert.match(world.logs.join('\n'), /not known whether AWS is done with: (cluster|nodegroup|db-instance) notes-api\b/);
    assert.doesNotMatch(world.logs.join('\n'), /still working on/);
  }
});

test('down that never learns whether AWS is done ends in time, and still says what is left and what it could not check', async () => {
  let time = 0;
  const { environment, ran } = pretend({
    resources: inAws(LATER), state: inState(LATER), broken: 'describe-cluster',
    clock: () => time, onSleep(_, duration) { time += duration; }, destroy: () => 1,
  });
  await assert.rejects(environment.down(), (error) => {
    assert.match(error.message, /AWS still has: vpc vpc-0.*nodegroup notes-api.*could not check.*terraform destroy failed.*not known whether AWS is done with: cluster notes-api$/);
    assert.doesNotMatch(error.message, /still working on/);
    return true;
  });
  assert.deepEqual(ran(), ['destroy']);
  assert.ok(time < UNTIL.questions);
});

test('a leftover secret that could not be checked says so, and one that was checked does not', async () => {
  const left = { ...nothingRelated(), secrets: ['rds!db-ours'] };
  await assert.rejects(pretend({ left, broken: 'describe-secret' }).environment.down(), /AWS still has: secret rds!db-ours \(could not be checked\)\. could not check.*AccessDenied/);
  await assert.rejects(pretend({ left }).environment.down(), /AWS still has: secret rds!db-ours\. /);
});

test('deciding and removing together fit into the job, also when AWS is as slow as it can be', async () => {
  const workflow = readFileSync(new URL('../.github/workflows/environment-job.yml', import.meta.url), 'utf8');
  const [, job] = /^ {2}run:[^]*?timeout-minutes: (\d+)/m.exec(workflow);
  let time = 0;
  let started;
  const { environment, world, ran } = pretend({
    resources: inAws(EARLIER), state: inState(EARLIER), clock: () => time, onSleep(_, duration) { time += duration; },
    destroy() { started ??= time; time = UNTIL.destroy; return 0; }, // it uses all its time, and everything is still there
  });
  world.onAsk = () => { time += 120_000; }; // the longest that one question can take
  await assert.rejects(environment.removeExpired(), /AWS still has/);
  assert.deepEqual(ran(), ['destroy']);
  // Deciding 5 minutes and its last answer 2, remembering the disks 2 and its last answer 2.
  assert.ok(started <= 11 * 60_000, `${started}`);
  assert.ok(UNTIL.destroy - started >= 2 * 12 * 60_000, 'removing took 12 minutes, so it has twice that');
  assert.ok(time <= UNTIL.questions + 120_000 && time <= (job - 2) * 60_000, `${time}`);
});

test('the last questions end in time, whatever AWS does, and the message says what is known', async () => {
  // seconds: how long each question takes. start: when Terraform ends.
  for (const [seconds, start, rounds] of [[1, UNTIL.destroy, 6], [2, UNTIL.destroy, 3], [5, UNTIL.destroy, 1], [120, UNTIL.destroy, 1], [1, 0, 6]]) {
    let time = 0;
    let done = false;
    const asked = [];
    const { environment, world } = pretend({
      resources: inAws(LATER), state: inState(LATER), clock: () => time,
      destroy() { time = start; done = true; return 0; }, // Terraform reports success, but everything is still there
      onSleep(_, duration) { time += duration; },
    });
    world.onAsk = (command) => { if (done) { asked.push(command); time += seconds * 1000; } };
    await assert.rejects(environment.down(), /^Error: AWS still has: vpc vpc-0/);
    const name = `${seconds} seconds from minute ${start / 60_000}`;
    // The last question can start just before the limit, and takes 2 minutes at most.
    assert.ok(time < UNTIL.questions + 120_000, name);
    assert.equal(asked.filter((command) => command === 'describe-vpcs').length, rounds, name);
  }
});

test('one failed question at the end is asked again, and does not hide what is left', async () => {
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER), onSleep(all) { all.broken = 'none'; },
    destroy(_, all) { Object.assign(all, { resources: [], left: nothingRelated(), state: EMPTY_STATE, broken: 'list-secrets' }); return 0; },
  });
  await environment.down();
  assert.equal(world.sleeps, 1);

  const { environment: other } = pretend({
    resources: inAws(LATER), state: inState(LATER), broken: 'describe-vpcs', destroy: () => 0,
  });
  await assert.rejects(other.down(), /AWS still has: subnet subnet-0.*db-instance notes-api.*secret rds!db-ours.*could not check/);
});

test('a slow AWS before the removal does not use up the time of the removal', async () => {
  let time = 0;
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER), clock: () => time,
    destroy(_, all) { all.onAsk = undefined; assert.ok(time <= 4 * 60_000); Object.assign(all, { resources: [], left: nothingRelated() }); return 0; },
  });
  world.onAsk = () => { time += 120_000; };
  await environment.down();
});

test('a cluster without a group of nodes is found and removed, although AWS can refuse to describe a group that does not exist', async () => {
  const only = network.filter(({ type }) => ['vpc', 'cluster'].includes(type));
  const { environment, ran } = pretend({ resources: inAws(EARLIER, only), state: inState(EARLIER) });
  assert.equal(await environment.decideNow(), 'remove');
  await environment.removeExpired();
  assert.deepEqual(ran(), ['destroy']);
});

test('up says why AWS did not start the nodes, and removes the rest', async () => {
  const { environment, world } = pretend({
    apply(_, all) {
      Object.assign(all, {
        resources: inAws(LATER), state: inState(LATER), left: related(),
        changes: { nodegroup: { status: 'CREATING', health: { issues: [{ message: 'the issue' }] } } },
        activities: [
          { StatusCode: 'Failed', StatusMessage: 'You have requested more vCPU capacity\n::warning::than your limit' },
          { StatusCode: 'Successful', StatusMessage: 'not this one' },
        ],
      });
      return 1;
    },
  });
  await assert.rejects(environment.up(), (error) => {
    assert.match(error.message, /what it created is removed: terraform apply failed.*the issue.*more vCPU capacity/);
    assert.doesNotMatch(error.message, /\n|not this one/); // a second line could be a command for GitHub
    return true;
  });
  assert.deepEqual(world.resources, []);
});

test('up is red with the first problem, also when AWS does not say why', async () => {
  const { environment } = pretend({
    broken: 'describe-scaling-activities',
    apply(_, all) { Object.assign(all, { resources: inAws(LATER), state: inState(LATER) }); return 1; },
  });
  await assert.rejects(environment.up(), /what it created is removed: terraform apply failed.*About the nodes: could not check/);
});

test('verify is red when the cluster, the nodes or the database are not ready, private and encrypted', async () => {
  const good = { resources: inAws(LATER), state: inState(LATER) };
  const open = (from) => ({ ...related(), groups: [{ GroupId: 'sg-open', GroupName: 'eks', IpPermissions: [{ ...from }] }] });
  for (const [name, change, expected] of [
    ['cluster', { changes: { cluster: { status: 'UPDATING' } } }, /the cluster is UPDATING, not ACTIVE/],
    ['nodegroup', { changes: { nodegroup: { status: 'DEGRADED' } } }, /the nodegroup is DEGRADED/],
    ['health', { changes: { nodegroup: { health: { issues: [{ code: 'Unreachable' }] } } } }, /the nodes have a problem.*Unreachable/],
    ['one node', { left: { ...related(), nodes: related().nodes.slice(1) } }, /2 nodes are running, not 3/],
    ['a node that starts', { left: { ...related(), nodes: related().nodes.map((node) => ({ ...node, State: { Name: 'pending' } })) } }, /0 nodes are running/],
    ['open to all', { left: open({ IpRanges: [{ CidrIp: '0.0.0.0/0' }] }) }, /firewall groups let in addresses.*sg-open/],
    ['open to all with IPv6', { left: open({ Ipv6Ranges: [{ CidrIpv6: '::/0' }] }) }, /firewall groups.*sg-open/],
    ['open to a list', { left: open({ PrefixListIds: [{ PrefixListId: 'pl-1' }] }) }, /firewall groups.*sg-open/],
    ['unknown firewall', { left: { ...related(), groups: [{ GroupId: 'sg-odd' }] } }, /firewall groups.*sg-odd/],
    ['database', { changes: { 'db-instance': { DBInstanceStatus: 'creating' } } }, /the db-instance is creating, not available/],
    ['public', { changes: { 'db-instance': { PubliclyAccessible: true } } }, /not private/],
    ['unknown whether public', { changes: { 'db-instance': { PubliclyAccessible: undefined } } }, /not private/],
    ['unencrypted', { changes: { 'db-instance': { StorageEncrypted: false } } }, /not encrypted/],
    ['backups', { changes: { 'db-instance': { BackupRetentionPeriod: 1 } } }, /keeps backups/],
    ['password', { changes: { 'db-instance': { MasterUserSecret: undefined } } }, /not in Secrets Manager/],
  ]) {
    const { environment, ran } = pretend({ ...good, ...change });
    await assert.rejects(environment.verify(), expected, name);
    assert.deepEqual(ran(), [], name);
  }
});

test('verify waits a moment for what is almost ready, and asks for nothing that its role may not read', async () => {
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER), changes: { 'db-instance': { DBInstanceStatus: 'configuring-log-exports' } },
    onSleep(all) { all.changes = {}; },
  });
  await environment.verify();
  assert.equal(world.sleeps, 1);
  for (const broken of ['list-secrets', 'describe-volumes', 'describe-network-interfaces', 'describe-db-snapshots', 'describe-db-instance-automated-backups']) {
    await pretend({ resources: inAws(LATER), state: inState(LATER), broken }).environment.verify();
  }
});

test('verify passes only for a complete environment that has not expired', async () => {
  const good = { resources: inAws(LATER), state: inState(LATER) };
  const { environment, world } = pretend(good);
  await environment.verify();
  assert.deepEqual(world.commands, [`plan -detailed-exitcode -lock=false -var=expires_at=${LATER}`]);

  for (const [name, change, expected] of [
    ['nothing exists', { resources: [] }, /not as it should be. AWS has: nothing/],
    ['one is missing', { resources: inAws(LATER, network.slice(1)) }, /not as it should be/],
    ['one too many', { resources: inAws(LATER, [...network, { type: 'natgateway', id: 'nat-0' }]) }, /natgateway nat-0/],
    ['another one instead', { resources: inAws(LATER, [...network.slice(1), { type: 'natgateway', id: 'nat-0' }]) }, /not as it should be/],
    ['expired', { resources: inAws(EARLIER) }, /remove-expired should remove/],
    ['no time', { resources: inAws(undefined) }, /remove-expired should remove/],
    ['different times', { resources: [...inAws(LATER, network.slice(1)), ...inAws(EARLIER, network.slice(0, 1))] }, /different times/],
    ['Terraform would change something', { plan: () => 2 }, /Terraform would change/],
    ['Terraform fails', { plan: () => 1 }, /could not check/],
  ]) {
    await assert.rejects(pretend({ ...good, ...change }).environment.verify(), expected, name);
  }
});

// Every role that the foundation creates, also one that is added later.
const ourRoles = Object.values(readTemplate().Resources).filter(({ Type }) => Type === 'AWS::IAM::Role').map(({ Properties }) => Properties.RoleName);

test('up refuses an identity that cannot get access, before it creates anything, and does not show it', async () => {
  const user = 'arn:aws:iam::ACCOUNT:user/somebody';
  for (const reader of [undefined, '', user, 'arn:aws:iam::ACCOUNT:role/a-role', 'arn:aws:iam::ACCOUNT:role/aws-reserved/sso.amazonaws.com/a_role']) {
    const { environment, ran } = pretend({ reader });
    await environment.up();
    assert.deepEqual(ran(), ['apply', 'plan'], reader);
  }
  assert.ok(ourRoles.length > 0 && ourRoles.every((name) => typeof name === 'string'), `${ourRoles}`);
  for (const [reader, expected] of [
    ['arn:aws:iam::ACCOUNT:root', /is the root user/],
    ['arn:aws:sts::ACCOUNT:assumed-role/a-role/somebody', /is the address of a session.*aws iam get-role --role-name <name> --query Role.Arn --output text/],
    ['arn:aws:iam::OTHER:user/somebody', /must look like/],
    [`${user} `, /must look like/],
    [`${user}\n::warning::x`, /must look like/],
    ['somebody', /must look like/],
    ['arn:aws:iam::ACCOUNT:role/notes-api-environment', /is a role of this project/],
    ['arn:aws:iam::ACCOUNT:role/notes-api-check', /is a role of this project/],
    ...ourRoles.map((name) => [`arn:aws:iam::ACCOUNT:role/${name}`, /is a role of this project/]),
  ]) {
    const { environment, ran, world } = pretend({ reader });
    await assert.rejects(environment.up(), (error) => {
      assert.match(error.message, /^up refuses: the GitHub secret AWS_READER_ARN/);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /somebody|OTHER|\n/);
      return true;
    }, reader);
    assert.deepEqual([ran(), world.passedOn], [[], []], reader);
  }
});

test('up refuses before it creates anything if no version is chosen or its image is missing, and passes on nothing', async () => {
  const zeros = () => readVersion(`version: "${'0'.repeat(40)}"\n`);
  for (const [name, options, expected] of [
    ['only zeros', { version: zeros }, /up refuses: nobody has chosen a version.*README/],
    ['only zeros for the version before', { before: zeros }, /up refuses: nobody has chosen a version.*README/],
    ['no image of the version before', { before: () => OLDER }, new RegExp(`up refuses: the registry has no image with the tag ${OLDER}`)],
    ['no such image', { image: refusal('ImageNotFoundException') }, new RegExp(`up refuses: the registry has no image with the tag ${VERSION}`)],
    ['no image of incident-ai', { noAi: true }, new RegExp(`up refuses: the registry has no image with the tag ${OTHER_APP} of incident-ai`)],
    ['only zeros for incident-ai', { incidentAi: () => readIncidentAi(`version: "${'0'.repeat(40)}"\n`) }, /up refuses: nobody has chosen a version of incident-ai/],
    ['no answer', { image: refusal('AccessDenied') }, /up refuses: could not check.*AccessDenied/],
    ['an empty answer', { image: {} }, /up refuses: could not check: AWS gave no image/],
  ]) {
    const { environment, ran, world } = pretend(options);
    await assert.rejects(environment.up(), expected, name);
    assert.deepEqual([ran(), world.passedOn], [[], []], name);
  }
  // Removing never depends on it.
  const { environment, ran } = pretend({ resources: inAws(EARLIER), state: inState(EARLIER), version: zeros, image: refusal('AccessDenied') });
  await environment.removeExpired();
  assert.deepEqual(ran(), ['destroy']);
});

test('the name of the human is hidden in the log, also where AWS writes it in another form', () => {
  // GitHub hides the whole secret by itself, but the address of an entry contains only the name.
  assert.deepEqual(namesToHide('arn:aws:iam::ACCOUNT:user/somebody'), ['somebody']);
  assert.deepEqual(namesToHide('arn:aws:iam::ACCOUNT:role/some/path/a-role'), ['some/path/a-role', 'a-role']);
  for (const none of [undefined, '', 'arn:aws:iam::ACCOUNT:root']) assert.deepEqual(namesToHide(none), []);
  // Before anything else in the log, and also when the operation itself is refused.
  const { stdout, status } = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/environment.js', import.meta.url)), 'nothing'], {
    encoding: 'utf8', env: { ...process.env, TF_VAR_reader_arn: 'arn:aws:iam::ACCOUNT:role/some/path/a-role' },
  });
  assert.deepEqual(stdout.trim().split('\n'), ['::add-mask::some/path/a-role', '::add-mask::a-role', '::error::unknown operation: nothing']);
  assert.equal(status, 1);
});

test('Terraform runs in the pinned image, and no secret is in the command line', () => {
  const calls = [];
  const statuses = [0, 2, 0];
  const env = { GITHUB_RUN_ID: '77', AWS_SECRET_ACCESS_KEY: 'made-up-value', TF_VAR_reader_arn: 'made-up-value' };
  const terraform = createTerraform('ACCOUNT', env, (command, args) => {
    calls.push([command, ...args].join(' '));
    return { status: statuses.shift() };
  });
  assert.equal(terraform('plan', '-x'), 2);
  assert.equal(terraform('apply'), 0);
  assert.equal(calls.length, 3);
  assert.match(calls[0], / hashicorp\/terraform:[\d.]+@sha256:[0-9a-f]{64} init .*-lockfile=readonly -backend-config=bucket=notes-api-terraform-state-ACCOUNT$/);
  assert.match(calls[1], / plan -input=false -no-color -x$/);
  for (const call of calls) {
    assert.match(call, /^docker run .*--hostname github-run-77 /);
    assert.match(call, / -e TF_VAR_reader_arn /);
    assert.doesNotMatch(call, /made-up-value/);
  }
});

test('Terraform must stop early enough: creating leaves time for removing, and removing ends before the sign-in and the job', () => {
  const run = (command, time) => {
    const calls = [];
    const terraform = createTerraform('ACCOUNT', {}, (_, args, options) => { calls.push(options); return { status: 0 }; }, () => time * 60_000);
    terraform(command);
    return calls;
  };
  for (const [command, minutes] of [['apply', 25], ['plan', 28], ['destroy', 43]]) {
    for (const { timeout, killSignal } of run(command, 2.5)) { // also the init before it
      assert.equal(timeout, (minutes - 2.5) * 60_000, command);
      assert.equal(killSignal, 'SIGTERM', 'Terraform saves the state and releases the lock');
    }
    // For Node, 0 would mean "no limit".
    for (const late of [minutes, minutes + 1]) assert.throws(() => run(command, late), /no time left/, command);
    assert.equal(run(command, minutes - 0.001).length, 2);
  }
  const workflow = readFileSync(new URL('../.github/workflows/environment-job.yml', import.meta.url), 'utf8');
  const [, job] = /^ {2}run:[^]*?timeout-minutes: (\d+)/m.exec(workflow);
  assert.ok(UNTIL.questions >= UNTIL.destroy + 3 * 60_000, 'Terraform needs time to stop, and AWS to answer');
  assert.ok(UNTIL.questions + 2 * 60_000 <= (job - 2) * 60_000, 'the last answer takes up to 2 minutes, and the job starts before the script');
  assert.ok(UNTIL.destroy - UNTIL.plan >= 15 * 60_000, 'time to remove a cluster');
});

test('Terraform that takes too long is an error that names the limit', () => {
  const error = Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' });
  let calls = 0;
  const run = () => { calls += 1; return calls === 1 ? { status: 0 } : { status: null, error }; };
  assert.throws(() => createTerraform('ACCOUNT', {}, run)('apply'), /terraform apply took too long. It was stopped 25 minutes/);
});

test('Terraform: a failed init, and a program that is missing, are errors', () => {
  assert.throws(() => createTerraform('ACCOUNT', {}, () => ({ status: 1 }))('plan'), /terraform init failed/);
  assert.throws(() => createTerraform('ACCOUNT', {}, () => ({ status: null, error: new Error('ENOENT') }))('plan'), /did not start: ENOENT/);
});

test('asks GitHub about exactly remove-expired, and a refusal is an error', async () => {
  const env = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'owner/name', GITHUB_TOKEN: 'TOKEN' };
  let asked;
  const state = await readSchedule(env, async (address, { headers }) => {
    asked = [address, headers.authorization];
    return { ok: true, json: async () => ({ state: 'active' }) };
  });
  assert.equal(state, 'active');
  assert.deepEqual(asked, ['https://api.example/repos/owner/name/actions/workflows/remove-expired.yml', 'Bearer TOKEN']);
  await assert.rejects(readSchedule(env, async () => ({ ok: false, status: 403 })), /could not check.*403/);
});
