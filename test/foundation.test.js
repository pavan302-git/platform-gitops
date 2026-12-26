// The rules for aws/foundation.yaml. Each test compares with the exact text that AWS will get,
// so a wider right fails, also one that nobody thought of.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillIn, readTemplate } from './cloudformation.js';

// Made-up values for everything that AWS or the human fills in.
const values = {
  OwnerId: '11', NotesApiId: '22', PlatformGitopsId: '33', AlertEmail: 'ALERT-EMAIL',
  'AWS::AccountId': 'ACCOUNT', 'AWS::Region': 'us-east-2', 'AWS::StackName': 'STACK',
  GitHubProvider: 'GITHUB-PROVIDER', Registry: 'notes-api', Budget: 'BUDGET',
};
const template = readTemplate();
const { Resources: resources } = fillIn(template, values);

const trustOnly = (subject, more = {}) => ({
  Version: '2012-10-17',
  Statement: [{
    Effect: 'Allow',
    Principal: { Federated: 'GITHUB-PROVIDER' },
    Action: 'sts:AssumeRoleWithWebIdentity',
    Condition: {
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': subject,
        ...more,
      },
    },
  }],
});

test('the template contains exactly these resources', () => {
  // None of these is paid by the hour. Think about cost and rights before you add one.
  // There is no AWS::IAM::User and no AWS::IAM::AccessKey here, and there never should be.
  // The tests below look at each of them by name, so a second one of a type needs its own tests too.
  assert.deepEqual(Object.fromEntries(Object.entries(resources).map(([name, { Type }]) => [name, Type])), {
    GitHubProvider: 'AWS::IAM::OIDCProvider',
    PublishRole: 'AWS::IAM::Role',
    CheckRole: 'AWS::IAM::Role',
    Registry: 'AWS::ECR::Repository',
    Budget: 'AWS::Budgets::Budget',
  });
  // A transform or macro could add resources that this test does not see.
  const sections = ['AWSTemplateFormatVersion', 'Description', 'Parameters', 'Resources', 'Outputs'];
  assert.deepEqual(Object.keys(template).filter((section) => !sections.includes(section)), []);
  assert.doesNotMatch(JSON.stringify(template), /Fn::Transform/);
});

test('a resource has only a type and properties, so no condition can leave it out', () => {
  for (const [name, resource] of Object.entries(resources)) {
    assert.deepEqual(Object.keys(resource).sort(), ['Properties', 'Type'], name);
  }
});

test('only GitHub Actions is an identity provider, for the audience of AWS', () => {
  const { Tags, ...provider } = resources.GitHubProvider.Properties;
  assert.deepEqual(provider, {
    Url: 'https://token.actions.githubusercontent.com',
    ClientIdList: ['sts.amazonaws.com'],
  });
});

test('there are exactly two roles, for at most 1 hour', () => {
  const roles = Object.keys(resources).filter((name) => resources[name].Type === 'AWS::IAM::Role');
  assert.deepEqual(roles.sort(), ['CheckRole', 'PublishRole']);
  for (const name of roles) {
    const role = resources[name].Properties;
    assert.equal(role.MaxSessionDuration, 3600);
    // No other way to give rights, such as ManagedPolicyArns.
    assert.deepEqual(Object.keys(role).sort(),
      ['AssumeRolePolicyDocument', 'MaxSessionDuration', 'Policies', 'RoleName', 'Tags']);
  }
});

test('publish trusts only one workflow file, on main of notes-api', () => {
  assert.deepEqual(resources.PublishRole.Properties.AssumeRolePolicyDocument,
    trustOnly('repo:pavan302-git@11/notes-api@22:ref:refs/heads/main', {
      'token.actions.githubusercontent.com:job_workflow_ref':
        'pavan302-git/notes-api/.github/workflows/publish-job.yml@refs/heads/main',
    }));
});

test('check trusts only main of platform-gitops', () => {
  assert.deepEqual(resources.CheckRole.Properties.AssumeRolePolicyDocument,
    trustOnly('repo:pavan302-git@11/platform-gitops@33:ref:refs/heads/main'));
});

