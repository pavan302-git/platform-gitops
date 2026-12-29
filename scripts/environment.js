// Creates, checks and removes the environment in AWS. Only the workflows run it:
// node scripts/environment.js up|verify|down|look|wait|remove-expired
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAws } from './check-foundation.js';
import { checkImages, readBefore, readIncidentAi, readVersion } from './version.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LONGEST = 4 * HOUR; // a time further ahead than this is wrong
// When Terraform must stop, counted from the start of this script. The sign-in to AWS lasts 60 minutes and GitHub stops
// the job after 50, so removing must be possible before that. Creating and removing took about 12 minutes each.
// questions: the last one to AWS must start before that. It takes 2 minutes at most, and the job starts before this script.
export const UNTIL = { apply: 25 * MINUTE, plan: 28 * MINUTE, destroy: 43 * MINUTE, questions: 46 * MINUTE };
const TRIES = 3;
const LOOKING = 5 * MINUTE; // the job "look" has 10 minutes, and the last question takes 2 at most
const STATE_KEY = 'environment.tfstate';
const TAGS = { project: 'notes-api', layer: 'temporary' };
const NAME = 'notes-api'; // of the cluster, its nodes and the database. aws/foundation.yaml allows no other.
const NODES = 3;
// What environment/main.tf creates, as far as it can have tags.
const COMPLETE = {
  vpc: 1, subnet: 4, 'internet-gateway': 1, 'route-table': 1, 'security-group': 1, 'security-group-rule': 1,
  cluster: 1, nodegroup: 1, 'db-instance': 1, 'db-subnet-group': 1,
};
// How to ask AWS for each of them: the command, the name of the list in the answer, and the name of the id.
const LISTS = {
  vpc: ['describe-vpcs', 'Vpcs', 'VpcId'],
  subnet: ['describe-subnets', 'Subnets', 'SubnetId'],
  'internet-gateway': ['describe-internet-gateways', 'InternetGateways', 'InternetGatewayId'],
  'route-table': ['describe-route-tables', 'RouteTables', 'RouteTableId'],
  'security-group': ['describe-security-groups', 'SecurityGroups', 'GroupId'],
  'security-group-rule': ['describe-security-group-rules', 'SecurityGroupRules', 'SecurityGroupRuleId'],
};
// EKS and RDS are asked by name: the error that means "there is none", where it is in the answer, and the command.
const BY_NAME = {
  cluster: ['ResourceNotFoundException', ({ cluster }) => cluster, 'eks', 'describe-cluster', '--name', NAME],
  nodegroup: ['ResourceNotFoundException', ({ nodegroup }) => nodegroup,
    'eks', 'describe-nodegroup', '--cluster-name', NAME, '--nodegroup-name', NAME],
  'db-instance': ['DBInstanceNotFound', ({ DBInstances }) => DBInstances?.[0],
    'rds', 'describe-db-instances', '--db-instance-identifier', NAME],
  'db-subnet-group': ['DBSubnetGroupNotFoundFault', ({ DBSubnetGroups }) => DBSubnetGroups?.[0],
    'rds', 'describe-db-subnet-groups', '--db-subnet-group-name', NAME],
};
// While AWS works on something, it can refuse to delete it.
const BUSY = ['PENDING', 'CREATING', 'UPDATING', 'MODIFYING', 'DELETING'];
const directly = (read) => read();
const OUR_ROLE = /:role\/notes-api-(check|cluster|environment|incident-ai|node|publish|secrets)$/;

const bucketOf = (account) => `notes-api-terraform-state-${account}`;
const asText = (time) => `${new Date(time).toISOString().slice(0, 19)}Z`;

