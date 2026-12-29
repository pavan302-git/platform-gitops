// Runs scripts/check-foundation.js against a pretend AWS.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFoundation, createAws } from '../scripts/check-foundation.js';

const refusal = (code) => Object.assign(new Error(`could not check: ${code}`), { code });
const alert = (NotificationType, Threshold) =>
  ({ NotificationType, Threshold, ThresholdType: 'PERCENTAGE', ComparisonOperator: 'GREATER_THAN' });

const goodRegistry = () => ({
  'describe-repositories': { repositories: [{ imageTagMutability: 'IMMUTABLE' }] },
  'get-lifecycle-policy': {
    lifecyclePolicyText: JSON.stringify({
      rules: [{
        rulePriority: 1,
        selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 10 },
        action: { type: 'expire' },
      }],
    }),
  },
});

// What AWS answers when everything is right. An error is thrown. The registry of incident-ai has answers of its own.
const goodAnswers = () => ({
  'describe-stacks': {
    Stacks: [{ StackStatus: 'CREATE_COMPLETE', Outputs: [{ OutputKey: 'BudgetName', OutputValue: 'BUDGET' }] }],
  },
  ...goodRegistry(),
  ...Object.fromEntries(Object.entries(goodRegistry()).map(([command, answer]) => [`${command} incident-ai`, answer])),
  'describe-budget': {
    Budget: { TimeUnit: 'MONTHLY', BudgetLimit: { Amount: '10.0', Unit: 'USD' }, CostTypes: { IncludeCredit: false } },
  },
  'describe-notifications-for-budget': {
    Notifications: [alert('FORECASTED', 100), alert('ACTUAL', 50), alert('ACTUAL', 100)],
  },
  'create-vpc': refusal('UnauthorizedOperation'),
});

const keyOf = (command, options) => (options.includes('incident-ai') ? `${command} incident-ai` : command);

