// Creates, checks and removes the environment in AWS. Only the workflows run it:
// node scripts/environment.js up|verify|down|look|wait|remove-expired
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAws } from './check-foundation.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LONGEST = 4 * HOUR; // a time further ahead than this is wrong
const STATE_KEY = 'environment.tfstate';
const TAGS = { project: 'notes-api', layer: 'temporary' };
// What environment/main.tf creates, as far as it can have tags.
const NETWORK = { vpc: 1, subnet: 4, 'internet-gateway': 1, 'route-table': 1 };
// How to ask AWS for each of them: the command, the name of the list in the answer, and the name of the id.
const LISTS = {
  vpc: ['describe-vpcs', 'Vpcs', 'VpcId'],
  subnet: ['describe-subnets', 'Subnets', 'SubnetId'],
  'internet-gateway': ['describe-internet-gateways', 'InternetGateways', 'InternetGatewayId'],
  'route-table': ['describe-route-tables', 'RouteTables', 'RouteTableId'],
};

const bucketOf = (account) => `notes-api-terraform-state-${account}`;
const asText = (time) => `${new Date(time).toISOString().slice(0, 19)}Z`;

// Date.parse also reads other forms, and corrects days like 31 February. Only our own form counts.
function readTime(text) {
  const time = Date.parse(text);
  return !Number.isNaN(time) && asText(time) === text ? time : undefined;
}

// In doubt, a time counts as expired: exactly now, missing, unreadable, or more than 4 hours ahead.
export function isExpired(expiresAt, now) {
  const time = readTime(expiresAt);
  return time === undefined || time <= now || time > now + LONGEST;
}

// Sleeps until 1 minute after the time, because the clock of the next machine can be a little behind.
// Here a doubtful time is an error: waiting for it makes no sense, and the schedule removes the environment.
export async function waitUntilOver(expiresAt, { now = Date.now, sleep = wait, log = console.log } = {}) {
  const time = readTime(expiresAt);
  // As JSON, because a second line in the log could be a command for GitHub.
  if (time === undefined) throw new Error(`cannot wait: ${JSON.stringify(expiresAt ?? '')} is no readable time`);
  if (time > now() + LONGEST) throw new Error(`cannot wait: ${expiresAt} is more than 4 hours ahead`);
  log(`The environment expires at ${expiresAt}. Waiting until 1 minute after that.`);
  // A timer can end a moment too early, so look at the clock again.
  for (let left; (left = time + MINUTE - now()) > 0;) await sleep(left);
}

// Tells the workflow a result of this step.
export const passOn = (name, value, env = process.env) => appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);

// tagged: what AWS lists with our tags. recorded: what Terraform's state contains. Either can exist without the other.
export function decide({ tagged, recorded }, now) {
  if (tagged.length === 0 && recorded.length === 0) return 'nothing';
  // An association in the state cannot have tags, so it says nothing about the time.
  const times = [...tagged, ...recorded.filter(({ canHaveTags }) => canHaveTags)].map(({ expiresAt }) => expiresAt);
  return times.length === 0 || times.some((time) => isExpired(time, now)) ? 'remove' : 'keep';
}

// Runs Terraform in the image that .github/tools/Dockerfile pins by digest, and returns its exit code.
export function createTerraform(account, env = process.env, run = spawnSync) {
  const file = (path) => fileURLToPath(new URL(path, import.meta.url));
  const image = /^FROM (\S+@sha256:[0-9a-f]{64}) AS terraform$/m.exec(readFileSync(file('../.github/tools/Dockerfile'), 'utf8'))[1];
  const terraform = (...args) => {
    const { status, error } = run('docker', [
      'run', '--rm', '--init', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      // The last step of the workflow stops it by this name, so that a cancelled run releases the lock.
      '--name', 'notes-api-terraform',
      // Terraform writes this name into the lock, so "Who" names the run that holds it.
      '--hostname', `github-run-${env.GITHUB_RUN_ID}`,
      ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
      // Only the names: the values are secret and must not be in a command line.
      '-e', 'AWS_ACCESS_KEY_ID', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'AWS_SESSION_TOKEN',
      '--mount', `type=bind,src=${file('../environment')},dst=/environment`, '--workdir', '/environment',
      image, ...args,
    ], { stdio: 'inherit' });
    if (error) throw new Error(`Terraform did not start: ${error.message}`);
    return status;
  };

  let ready = false;
  return (command, ...args) => {
    const common = ['-input=false', '-no-color'];
    if (!ready && terraform('init', ...common, '-lockfile=readonly', `-backend-config=bucket=${bucketOf(account)}`) !== 0) {
      throw new Error('terraform init failed, see above');
    }
    ready = true;
    return terraform(command, ...common, ...args);
  };
}