// Date.parse also reads other forms, and corrects days like 31 February. Only our own form counts.
export function readTime(text) {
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

// Who may look into the cluster, from the GitHub secret AWS_READER_ARN. Checked before anything is created, because AWS would
// refuse it only after 8 minutes. The message never shows the value: the log is public.
export function problemOfReader(arn, account) {
  if (!arn) return undefined; // allowed: then nobody but GitHub gets access
  const start = `arn:aws:iam::${account}:`;
  if (arn === `${start}root`) return 'is the root user, and AWS gives that no access to a cluster. Use the address of an IAM user or role';
  // What "aws sts get-caller-identity" prints. It names this one session, and leaves out the path of the role.
  if (arn.startsWith('arn:aws:sts:')) {
    return 'is the address of a session, not of the role. This prints the right one: aws iam get-role --role-name <name> --query Role.Arn --output text';
  }
  if (!arn.startsWith(start) || !/^(user|role)\/[\w+=,.@/-]+$/.test(arn.slice(start.length))) {
    return 'must look like arn:aws:iam::<your account number>:user/<name>, or role/<name>, with nothing before or after it';
  }
  return OUR_ROLE.test(arn) ? 'is a role of this project, not you' : undefined;
}

// GitHub hides a secret only where it appears as a whole. AWS also writes the name alone, in the address of the entry.
export function namesToHide(arn = '') {
  const [, path] = /:(?:user|role)\/(.+)$/.exec(arn) ?? [];
  return path ? [...new Set([path, path.split('/').at(-1)])] : [];
}

// tagged: what AWS lists as ours. recorded: what Terraform's state contains. Either can exist without the other.
// problems: questions without an answer. They can hide something, so then only an expired time that was read is certain.
export function decide({ tagged, recorded, problems = [] }, now) {
  // An association in the state cannot have tags, and a node does not get ours. So they say nothing about the time.
  const times = [...tagged, ...recorded].filter(({ canHaveTags = true }) => canHaveTags).map(({ expiresAt }) => expiresAt);
  if (times.some((time) => isExpired(time, now))) return 'remove';
  if (problems.length > 0) return 'unknown';
  if (tagged.length === 0 && recorded.length === 0) return 'nothing';
  return times.length === 0 ? 'remove' : 'keep';
}

// Runs Terraform in the image that .github/tools/Dockerfile pins by digest, and returns its exit code.
// clock: how long this script has been running.
export function createTerraform(account, env = process.env, run = spawnSync, clock = () => performance.now()) {
  const file = (path) => fileURLToPath(new URL(path, import.meta.url));
  const image = /^FROM (\S+@sha256:[0-9a-f]{64}) AS terraform$/m.exec(readFileSync(file('../.github/tools/Dockerfile'), 'utf8'))[1];
  const terraform = (until, ...args) => {
    const left = Math.floor(until - clock());
    if (left <= 0) throw new Error(`no time left for terraform ${args[0]}`); // for spawnSync, 0 means "no limit"
    const { status, error } = run('docker', [
      'run', '--rm', '--init', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      // The last step of the workflow stops it by this name, so that a cancelled run releases the lock.
      '--name', 'notes-api-terraform',
      // Terraform writes this name into the lock, so "Who" names the run that holds it.
      '--hostname', `github-run-${env.GITHUB_RUN_ID}`,
      ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
      // Only the names: the values are secret and must not be in a command line.
      '-e', 'AWS_ACCESS_KEY_ID', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'AWS_SESSION_TOKEN', '-e', 'TF_VAR_reader_arn',
      '--mount', `type=bind,src=${file('../environment')},dst=/environment`, '--workdir', '/environment',
      image, ...args,
      // At the limit, Docker passes this signal on. Terraform then stops waiting for AWS, saves the state and releases the lock.
    ], { stdio: 'inherit', timeout: left, killSignal: 'SIGTERM' });
    if (error?.code === 'ETIMEDOUT') {
      throw new Error(`terraform ${args[0]} took too long. It was stopped ${until / MINUTE} minutes after the start`);
    }
    if (error) throw new Error(`Terraform did not start: ${error.message}`);
    return status;
  };

  let ready = false;
  return (command, ...args) => {
    const common = ['-input=false', '-no-color'];
    if (!ready && terraform(UNTIL[command], 'init', ...common, '-lockfile=readonly', `-backend-config=bucket=${bucketOf(account)}`) !== 0) {
      throw new Error('terraform init failed, see above');
    }
    ready = true;
    return terraform(UNTIL[command], command, ...common, ...args);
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

export function createEnvironment({
  account, aws: callAws, terraform, schedule, reader, version = readVersion, before = readBefore, incidentAi = readIncidentAi, now = Date.now, clock = () => performance.now(), sleep = wait, log = console.log, passOn: tell = passOn,
}) {
  let until = Infinity; // no question to AWS starts after this
  function aws(...command) {
    if (clock() >= until) throw new Error('could not check everything: no time left');
    return callAws(...command);
  }

  function ask(service, command, name, ...options) {
    const { [name]: list } = aws(service, command, ...options);
    if (!Array.isArray(list)) throw new Error(`could not check: AWS did not answer ${command} with a list`);
    return list;
  }

  // Only this one error of AWS means that there is nothing. Any other is "could not check".
  function unlessNone(code, read) {
    try {
      return read();
    } catch (error) {
      if (error.code === code) return undefined;
      throw error;
    }
  }

  function readByName(type) {
    // The address of a group ends in an internal id. AWS does not document which one it checks if there is no group,
    // so it could refuse instead of saying so.
    if (type === 'nodegroup') {
      const groups = unlessNone('ResourceNotFoundException', () => ask('eks', 'list-nodegroups', 'nodegroups', '--cluster-name', NAME));
      if (!groups?.includes(NAME)) return undefined;
    }
    const [none, pick, ...command] = BY_NAME[type];
    const answer = unlessNone(none, () => aws(...command));
    if (answer === undefined) return undefined;
    const found = pick(answer);
    if (!found) throw new Error(`could not check: AWS did not answer ${command[1]} with a ${type}`);
    return found;
  }
  // Goes on after a question that failed, but only starts one before the given time. problems: what is not known because of that.
  function patiently(end) {
    const problems = [];
    const attempt = (read, otherwise = []) => {
      until = end;
      try {
        return read();
      } catch (error) {
        if (!problems.includes(error.message)) problems.push(error.message);
        return otherwise;
      } finally {
        until = Infinity;
      }
    };
    return { attempt, problems };
  }

  // Asks up to 6 times, but starts no round that would not end in time.
  async function askInRounds(read, isEnough, end) {
    for (let round = 1; ; round += 1) {
      const start = clock();
      const { attempt, problems } = patiently(end);
      const answer = { ...read(attempt), problems };
      const nextEnd = clock() + 10_000 + (clock() - start);
      if (isEnough(answer) || round === 6 || nextEnd >= end) return answer;
      await sleep(10_000);
    }
  }
  const statusOf = (found) => found?.status ?? found?.DBInstanceStatus;

  // A list of tags can still contain what was deleted. So the types that we create are asked for directly,
  // and the list of tags only shows what nobody expects here. Not the tagging API: it also keeps deleted resources.
  function readTagged(attempt = directly) {
    const ours = Object.entries(TAGS).map(([key, value]) => `Name=tag:${key},Values=${value}`);
    const expected = Object.entries(LISTS).flatMap(([type, [command, name, idName]]) =>
      attempt(() => ask('ec2', command, name, '--filters', ...ours)).map((each) => ({
        type, id: each[idName], expiresAt: each.Tags.find(({ Key }) => Key === 'expires-at')?.Value,
      })));

    const others = new Map();
    for (const { ResourceId: id, ResourceType: type, Key, Value } of attempt(() => ask(
      'ec2', 'describe-tags', 'Tags', '--filters', 'Name=key,Values=project,layer,expires-at',
    ))) {
      if (Object.hasOwn(LISTS, type)) continue;
      if (!others.has(id)) others.set(id, { type, tags: {} });
      others.get(id).tags[Key] = Value;
    }
    const unexpected = [...others].filter(([, { tags }]) => Object.entries(TAGS).every(([key, value]) => tags[key] === value))
      .map(([id, { type, tags }]) => ({ type, id, expiresAt: tags['expires-at'] }));

    const named = Object.keys(BY_NAME).flatMap((type) => {
      const found = attempt(() => readByName(type), null); // not undefined, which would mean the default
      if (!found) return [];
      return [{
        type, id: NAME, status: statusOf(found),
        canHaveTags: type !== 'db-subnet-group', // it has them, but this answer does not show them
        expiresAt: found.tags?.['expires-at'] ?? found.TagList?.find(({ Key }) => Key === 'expires-at')?.Value,
      }];
    });
    return [...expected, ...unexpected, ...named];
  }

  const readNodes = (vpc) => ask('ec2', 'describe-instances', 'Reservations', '--filters', `Name=vpc-id,Values=${vpc}`,
    // Without "terminated": AWS shows a machine for about an hour after it is gone.
    'Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped').flatMap(({ Instances }) => Instances);
  const readGroups = (vpc) => ask('ec2', 'describe-security-groups', 'SecurityGroups', '--filters', `Name=vpc-id,Values=${vpc}`);

  // What EKS and RDS create for us. It does not have our tags, so it is found through our network and our names.
  // The VPC cannot disappear before the machines, interfaces and firewall groups in it.
  const disks = new Set(); // of the nodes seen so far, because a disk alone says nothing about our network
  function readRelated(tagged, attempt) {
    const found = [];
    const add = (type, ids) => found.push(...ids.map((id) => ({ type, id, canHaveTags: false })));
    const addInterface = ({ NetworkInterfaceId: id, Description = '' }) => found.push({
      type: 'network-interface', id, canHaveTags: false,
      // A load balancer costs money and is not on any list here. Its interface has its name: "ELB net/k8s-...".
      ...(Description.startsWith('ELB ') && { status: Description }),
    });

    for (const { id: vpc } of tagged.filter(({ type }) => type === 'vpc')) {
      const nodes = attempt(() => readNodes(vpc));
      add('instance', nodes.map(({ InstanceId }) => InstanceId));
      for (const { Ebs } of nodes.flatMap(({ BlockDeviceMappings = [] }) => BlockDeviceMappings)) if (Ebs) disks.add(Ebs.VolumeId);
      attempt(() => ask('ec2', 'describe-network-interfaces', 'NetworkInterfaces', '--filters', `Name=vpc-id,Values=${vpc}`)).forEach(addInterface);
      add('security-group', attempt(() => readGroups(vpc)).filter(({ GroupId, GroupName }) =>
        GroupName !== 'default' && !tagged.some(({ id }) => id === GroupId)).map(({ GroupId }) => GroupId));
    }

    // This tag comes from EKS. AWS does not document it for disks, so those of the nodes are remembered too.
    const filters = [`Name=tag:eks:cluster-name,Values=${NAME}`, ...(disks.size > 0 ? [`Name=volume-id,Values=${[...disks].join()}`] : [])];
    add('volume', [...new Set(filters.flatMap((filter) =>
      attempt(() => ask('ec2', 'describe-volumes', 'Volumes', '--filters', filter)).map(({ VolumeId }) => VolumeId)))]);

    const ofDatabase = ['--db-instance-identifier', NAME];
    add('db-snapshot', (attempt(() => unlessNone('DBSnapshotNotFound', () =>
      ask('rds', 'describe-db-snapshots', 'DBSnapshots', ...ofDatabase))) ?? []).map((each) => each.DBSnapshotIdentifier));
    add('db-backup', (attempt(() => unlessNone('DBInstanceAutomatedBackupNotFound', () =>
      ask('rds', 'describe-db-instance-automated-backups', 'DBInstanceAutomatedBackups', ...ofDatabase))) ?? []).map((each) => each.DbiResourceId));

    attempt(() => ask('secretsmanager', 'list-secrets', 'SecretList')).filter(({ Name, Tags = [] }) => {
      const owner = Tags.find(({ Key }) => Key === 'aws:rds:primaryDBInstanceArn')?.Value;
      return Name.startsWith('rds!db-') && (owner === undefined || owner.endsWith(`:db:${NAME}`));
    }).forEach(({ ARN, Name: id }) => {
      // The list can be 5 minutes old, so ask for the secret itself.
      // Without an answer, it counts as left, and the message says so.
      const secret = attempt(() => unlessNone('ResourceNotFoundException', () => aws('secretsmanager', 'describe-secret', '--secret-id', ARN)), null);
      if (secret === undefined || secret?.DeletedDate) return;
      found.push({ type: 'secret', id, canHaveTags: false, ...(secret === null && { status: 'could not be checked' }) });
    });
    return found;
  }

  function readAll(attempt = directly) {
    const tagged = readTagged(attempt);
    return [...tagged, ...readRelated(tagged, attempt)];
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

  const look = (attempt = directly) => ({ tagged: readAll(attempt), recorded: attempt(readRecorded) });
  const list = (found) => found.map(({ type, id, status }) => (type ? `${type} ${id}${status ? ` (${status})` : ''}` : id)).join(', ') || 'nothing';

  // AWS can need some seconds until its list is up to date, so a wrong answer is asked again.
  async function readUntil(isRight, read) {
    for (let attempt = 1; ; attempt += 1) {
      const answer = read();
      if (isRight(answer) || attempt === 6) return answer;
      await sleep(10_000);
    }
  }

  function runTerraform(...args) {
    const status = terraform(...args);
    if (status !== 0) {
      throw new Error(`terraform ${args[0]} failed, see above. If the state is locked, "Who" is the run that holds the lock: see README.md`);
    }
  }

  // What AWS is still creating, changing or deleting. It can refuse to delete that now, but not later.
  // Without an answer the status is "unknown", which is not "done".
  function readBusy() {
    const { attempt, problems } = patiently(UNTIL.destroy);
    const busy = ['cluster', 'nodegroup', 'db-instance']
      .map((type) => ({ type, id: NAME, status: attempt(() => statusOf(readByName(type)), 'unknown') }))
      .filter(({ status }) => status === 'unknown' || BUSY.includes(status?.toUpperCase()));
    if (busy.length > 0) log([explainBusy(busy), ...problems].join('. '));
    return busy;
  }
  function explainBusy(busy) {
    const working = busy.filter(({ status }) => status !== 'unknown');
    const unknown = busy.filter(({ status }) => status === 'unknown').map(({ type, id }) => ({ type, id }));
    return [
      ...(working.length > 0 ? [`AWS was still working on: ${list(working)}`] : []),
      ...(unknown.length > 0 ? [`It is not known whether AWS is done with: ${list(unknown)}`] : []),
    ].join('. ');
  }

  // Returns the problem, if there is one. Each round removes what it can, so nothing waits longer than it must.
  // Terraform deletes several things at once and can run for minutes after AWS refused one of them. So it tries again also
  // if AWS is not working on anything any more. But a lock or a missing right does not go away: after 3 such tries in a row it stops.
  async function destroy() {
    let failures = 0; // in a row, while AWS was not working on anything
    for (;;) {
      let problem;
      try {
        // The time plays no role here, but Terraform wants a value.
        runTerraform('destroy', '-auto-approve', `-var=expires_at=${asText(now())}`);
        return undefined;
      } catch (error) {
        problem = error.message;
        log(problem);
      }
      let busy = readBusy();
      failures = busy.length > 0 ? 0 : failures + 1;
      if (failures === TRIES) return `${problem}. It failed ${TRIES} times, although AWS was not working on anything`;
      do {
        if (clock() + 30_000 >= UNTIL.destroy) {
          return busy.length > 0 ? `${problem}. ${explainBusy(busy)}` : problem;
        }
        await sleep(30_000);
        busy = readBusy();
        if (busy.length > 0) failures = 0;
      } while (busy.length > 0);
    }
  }

  async function down() {
    // Only to remember the disks of the nodes. Not knowing them must not stop the removal, or use up its time.
    const { attempt, problems: before } = patiently(clock() + 2 * MINUTE);
    readAll(attempt);
    before.forEach((each) => log(each));
    const problem = await destroy();
    // Terraform only knows its state, so AWS has the last word. Also after a failure, to say what is left.
    const { left, problems } = await askInRounds(
      (each) => ({ left: readAll(each) }), (answer) => answer.left.length === 0 && answer.problems.length === 0, UNTIL.questions,
    );
    if (left.length > 0 || problems.length > 0 || problem) {
      throw new Error([
        ...(left.length > 0 ? [`AWS still has: ${list(left)}`] : []),
        ...problems,
        ...(problem ? [problem] : []),
        ...(left.length > 0 && !problem
          ? ['Terraform reported success, so it does not know them. README.md says how to remove them by hand'] : []),
      ].join('. '));
    }
    log('Nothing of ours is left in AWS.');
  }

  // What Terraform does not compare: whether everything runs, and the firewall groups that EKS made.
  // For the database also what matters most, straight from AWS.
  function readProblems(vpc) {
    const nodes = readByName('nodegroup');
    const database = readByName('db-instance');
    const running = readNodes(vpc).filter(({ State }) => State?.Name === 'running').length;
    const isOpen = ({ IpPermissions }) => !Array.isArray(IpPermissions) || IpPermissions.some((rule) =>
      [rule.IpRanges, rule.Ipv6Ranges, rule.PrefixListIds].some((from) => from?.length > 0));
    const open = readGroups(vpc).filter(isOpen).map(({ GroupId }) => GroupId);
    const status = (type, found, expected) => [statusOf(found) === expected, `the ${type} is ${statusOf(found) ?? 'missing'}, not ${expected}`];
    return [
      status('cluster', readByName('cluster'), 'ACTIVE'),
      status('nodegroup', nodes, 'ACTIVE'),
      [!nodes?.health?.issues?.length, `the nodes have a problem: ${JSON.stringify(nodes?.health?.issues)}`],
      [running === NODES, `${running} nodes are running, not ${NODES}`],
      [open.length === 0, `these firewall groups let in addresses, not only groups: ${open.join(', ')}`],
      status('db-instance', database, 'available'),
      [database?.PubliclyAccessible === false, 'the database is not private'],
      [database?.StorageEncrypted === true, 'the database is not encrypted'],
      [database?.BackupRetentionPeriod === 0, 'the database keeps backups'],
      [database?.MasterUserSecret?.SecretArn !== undefined, 'the password of the database is not in Secrets Manager'],
    ].filter(([isRight]) => !isRight).map(([, problem]) => problem);
  }

  async function verify() {
    const count = (tagged, type) => tagged.filter((each) => each.type === type).length;
    const isComplete = (tagged) => tagged.length === Object.values(COMPLETE).reduce((sum, number) => sum + number, 0)
      && Object.entries(COMPLETE).every(([type, number]) => count(tagged, type) === number);
    const tagged = await readUntil(isComplete, readTagged);
    if (!isComplete(tagged)) throw new Error(`the environment is not as it should be. AWS has: ${list(tagged)}`);

    const [expiresAt, ...others] = new Set(tagged.filter(({ canHaveTags = true }) => canHaveTags).map((each) => each.expiresAt));
    if (others.length > 0) throw new Error(`the resources have different times in expires-at: ${[expiresAt, ...others].join(', ')}`);
    if (isExpired(expiresAt, now())) throw new Error(`expires-at is ${expiresAt}, so remove-expired should remove everything`);

    const { id: vpc } = tagged.find(({ type }) => type === 'vpc');
    const problems = await readUntil((found) => found.length === 0, () => readProblems(vpc));
    if (problems.length > 0) throw new Error(`the environment is not ready: ${problems.join('; ')}`);

    // Without a lock, because the role that only reads cannot write one.
    const status = terraform('plan', '-detailed-exitcode', '-lock=false', `-var=expires_at=${expiresAt}`);
    if (status === 2) throw new Error('AWS is not as environment/ describes it: Terraform would change what is shown above');
    if (status !== 0) throw new Error('could not check: terraform plan failed, see above');
    log(`The environment is complete. It expires at ${expiresAt}.`);
  }

  // Terraform only sees that the nodes do not come. AWS knows why, for example that the account may not start so many.
  function explainNodes() {
    try {
      const nodes = readByName('nodegroup');
      const reasons = (nodes?.health?.issues ?? []).map(({ message }) => message);
      for (const { name } of nodes?.resources?.autoScalingGroups ?? []) {
        reasons.push(...ask('autoscaling', 'describe-scaling-activities', 'Activities', '--auto-scaling-group-name', name)
          .filter(({ StatusCode }) => StatusCode === 'Failed').map(({ StatusMessage }) => StatusMessage));
      }
      // As JSON, because a second line in the log could be a command for GitHub.
      return reasons.length > 0 ? `. AWS says about the nodes: ${JSON.stringify([...new Set(reasons)].slice(0, 3))}` : '';
    } catch (error) {
      return `. About the nodes: ${error.message}`;
    }
  }

  async function up() {
    const problem = problemOfReader(reader, account);
    if (problem) throw new Error(`up refuses: the GitHub secret AWS_READER_ARN ${problem}. See "Your access" in README.md`);
    // The job "deploy" needs it only after 12 minutes, and they cost money.
    try {
      checkImages(aws, { version, before, incidentAi });
    } catch (error) {
      throw new Error(`up refuses: ${error.message}`);
    }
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
      // Before anything exists. So the jobs "wait" and "remove" also run if this one breaks off.
      tell('expires-at', expiresAt);
      runTerraform('apply', '-auto-approve', `-var=expires_at=${expiresAt}`);
      await verify();
    } catch (error) {
      const reason = `${error.message}${explainNodes()}`;
      log(`up failed: ${reason}. Removing what it created.`);
      try {
        await down();
      } catch (second) {
        throw new Error(`up failed: ${reason}. Removing it failed too: ${second.message}`);
      }
      // Nothing is left to wait for. If this fails, "wait" only waits for nothing.
      try {
        tell('expires-at', '');
      } catch (second) {
        log(second.message);
      }
      throw new Error(`up failed, and what it created is removed: ${reason}`);
    }
  }

  // One failed question must not stop the removal of what is expired. But without an expired time, everything must be known.
  async function decideNow() {
    const found = await askInRounds(look, (answer) => decide(answer, now()) !== 'unknown', clock() + LOOKING);
    const decision = decide(found, now());
    log(`AWS has: ${list(found.tagged)}. The state has: ${list(found.recorded)}. Decision: ${decision}.`);
    if (decision === 'unknown') throw new Error(`could not decide whether to remove something: ${found.problems.join('. ')}`);
    found.problems.forEach((each) => log(each));
    return decision;
  }

  // Looks again, because the environment can be another one after waiting in the queue.
  async function removeExpired() {
    if (await decideNow() === 'remove') await down();
  }

  return { up, verify, down, decideNow, removeExpired };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const account = process.env.AWS_ACCOUNT_ID;
  const reader = process.env.TF_VAR_reader_arn; // Terraform reads it under this name
  for (const name of namesToHide(reader)) console.log(`::add-mask::${name}`);
  const environment = createEnvironment({
    account, aws: createAws(), terraform: createTerraform(account), schedule: readSchedule, reader,
  });
  const operations = {
    up: environment.up,
    verify: environment.verify,
    down: environment.down,
    'remove-expired': environment.removeExpired,
    // Before the queue: tells the workflow whether to join it.
    look: async () => passOn('expired', await environment.decideNow() === 'remove'),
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