function failures(change = () => {}) {
  const answers = goodAnswers();
  change(answers);
  const aws = (service, command, ...options) => {
    const answer = answers[keyOf(command, options)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return checkFoundation('ACCOUNT', aws).filter(({ problem }) => problem).map(({ name, problem }) => `${name}: ${problem}`);
}

test('passes when everything is right', () => {
  assert.equal(checkFoundation('ACCOUNT', () => ({})).length, 8);
  assert.deepEqual(failures(), []);
  assert.deepEqual(failures((a) => { a['describe-stacks'].Stacks[0].StackStatus = 'UPDATE_COMPLETE'; }), []);
});

test('AWS may leave out that a threshold is a percentage', () => {
  const change = (type) => (a) => {
    for (const each of a['describe-notifications-for-budget'].Notifications) each.ThresholdType = type;
  };
  assert.deepEqual(failures(change(undefined)), []);
  // 50 dollars instead of 50% is a real difference, and the message shows what AWS has.
  assert.match(failures(change('ABSOLUTE_VALUE'))[0], /ACTUAL 50% is missing. AWS has: .*ACTUAL GREATER_THAN 50 ABSOLUTE_VALUE/);
});

test('asks AWS only for this, and never for the email address of the alerts', () => {
  const asked = [];
  checkFoundation('ACCOUNT', (service, command, ...options) => {
    asked.push([service, command, ...(service === 'ecr' ? options : [])].join(' '));
    return goodAnswers()[keyOf(command, options)];
  });
  // The role can read the address, with describe-subscribers-for-notification. It must not get into a log.
  assert.deepEqual(asked, [
    'cloudformation describe-stacks',
    'ecr describe-repositories --repository-names notes-api',
    'ecr get-lifecycle-policy --repository-name notes-api',
    'ecr describe-repositories --repository-names incident-ai',
    'ecr get-lifecycle-policy --repository-name incident-ai',
    'budgets describe-budget',
    'budgets describe-notifications-for-budget',
    'ec2 create-vpc',
  ]);
});

const wrong = {
  'the stack is not complete': [/stack.*UPDATE_ROLLBACK_COMPLETE/,
    (a) => { a['describe-stacks'].Stacks[0].StackStatus = 'UPDATE_ROLLBACK_COMPLETE'; }],
  'tags can be overwritten': [/tags/i, (a) => { a['describe-repositories'].repositories[0].imageTagMutability = 'MUTABLE'; }],
  'some tags can be overwritten': [/tags/i,
    (a) => { a['describe-repositories'].repositories[0].imageTagMutability = 'IMMUTABLE_WITH_EXCLUSION'; }],
  'another image limit': [/10 images/,
    (a) => { a['get-lifecycle-policy'].lifecyclePolicyText = a['get-lifecycle-policy'].lifecyclePolicyText.replace('10}', '99}'); }],
  'tags can be overwritten in the registry incident-ai': [/^Tags .* incident-ai: .*MUTABLE/,
    (a) => { a['describe-repositories incident-ai'].repositories[0].imageTagMutability = 'MUTABLE'; }],
  'another image limit in the registry incident-ai': [/10 images .* incident-ai: /, (a) => {
    const answer = a['get-lifecycle-policy incident-ai'];
    answer.lifecyclePolicyText = answer.lifecyclePolicyText.replace('10}', '99}');
  }],
  'the budget counts credits': [/credits/, (a) => { a['describe-budget'].Budget.CostTypes.IncludeCredit = true; }],
  'the budget says nothing about credits': [/credits/, (a) => { delete a['describe-budget'].Budget.CostTypes; }],
  'another amount': [/10 dollars/, (a) => { a['describe-budget'].Budget.BudgetLimit.Amount = '100.0'; }],
  'a missing alert': [/ACTUAL 50/, (a) => { a['describe-notifications-for-budget'].Notifications.splice(1, 1); }],
  'the role may create a network': [/too many rights/, (a) => { a['create-vpc'] = refusal('DryRunOperation'); }],
  'AWS accepts the network': [/too many rights/, (a) => { a['create-vpc'] = {}; }],
};
for (const [name, [expected, change]] of Object.entries(wrong)) {
  test(`fails: ${name}`, () => {
    const found = failures(change);
    assert.equal(found.length, 1);
    assert.match(found[0], expected);
  });
}

test('"could not check" is never a pass, and the other checks still run', () => {
  for (const command of Object.keys(goodAnswers())) {
    const found = failures((a) => { a[command] = refusal('RequestTimeout'); });
    // Without the stack, the name of the budget is unknown, so its two checks fail too.
    assert.equal(found.length, command === 'describe-stacks' ? 3 : 1, command);
    assert.match(found[0], /could not check/);
    assert.notEqual(failures((a) => { a[command] = {}; }).length, 0, `${command}: an empty answer`);
  }
});

test('fails, and says what to do, if the stack was not updated: the old one has neither the registry incident-ai nor the right to look at it', () => {
  for (const code of ['AccessDeniedException', 'RepositoryNotFoundException']) {
    const found = failures((a) => {
      for (const command of ['describe-repositories', 'get-lifecycle-policy']) a[`${command} incident-ai`] = refusal(code);
    });
    assert.equal(found.length, 2);
    for (const each of found) {
      assert.match(each, new RegExp(`incident-ai: could not check: ${code}`));
      assert.match(each, /the stack still has an old template: update it/);
    }
  }
  // Another error has another reason.
  assert.doesNotMatch(failures((a) => { a['describe-repositories incident-ai'] = refusal('RequestTimeout'); })[0], /update it/);
});

test('the AWS command line: an answer, a refusal, a missing program', () => {
  const answers = [
    { status: 0, stdout: '{"a":1}' },
    { status: 254, stderr: '\nAn error occurred (UnauthorizedOperation) when calling the CreateVpc operation: No.\n' },
    { status: null, error: new Error('spawnSync aws ENOENT'), stderr: null },
  ];
  const aws = createAws(() => answers.shift());
  assert.deepEqual(aws('x'), { a: 1 });
  assert.throws(() => aws('x'), { code: 'UnauthorizedOperation', message: /could not check: An error/ });
  assert.throws(() => aws('x'), { code: undefined, message: /could not check: spawnSync aws ENOENT/ });
});

test('the AWS command line: no output is only an answer when listing a bucket', () => {
  for (const stdout of ['', '\n']) {
    const aws = createAws(() => ({ status: 0, stdout }));
    assert.deepEqual(aws('s3api', 'list-objects-v2', '--bucket', 'x'), {});
    for (const args of [['ec2', 'describe-vpcs'], ['ec2', 'describe-tags'], ['s3', 'cp', 'x', '-']]) {
      assert.throws(() => aws(...args), /could not check/, args.join(' '));
    }
  }
});

test('the AWS command line: an unreadable answer is not quoted, because the log is public', () => {
  for (const stdout of ['made-up-content', '{"version":4,"made-up-content']) {
    for (const command of ['cp', 'list-objects-v2']) {
      assert.throws(() => createAws(() => ({ status: 0, stdout }))('s3', command), (error) => {
        assert.equal(error.message, 'could not check: the answer of AWS is not readable');
        assert.equal(error.cause, undefined);
        return true;
      });
    }
  }
});
