// Runs scripts/environment.js against a pretend AWS, a pretend Terraform and a pretend GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAws } from '../scripts/check-foundation.js';
import { createEnvironment, createTerraform, decide, isExpired, passOn, readSchedule, waitUntilOver } from '../scripts/environment.js';

const NOW = Date.parse('2026-01-31T12:00:00Z');
const LATER = '2026-01-31T13:00:00Z'; // 1 hour ahead, what "up" writes
const EARLIER = '2026-01-31T11:00:00Z';

const network = [['vpc', 1], ['subnet', 4], ['internet-gateway', 1], ['route-table', 1]]
  .flatMap(([type, number]) => Array.from({ length: number }, (_, index) => ({ type, id: `${type}-${index}` })));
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
};
const tagsOf = ({ expiresAt }) => Object.entries({ project: 'notes-api', layer: 'temporary', 'expires-at': expiresAt })
  .filter(([, Value]) => Value !== undefined).map(([Key, Value]) => ({ Key, Value }));

function pretend({ resources = [], state, schedule = 'active', extraTags = [], now = () => NOW, ...terraformDoes } = {}) {
  const world = { resources, state, commands: [], sleeps: 0, logs: [], passedOn: [] };
  const aws = (service, command, ...args) => {
    if (world.failure) throw world.failure;
    if (command in LISTS) {
      assert.deepEqual(args, ['--filters', 'Name=tag:project,Values=notes-api', 'Name=tag:layer,Values=temporary']);
      const [type, name, idName] = LISTS[command];
      return { [name]: world.resources.filter((each) => each.type === type).map((each) => ({ [idName]: each.id, Tags: tagsOf(each) })) };
    }
    if (command === 'describe-tags') {
      assert.deepEqual(args, ['--filters', 'Name=key,Values=project,layer,expires-at']);
      return {
        Tags: [...extraTags, ...world.resources.flatMap((each) =>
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
      Object.assign(world, { resources: inAws(expiresAt), state: inState(expiresAt) });
      return 0;
    },
    plan: () => 0,
    destroy() {
      if (world.state?.resources.length) world.resources = [];
      world.state = EMPTY_STATE;
      return 0;
    },
  };
  const terraform = (command, ...args) => {
    world.commands.push([command, ...args].join(' '));
    return (terraformDoes[command] ?? normal[command])(args, world);
  };
  const environment = createEnvironment({
    account: 'ACCOUNT', aws, terraform, now,
    schedule: async () => { if (schedule instanceof Error) throw schedule; return schedule; },
    sleep: async () => { world.sleeps += 1; terraformDoes.onSleep?.(world); },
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
    assert.equal(environment.decideNow(), commands.length ? 'remove' : 'keep');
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
  assert.equal(environment.decideNow(), 'remove');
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

test('an answer that is not a list of tags, or a state of another form, is not "nothing"', () => {
  const none = {
    'describe-vpcs': { Vpcs: [] }, 'describe-subnets': { Subnets: [] }, 'describe-route-tables': { RouteTables: [] },
    'describe-internet-gateways': { InternetGateways: [] }, 'describe-tags': { Tags: [] },
  };
  for (const [answer, expected] of [
    ...Object.keys(none).map((command) => [{ ...none, [command]: {} }, new RegExp(`did not answer ${command} with a list`)]),
    [{ ...none, 'list-objects-v2': { Contents: [{ Key: 'environment.tfstate' }] }, cp: {} }, /unknown form/],
    [{ ...none, 'list-objects-v2': { Contents: [{ Key: 'environment.tfstate' }] }, cp: { version: 5, resources: [] } }, /unknown form/],
  ]) {
    const environment = createEnvironment({ account: 'ACCOUNT', aws: (_, command) => answer[command], now: () => NOW, log() {} });
    assert.throws(() => environment.decideNow(), expected);
  }
});

test('an empty bucket, for which the AWS command line prints nothing, means that there is no state', () => {
  const lists = { 'describe-tags': 'Tags', ...Object.fromEntries(Object.entries(LISTS).map(([command, [, name]]) => [command, name])) };
  const aws = createAws((_, [, command]) =>
    ({ status: 0, stdout: command === 'list-objects-v2' ? '' : JSON.stringify({ [lists[command]]: [] }) }));
  assert.equal(createEnvironment({ account: 'ACCOUNT', aws, now: () => NOW, log() {} }).decideNow(), 'nothing');
});

test('only resources with both of our tags are ours', async () => {
  const other = (id, Key, Value) => ({ ResourceId: id, ResourceType: id.split('-')[0], Key, Value });
  const { environment } = pretend({
    extraTags: [
      other('natgateway-permanent', 'project', 'notes-api'), other('natgateway-permanent', 'layer', 'permanent'),
      other('natgateway-other', 'project', 'other'), other('natgateway-other', 'layer', 'temporary'),
    ],
  });
  assert.equal(environment.decideNow(), 'nothing');
  await environment.down();

  const unexpected = [other('natgateway-ours', 'project', 'notes-api'), other('natgateway-ours', 'layer', 'temporary')];
  await assert.rejects(pretend({ extraTags: unexpected }).environment.down(), /AWS still has: natgateway natgateway-ours/);
});

test('a deleted VPC that is still in the list of tags does not count', async () => {
  const { environment } = pretend({
    extraTags: tagsOf({ expiresAt: EARLIER }).map((tag) => ({ ResourceId: 'vpc-deleted', ResourceType: 'vpc', ...tag })),
  });
  assert.equal(environment.decideNow(), 'nothing');
  await environment.down();
});

test('up creates the environment for exactly 1 hour, and checks it', async () => {
  const { world, environment, ran } = pretend();
  await environment.up();
  assert.deepEqual(ran(), ['apply', 'plan']);
  assert.deepEqual(new Set(world.resources.map(({ expiresAt }) => expiresAt)), new Set([LATER]));
});

test('up passes on exactly the time that it wrote into the tags', async () => {
  let time = NOW;
  const { world, environment } = pretend({ now: () => { time += 1500; return time; } });
  await environment.up();
  const [expiresAt, ...others] = new Set(world.resources.map((each) => each.expiresAt));
  assert.deepEqual(others, []);
  assert.deepEqual(world.passedOn, [['expires-at', expiresAt]]);
});

test('up passes on no time when it fails, and removes the environment when it cannot pass it on', async () => {
  const failed = pretend({ plan: () => 2 });
  await assert.rejects(failed.environment.up(), /what it created is removed/);
  assert.deepEqual(failed.world.passedOn, []);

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
    resources: inAws(LATER), state: inState(LATER), destroy(_, all) { all.resources = left; return 0; },
  });
  await assert.rejects(environment.down(), /AWS still has: subnet subnet-left/);
  assert.equal(world.sleeps, 5, 'it asked more than once');
});

test('down passes with nothing to remove, and when the list of AWS is a moment late', async () => {
  await pretend().environment.down();
  const { environment, world } = pretend({
    resources: inAws(LATER), state: inState(LATER), destroy: () => 0, onSleep(all) { all.resources = []; },
  });
  await environment.down();
  assert.equal(world.sleeps, 1);
});

test('down is red when Terraform fails, also if AWS lists nothing, and names the lock', async () => {
  const { environment } = pretend({ destroy: () => 1 });
  await assert.rejects(environment.down(), /terraform destroy failed.*locked.*README/);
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

test('Terraform runs in the pinned image, and no secret is in the command line', () => {
  const calls = [];
  const statuses = [0, 2, 0];
  const env = { GITHUB_RUN_ID: '77', AWS_SECRET_ACCESS_KEY: 'made-up-value' };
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
    assert.doesNotMatch(call, /made-up-value/);
  }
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