// GitHub switches a schedule off after 60 days without activity in the repository.
export async function readSchedule(env = process.env, request = fetch) {
  const address = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/remove-expired.yml`;
  const answer = await request(address, {
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!answer.ok) throw new Error(`could not check whether remove-expired is on: GitHub answers ${answer.status}`);
  return (await answer.json()).state;
}

export function createEnvironment({ account, aws, terraform, schedule, now = Date.now, sleep = wait, log = console.log, passOn: tell = passOn }) {
  // A list of tags can still contain what was deleted. So the types that we create are asked for directly,
  // and the list of tags only shows what nobody expects here. Not the tagging API: it also keeps deleted resources.
  function readTagged() {
    const ask = (command, name, ...filters) => {
      const { [name]: list } = aws('ec2', command, '--filters', ...filters);
      if (!Array.isArray(list)) throw new Error(`could not check: AWS did not answer ${command} with a list`);
      return list;
    };
    const ours = Object.entries(TAGS).map(([key, value]) => `Name=tag:${key},Values=${value}`);
    const expected = Object.entries(LISTS).flatMap(([type, [command, name, idName]]) =>
      ask(command, name, ...ours).map((each) => ({
        type, id: each[idName], expiresAt: each.Tags.find(({ Key }) => Key === 'expires-at')?.Value,
      })));

    const others = new Map();
    for (const { ResourceId: id, ResourceType: type, Key, Value } of ask('describe-tags', 'Tags', 'Name=key,Values=project,layer,expires-at')) {
      if (Object.hasOwn(LISTS, type)) continue;
      if (!others.has(id)) others.set(id, { type, tags: {} });
      others.get(id).tags[Key] = Value;
    }
    const unexpected = [...others].filter(([, { tags }]) => Object.entries(TAGS).every(([key, value]) => tags[key] === value))
      .map(([id, { type, tags }]) => ({ type, id, expiresAt: tags['expires-at'] }));
    return [...expected, ...unexpected];
  }

  function readRecorded() {
    const bucket = bucketOf(account);
    const { Contents = [] } = aws('s3api', 'list-objects-v2', '--bucket', bucket, '--prefix', STATE_KEY);
    if (!Contents.some(({ Key }) => Key === STATE_KEY)) return [];
    const state = aws('s3', 'cp', `s3://${bucket}/${STATE_KEY}`, '-');
    if (state.version !== 4 || !Array.isArray(state.resources)) {
      throw new Error("could not check: Terraform's state has an unknown form");
    }
    return state.resources.filter(({ mode }) => mode === 'managed').flatMap(({ type, name, instances }) =>
      instances.map(({ attributes }) => ({
        id: `${type}.${name}`, canHaveTags: 'tags' in attributes, expiresAt: attributes.tags?.['expires-at'],
      })));
  }

  const look = () => ({ tagged: readTagged(), recorded: readRecorded() });
  const list = (found) => found.map(({ type, id }) => (type ? `${type} ${id}` : id)).join(', ') || 'nothing';

  // AWS can need some seconds until its list is up to date, so a wrong answer is asked again.
  async function readTaggedUntil(isRight) {
    for (let attempt = 1; ; attempt += 1) {
      const tagged = readTagged();
      if (isRight(tagged) || attempt === 6) return tagged;
      await sleep(10_000);
    }
  }

  function runTerraform(...args) {
    const status = terraform(...args);
    if (status !== 0) {
      throw new Error(`terraform ${args[0]} failed, see above. If the state is locked, "Who" is the run that holds the lock: see README.md`);
    }
  }

  async function down() {
    let problem;
    try {
      // The time plays no role here, but Terraform wants a value.
      runTerraform('destroy', '-auto-approve', `-var=expires_at=${asText(now())}`);
    } catch (error) {
      problem = error.message;
      log(problem);
    }
    // Terraform only knows its state, so AWS has the last word. Also after a failure, to say what is left.
    const left = await readTaggedUntil((tagged) => tagged.length === 0);
    if (left.length > 0) {
      throw new Error(`AWS still has: ${list(left)}. ${problem ?? 'Terraform does not know them. README.md says how to remove them by hand'}`);
    }
    if (problem) throw new Error(problem);
    log('Nothing with our tags is left in AWS.');
  }

  async function verify() {
    const count = (tagged, type) => tagged.filter((each) => each.type === type).length;
    const isComplete = (tagged) => tagged.length === Object.values(NETWORK).reduce((sum, number) => sum + number, 0)
      && Object.entries(NETWORK).every(([type, number]) => count(tagged, type) === number);
    const tagged = await readTaggedUntil(isComplete);
    if (!isComplete(tagged)) throw new Error(`the environment is not as it should be. AWS has: ${list(tagged)}`);

    const [expiresAt, ...others] = new Set(tagged.map((each) => each.expiresAt));
    if (others.length > 0) throw new Error(`the resources have different times in expires-at: ${[expiresAt, ...others].join(', ')}`);
    if (isExpired(expiresAt, now())) throw new Error(`expires-at is ${expiresAt}, so remove-expired should remove everything`);

    // Without a lock, because the role that only reads cannot write one.
    const status = terraform('plan', '-detailed-exitcode', '-lock=false', `-var=expires_at=${expiresAt}`);
    if (status === 2) throw new Error('AWS is not as environment/ describes it: Terraform would change what is shown above');
    if (status !== 0) throw new Error('could not check: terraform plan failed, see above');
    log(`The environment is complete. It expires at ${expiresAt}.`);
  }

  async function up() {
    const state = await schedule();
    if (state !== 'active') {
      throw new Error(`up refuses: the workflow remove-expired is off (${state}), so nothing would remove the environment if this run stops early. ` +
        'Open Actions, remove-expired, Enable workflow. Then start up again');
    }
    const { tagged, recorded } = look();
    if (tagged.length > 0 || recorded.length > 0) {
      throw new Error(`up refuses: something exists already. Run down first. AWS has: ${list(tagged)}. The state has: ${list(recorded)}`);
    }

    try {
      const expiresAt = asText(now() + HOUR);
      runTerraform('apply', '-auto-approve', `-var=expires_at=${expiresAt}`);
      await verify();
      tell('expires-at', expiresAt);
    } catch (error) {
      log(`up failed: ${error.message}. Removing what it created.`);
      try {
        await down();
      } catch (second) {
        throw new Error(`up failed: ${error.message}. Removing it failed too: ${second.message}`);
      }
      throw new Error(`up failed, and what it created is removed: ${error.message}`);
    }
  }

  function decideNow() {
    const found = look();
    const decision = decide(found, now());
    log(`AWS has: ${list(found.tagged)}. The state has: ${list(found.recorded)}. Decision: ${decision}.`);
    return decision;
  }

  // Looks again, because the environment can be another one after waiting in the queue.
  async function removeExpired() {
    if (decideNow() === 'remove') await down();
  }

  return { up, verify, down, decideNow, removeExpired };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const account = process.env.AWS_ACCOUNT_ID;
  const environment = createEnvironment({
    account, aws: createAws(), terraform: createTerraform(account), schedule: readSchedule,
  });
  const operations = {
    up: environment.up,
    verify: environment.verify,
    down: environment.down,
    'remove-expired': environment.removeExpired,
    // Before the queue: tells the workflow whether to join it.
    look: () => passOn('expired', environment.decideNow() === 'remove'),
    // Between "up" and the removal. Needs no access to AWS.
    wait: () => waitUntilOver(process.env.EXPIRES_AT),
  };
  const name = process.argv[2];
  try {
    if (!Object.hasOwn(operations, name)) throw new Error(`unknown operation: ${name}`);
    await operations[name]();
    console.log(`${name.toUpperCase()} PASSED`);
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