test('the ids can only be numbers, so no wildcard and no other text gets into the trust', () => {
  for (const name of ['OwnerId', 'NotesApiId', 'PlatformGitopsId']) {
    assert.equal(template.Parameters[name].AllowedPattern, '^[1-9][0-9]*$');
    assert.ok(!('Default' in template.Parameters[name]));
  }
});

test('publish can only sign in to the registry and upload to our repository', () => {
  assert.deepEqual(resources.PublishRole.Properties.Policies, [{
    PolicyName: 'publish',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 'ecr:GetAuthorizationToken', Resource: '*' },
        {
          Effect: 'Allow',
          Action: [
            'ecr:BatchCheckLayerAvailability',
            'ecr:InitiateLayerUpload',
            'ecr:UploadLayerPart',
            'ecr:CompleteLayerUpload',
            'ecr:PutImage',
            'ecr:BatchGetImage',
          ],
          Resource: 'arn:aws:ecr:us-east-2:ACCOUNT:repository/notes-api',
        },
      ],
    },
  }]);
});

test('check can only read, and only what belongs to the foundation', () => {
  assert.deepEqual(resources.CheckRole.Properties.Policies, [{
    PolicyName: 'check',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: 'cloudformation:DescribeStacks',
          Resource: 'arn:aws:cloudformation:us-east-2:ACCOUNT:stack/STACK/*',
        },
        {
          Effect: 'Allow',
          Action: ['ecr:DescribeRepositories', 'ecr:GetLifecyclePolicy'],
          Resource: 'arn:aws:ecr:us-east-2:ACCOUNT:repository/notes-api',
        },
        {
          Effect: 'Allow',
          Action: 'budgets:ViewBudget',
          Resource: 'arn:aws:budgets::ACCOUNT:budget/BUDGET',
        },
      ],
    },
  }]);
});

test('the registry never overwrites a tag and keeps the newest 10 images', () => {
  const { Tags, LifecyclePolicy, ...registry } = resources.Registry.Properties;
  // No RepositoryPolicyText either: it could give others access.
  assert.deepEqual(registry, { RepositoryName: 'notes-api', ImageTagMutability: 'IMMUTABLE', EmptyOnDelete: true });
  const { rules } = JSON.parse(LifecyclePolicy.LifecyclePolicyText);
  assert.deepEqual(rules.map(({ selection, action }) => ({ selection, action })), [{
    selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 10 },
    action: { type: 'expire' },
  }]);
});

test('deleting the stack removes everything', () => {
  for (const [name, resource] of Object.entries(resources)) {
    assert.ok(!('DeletionPolicy' in resource) && !('UpdateReplacePolicy' in resource), name);
  }
});

test('the budget is 10 dollars per month, before credits, with three alerts by email', () => {
  const { Budget, NotificationsWithSubscribers } = resources.Budget.Properties;
  assert.deepEqual(Budget, {
    BudgetType: 'COST',
    TimeUnit: 'MONTHLY',
    BudgetLimit: { Amount: 10, Unit: 'USD' },
    CostTypes: { IncludeCredit: false },
  });
  const alert = (NotificationType, Threshold) => ({
    Notification: { NotificationType, Threshold, ThresholdType: 'PERCENTAGE', ComparisonOperator: 'GREATER_THAN' },
    Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'ALERT-EMAIL' }],
  });
  assert.deepEqual(NotificationsWithSubscribers, [alert('ACTUAL', 50), alert('ACTUAL', 100), alert('FORECASTED', 100)]);
});

test('the email address is hidden in AWS and has no default', () => {
  assert.equal(template.Parameters.AlertEmail.NoEcho, true);
  assert.ok(!('Default' in template.Parameters.AlertEmail));
  assert.doesNotMatch(JSON.stringify(template.Outputs), /AlertEmail/);
});

test('every resource has our two tags', () => {
  for (const [name, { Properties }] of Object.entries(resources)) {
    assert.deepEqual(Properties.Tags ?? Properties.ResourceTags,
      [{ Key: 'project', Value: 'notes-api' }, { Key: 'layer', Value: 'permanent' }], name);
  }
});
