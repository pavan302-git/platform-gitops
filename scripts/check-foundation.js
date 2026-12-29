// Confirms that the foundation in AWS is as aws/foundation.yaml describes it. It only reads.
// The workflow check-foundation runs it, signed in with the role notes-api-check.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const STACK = 'notes-api-foundation';
const REGISTRIES = ['notes-api', 'incident-ai'];
// What AWS answers when the stack is older than a registry: the role may not look at it, or there is none.
const NOT_UPDATED = ['AccessDeniedException', 'RepositoryNotFoundException'];

function read(stdout, [, command]) {
  // For an empty bucket, some versions of the command line print nothing. For every other command that is an error.
  if (command === 'list-objects-v2' && stdout.trim() === '') return {};
  try {
    return JSON.parse(stdout);
  } catch {
    // Without the reason: it quotes the answer, which can be the state of Terraform, and the log is public.
    throw new Error('could not check: the answer of AWS is not readable');
  }
}

// Runs one AWS command and returns its answer. An error has the AWS error code, if AWS gave one.
export function createAws(run = spawnSync) {
  return (...args) => {
    const options = ['--region', 'us-east-2', '--output', 'json', '--cli-connect-timeout', '10', '--cli-read-timeout', '30'];
    const { status, stdout, stderr, error } = run('aws', [...args, ...options], { encoding: 'utf8', timeout: 120_000 });
    if (status === 0) return read(stdout, args);
    const code = /An error occurred \((\w+)\)/.exec(stderr ?? '')?.[1];
    throw Object.assign(new Error(`could not check: ${error?.message ?? stderr.trim()}`), { code });
  };
}

function expect(condition, problem) {
  if (!condition) throw new Error(problem);
}

function askRegistry(aws, ...args) {
  try {
    return aws('ecr', ...args);
  } catch (error) {
    if (!NOT_UPDATED.includes(error.code)) throw error;
    throw new Error(`${error.message}. Probably the stack still has an old template: update it, see "Change or remove it" in README.md`);
  }
}

function checkRegistry(aws, name) {
  return {
    [`Tags cannot be overwritten in the registry ${name}`]() {
      const [registry] = askRegistry(aws, 'describe-repositories', '--repository-names', name).repositories;
      expect(registry.imageTagMutability === 'IMMUTABLE', `the setting is ${registry.imageTagMutability}`);
    },

    [`Only the newest 10 images are kept in the registry ${name}`]() {
      const { lifecyclePolicyText } = askRegistry(aws, 'get-lifecycle-policy', '--repository-name', name);
      const { rules } = JSON.parse(lifecyclePolicyText);
      const { tagStatus, countType, countNumber } = rules[0].selection;
      expect(rules.length === 1 && tagStatus === 'any' && countType === 'imageCountMoreThan' && countNumber === 10,
        `the rules are ${lifecyclePolicyText}`);
    },
  };
}

// Every check runs, also after a failed one. Any error is a problem: "could not check" is never a pass.
export function checkFoundation(account, aws) {
  let budgetName;
  const budget = () => {
    expect(budgetName, 'could not check: the stack did not give the name of the budget');
    return ['--account-id', account, '--budget-name', budgetName];
  };

  const checks = {
    'The stack is complete'() {
      const [stack] = aws('cloudformation', 'describe-stacks', '--stack-name', STACK).Stacks;
      budgetName = stack.Outputs?.find(({ OutputKey }) => OutputKey === 'BudgetName')?.OutputValue;
      expect(['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.StackStatus), `its status is ${stack.StackStatus}`);
    },

    ...Object.assign({}, ...REGISTRIES.map((name) => checkRegistry(aws, name))),

    'The budget is 10 dollars per month, before credits'() {
      const { TimeUnit, BudgetLimit, CostTypes } = aws('budgets', 'describe-budget', ...budget()).Budget;
      expect(TimeUnit === 'MONTHLY' && Number(BudgetLimit.Amount) === 10 && BudgetLimit.Unit === 'USD',
        'it is not 10 dollars per month');
      expect(CostTypes?.IncludeCredit === false, 'it counts credits, which hide the real costs');
    },

    'The budget has its three alerts'() {
      const { Notifications } = aws('budgets', 'describe-notifications-for-budget', ...budget());
      // ThresholdType is optional, and AWS can leave it out for a percentage.
      const alerts = Notifications.map(({ NotificationType, ComparisonOperator, Threshold, ThresholdType = 'PERCENTAGE' }) =>
        `${NotificationType} ${ComparisonOperator} ${Threshold} ${ThresholdType}`);
      for (const [type, threshold] of [['ACTUAL', 50], ['ACTUAL', 100], ['FORECASTED', 100]]) {
        expect(alerts.includes(`${type} GREATER_THAN ${threshold} PERCENTAGE`),
          `the alert ${type} ${threshold}% is missing. AWS has: ${alerts.join(', ') || 'none'}`);
      }
    },

    // A dry run never creates anything. AWS only answers whether it would be allowed.
    'This role may not create a network'() {
      try {
        aws('ec2', 'create-vpc', '--cidr-block', '10.0.0.0/16', '--dry-run');
      } catch (error) {
        if (error.code === 'UnauthorizedOperation') return;
        if (error.code !== 'DryRunOperation') throw error;
      }
      throw new Error('AWS would allow it, so this role has too many rights');
    },
  };

  return Object.entries(checks).map(([name, check]) => {
    try {
      check();
      return { name };
    } catch (error) {
      return { name, problem: error.message };
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const results = checkFoundation(process.env.AWS_ACCOUNT_ID, createAws());
  for (const { name, problem } of results) console.log(problem ? `FAILED: ${name}: ${problem}` : `ok: ${name}`);
  if (results.some(({ problem }) => problem)) process.exit(1);
  console.log('FOUNDATION CHECK PASSED');
}
