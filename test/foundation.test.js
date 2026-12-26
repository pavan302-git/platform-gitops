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
  StateBucket: 'STATE-BUCKET',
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
    EnvironmentRole: 'AWS::IAM::Role',
    StateBucket: 'AWS::S3::Bucket',
    StateBucketPolicy: 'AWS::S3::BucketPolicy',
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

test('there are exactly three roles, for at most 1 hour', () => {
  const roles = Object.keys(resources).filter((name) => resources[name].Type === 'AWS::IAM::Role');
  assert.deepEqual(roles.sort(), ['CheckRole', 'EnvironmentRole', 'PublishRole']);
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

test('environment trusts only one workflow file, on main of platform-gitops', () => {
  assert.deepEqual(resources.EnvironmentRole.Properties.AssumeRolePolicyDocument,
    trustOnly('repo:pavan302-git@11/platform-gitops@33:ref:refs/heads/main', {
      'token.actions.githubusercontent.com:job_workflow_ref':
        'pavan302-git/platform-gitops/.github/workflows/environment-job.yml@refs/heads/main',
    }));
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

// AWS offers no way to limit these reads to our resources.
const readsEverywhere = [
  'ec2:DescribeInternetGateways',
  'ec2:DescribeNetworkAcls',
  'ec2:DescribeRouteTables',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeSubnets',
  'ec2:DescribeTags',
  'ec2:DescribeVpcs',
];
const anyOf = (type) => `arn:aws:ec2:us-east-2:ACCOUNT:${type}/*`;
const readVpcSettings = { Effect: 'Allow', Action: 'ec2:DescribeVpcAttribute', Resource: anyOf('vpc') };
const listBucket = { Effect: 'Allow', Action: 's3:ListBucket', Resource: 'arn:aws:s3:::STATE-BUCKET' };
const STATE = 'arn:aws:s3:::STATE-BUCKET/environment.tfstate';

test('check can only read: the foundation, networks, and the state of Terraform', () => {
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
        { Effect: 'Allow', Action: readsEverywhere, Resource: '*' },
        readVpcSettings,
        listBucket,
        { Effect: 'Allow', Action: 's3:GetObject', Resource: STATE },
      ],
    },
  }]);
});

test('environment can only create, change and delete network parts with our tags', () => {
  const parts = [anyOf('internet-gateway'), anyOf('route-table'), anyOf('subnet')];
  const withOurTags = {
    StringEquals: { 'aws:RequestTag/project': 'notes-api', 'aws:RequestTag/layer': 'temporary' },
    Null: { 'aws:RequestTag/expires-at': 'false' },
  };
  const onlyOurs = { StringEquals: { 'aws:ResourceTag/project': 'notes-api', 'aws:ResourceTag/layer': 'temporary' } };
  assert.deepEqual(resources.EnvironmentRole.Properties.Policies, [{
    PolicyName: 'environment',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        // Only these reads have no limit by tag or by name.
        { Effect: 'Allow', Action: [...readsEverywhere, 'ec2:DescribeNetworkInterfaces'].sort(), Resource: '*' },
        readVpcSettings,
        { Effect: 'Allow', Action: 'ec2:CreateVpc', Resource: anyOf('vpc'), Condition: withOurTags },
        {
          Effect: 'Allow',
          Action: ['ec2:CreateInternetGateway', 'ec2:CreateRouteTable', 'ec2:CreateSubnet'],
          Resource: parts,
          Condition: withOurTags,
        },
        { Effect: 'Allow', Action: ['ec2:CreateRouteTable', 'ec2:CreateSubnet'], Resource: anyOf('vpc'), Condition: onlyOurs },
        {
          Effect: 'Allow',
          Action: 'ec2:CreateTags',
          Resource: [...parts, anyOf('vpc')],
          Condition: {
            StringEquals: { 'ec2:CreateAction': ['CreateInternetGateway', 'CreateRouteTable', 'CreateSubnet', 'CreateVpc'] },
          },
        },
        {
          Effect: 'Allow',
          Action: [
            'ec2:AssociateRouteTable',
            'ec2:AttachInternetGateway',
            'ec2:CreateRoute',
            'ec2:DeleteInternetGateway',
            'ec2:DeleteRouteTable',
            'ec2:DeleteSubnet',
            'ec2:DeleteVpc',
            'ec2:DetachInternetGateway',
            'ec2:DisassociateRouteTable',
          ],
          Resource: [...parts, anyOf('vpc')],
          Condition: onlyOurs,
        },
        listBucket,
        { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject'], Resource: STATE },
        // Only the lock may be deleted.
        { Effect: 'Allow', Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'], Resource: `${STATE}.tflock` },
      ],
    },
  }]);
});

test('the state bucket is private, encrypted and versioned, and keeps old versions for 30 days', () => {
  const { Tags, ...bucket } = resources.StateBucket.Properties;
  // Exact, so there is no other setting that could open it. The bucket policy is checked below.
  assert.deepEqual(bucket, {
    BucketName: 'notes-api-terraform-state-ACCOUNT',
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
    },
    BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
    VersioningConfiguration: { Status: 'Enabled' },
    LifecycleConfiguration: {
      Rules: [{
        Id: 'old-versions',
        Status: 'Enabled',
        NoncurrentVersionExpiration: { NoncurrentDays: 30 },
        ExpiredObjectDeleteMarker: true,
      }],
    },
  });
});

test('the state bucket only accepts HTTPS, and its policy gives nobody a right', () => {
  assert.deepEqual(resources.StateBucketPolicy.Properties, {
    Bucket: 'STATE-BUCKET',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:*',
        // The bucket itself, for listing, and everything in it.
        Resource: ['arn:aws:s3:::STATE-BUCKET', 'arn:aws:s3:::STATE-BUCKET/*'],
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      }],
    },
  });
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

test('every resource has our two tags, except the bucket policy, which cannot have any', () => {
  const { StateBucketPolicy, ...taggable } = resources;
  assert.equal(StateBucketPolicy.Type, 'AWS::S3::BucketPolicy');
  for (const [name, { Properties }] of Object.entries(taggable)) {
    assert.deepEqual(Properties.Tags ?? Properties.ResourceTags,
      [{ Key: 'project', Value: 'notes-api' }, { Key: 'layer', Value: 'permanent' }], name);
  }
});
