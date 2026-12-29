// The rules for aws/foundation.yaml. Each test compares with the exact text that AWS will get,
// so a wider right fails, also one that nobody thought of.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { fillIn, readTemplate } from './cloudformation.js';

// Made-up values for everything that AWS or the human fills in.
const values = {
  OwnerId: '11', NotesApiId: '22', PlatformGitopsId: '33', AlertEmail: 'ALERT-EMAIL',
  'AWS::AccountId': 'ACCOUNT', 'AWS::Region': 'us-east-2', 'AWS::StackName': 'STACK',
  GitHubProvider: 'GITHUB-PROVIDER', Registry: 'notes-api', Budget: 'BUDGET',
  StateBucket: 'STATE-BUCKET', ClusterRole: 'notes-api-cluster', NodeRole: 'notes-api-node', SecretsRole: 'notes-api-secrets',
  EnvironmentAccessPolicy: 'ACCESS-POLICY', IncidentAiRegistry: 'incident-ai', IncidentAiRole: 'notes-api-incident-ai',
};
// The same order on every computer, whatever its language.
const byText = (one, other) => (one < other ? -1 : Number(one > other));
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
    EnvironmentAccessPolicy: 'AWS::IAM::ManagedPolicy',
    ClusterRole: 'AWS::IAM::Role',
    NodeRole: 'AWS::IAM::Role',
    SecretsRole: 'AWS::IAM::Role',
    IncidentAiRole: 'AWS::IAM::Role',
    EksServiceRole: 'AWS::IAM::ServiceLinkedRole',
    EksNodesServiceRole: 'AWS::IAM::ServiceLinkedRole',
    RdsServiceRole: 'AWS::IAM::ServiceLinkedRole',
    StateBucket: 'AWS::S3::Bucket',
    StateBucketPolicy: 'AWS::S3::BucketPolicy',
    Registry: 'AWS::ECR::Repository',
    IncidentAiRegistry: 'AWS::ECR::Repository',
    Budget: 'AWS::Budgets::Budget',
  });
  // A transform or macro could add resources that this test does not see.
  const sections = ['AWSTemplateFormatVersion', 'Description', 'Parameters', 'Resources', 'Outputs'];
  assert.deepEqual(Object.keys(template).filter((section) => !sections.includes(section)), []);
  assert.doesNotMatch(JSON.stringify(template), /Fn::Transform/);
});

test('a resource has only a type and properties, so no condition can leave it out', () => {
  for (const [name, resource] of Object.entries(resources)) {
    assert.deepEqual(Object.keys(resource).sort(byText), ['Properties', 'Type'], name);
  }
});

test('only GitHub Actions is an identity provider, for the audience of AWS', () => {
  const { Tags, ...provider } = resources.GitHubProvider.Properties;
  assert.deepEqual(provider, {
    Url: 'https://token.actions.githubusercontent.com',
    ClientIdList: ['sts.amazonaws.com'],
  });
});

test('there are exactly three roles for GitHub, for at most 1 hour, two for AWS, one for External Secrets and one for incident-ai', () => {
  const roles = Object.keys(resources).filter((name) => resources[name].Type === 'AWS::IAM::Role');
  assert.deepEqual(roles.sort(byText), ['CheckRole', 'ClusterRole', 'EnvironmentRole', 'IncidentAiRole', 'NodeRole', 'PublishRole', 'SecretsRole']);
  for (const name of ['CheckRole', 'EnvironmentRole', 'PublishRole']) {
    const role = resources[name].Properties;
    assert.equal(role.MaxSessionDuration, 3600);
    // No other way to give rights, such as ManagedPolicyArns. Only "environment" has one, because its rights do not fit into one policy.
    const { ManagedPolicyArns, ...others } = role;
    assert.deepEqual(ManagedPolicyArns, name === 'EnvironmentRole' ? ['ACCESS-POLICY'] : undefined, name);
    assert.deepEqual(Object.keys(others).sort(byText),
      ['AssumeRolePolicyDocument', 'MaxSessionDuration', 'Policies', 'RoleName', 'Tags']);
  }
});

test('the roles of the cluster and the nodes trust only their own service, and have only the rights that AWS defines for it', () => {
  const role = (RoleName, Service, ...policies) => ({
    RoleName,
    AssumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service }, Action: 'sts:AssumeRole' }],
    },
    ManagedPolicyArns: policies.map((policy) => `arn:aws:iam::aws:policy/${policy}`),
  });
  for (const [name, expected] of Object.entries({
    ClusterRole: role('notes-api-cluster', 'eks.amazonaws.com', 'AmazonEKSClusterPolicy'),
    NodeRole: role('notes-api-node', 'ec2.amazonaws.com',
      'AmazonEC2ContainerRegistryPullOnly', 'AmazonEKS_CNI_Policy', 'AmazonEKSWorkerNodePolicy'),
  })) {
    const { Tags, ...properties } = resources[name].Properties;
    assert.deepEqual(properties, expected, name);
  }
});

test('the service roles are exactly those of EKS, its nodes and RDS', () => {
  for (const [name, AWSServiceName] of Object.entries({
    EksServiceRole: 'eks.amazonaws.com', EksNodesServiceRole: 'eks-nodegroup.amazonaws.com', RdsServiceRole: 'rds.amazonaws.com',
  })) assert.deepEqual(resources[name].Properties, { AWSServiceName }, name);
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

// Both images: the app and the service incident-ai. Each by its full name.
const bothRegistries = ['notes-api', 'incident-ai'].map((name) => `arn:aws:ecr:us-east-2:ACCOUNT:repository/${name}`);

test('publish can only sign in to the registry and upload to our two repositories', () => {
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
          Resource: bothRegistries,
        },
      ],
    },
  }]);
});

// AWS offers no way to limit these reads to our resources.
const readsEverywhere = [
  'ec2:DescribeInstances',
  'ec2:DescribeInternetGateways',
  'ec2:DescribeNetworkAcls',
  'ec2:DescribeRouteTables',
  'ec2:DescribeSecurityGroupRules',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeSubnets',
  'ec2:DescribeTags',
  'ec2:DescribeVpcs',
];
const anyOf = (type) => `arn:aws:ec2:us-east-2:ACCOUNT:${type}/*`;
const readVpcSettings = { Effect: 'Allow', Action: 'ec2:DescribeVpcAttribute', Resource: anyOf('vpc') };
const listBucket = { Effect: 'Allow', Action: 's3:ListBucket', Resource: 'arn:aws:s3:::STATE-BUCKET' };
const STATE = 'arn:aws:s3:::STATE-BUCKET/environment.tfstate';
const CLUSTER = 'arn:aws:eks:us-east-2:ACCOUNT:cluster/notes-api';
const eks = [CLUSTER, 'arn:aws:eks:us-east-2:ACCOUNT:nodegroup/notes-api/notes-api/*'];
// Everything in our cluster that has to do with access. An address ends in an internal id.
const inCluster = ['access-entry', 'addon', 'podidentityassociation'].map((type) => `arn:aws:eks:us-east-2:ACCOUNT:${type}/notes-api/*`);
const inRds = (...names) => names.map((name) => `arn:aws:rds:us-east-2:ACCOUNT:${name}`);
const database = inRds('db:notes-api', 'subgrp:notes-api');
const readCluster = { Effect: 'Allow', Action: ['eks:DescribeCluster', 'eks:DescribeNodegroup', 'eks:ListNodegroups'], Resource: eks };
const readDatabase = { Effect: 'Allow', Action: ['rds:DescribeDBSubnetGroups', 'rds:ListTagsForResource'], Resource: database };

const readAccess = {
  Effect: 'Allow',
  Action: ['eks:DescribeAccessEntry', 'eks:DescribeAddon', 'eks:DescribePodIdentityAssociation', 'eks:ListAssociatedAccessPolicies'],
  Resource: inCluster,
};

test('check can only read: the foundation, networks, machines, the cluster, databases, and the state of Terraform', () => {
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
          Resource: bothRegistries,
        },
        {
          Effect: 'Allow',
          Action: 'budgets:ViewBudget',
          Resource: 'arn:aws:budgets::ACCOUNT:budget/BUDGET',
        },
        { Effect: 'Allow', Action: readsEverywhere, Resource: '*' },
        readVpcSettings,
        readCluster,
        readAccess,
        readDatabase,
        { Effect: 'Allow', Action: 'rds:DescribeDBInstances', Resource: inRds('db:*')[0] },
        listBucket,
        { Effect: 'Allow', Action: 's3:GetObject', Resource: STATE },
      ],
    },
  }]);
});

const withOurTags = {
  StringEquals: { 'aws:RequestTag/project': 'notes-api', 'aws:RequestTag/layer': 'temporary' },
  Null: { 'aws:RequestTag/expires-at': 'false' },
};
const onlyOurs = { StringEquals: { 'aws:ResourceTag/project': 'notes-api', 'aws:ResourceTag/layer': 'temporary' } };
const inOurCluster = { ...withOurTags, StringEquals: { ...withOurTags.StringEquals, ...onlyOurs.StringEquals } };

test('environment can only create, change and delete what has our tags', () => {
  assert.deepEqual(resources.EnvironmentRole.Properties.Policies, [{
    PolicyName: 'environment',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        // Only these reads have no limit at all. Those with a * at the end of an address, below, have none by tag or by name.
        {
          Effect: 'Allow',
          Action: [
            ...readsEverywhere, 'autoscaling:DescribeScalingActivities', 'ec2:DescribeNetworkInterfaces',
            'ec2:DescribeVolumes', 'secretsmanager:ListSecrets',
          ].sort(byText),
          Resource: '*',
        },
        readVpcSettings,
        { Effect: 'Allow', Action: 'ec2:CreateVpc', Resource: anyOf('vpc'), Condition: withOurTags },
        {
          Effect: 'Allow',
          Action: ['ec2:AuthorizeSecurityGroupIngress', 'ec2:CreateInternetGateway', 'ec2:CreateRouteTable', 'ec2:CreateSubnet'],
          // Not the firewall group itself: then our tags on a rule would be enough to open any group.
          Resource: [anyOf('internet-gateway'), anyOf('route-table'), anyOf('security-group-rule'), anyOf('subnet')],
          Condition: withOurTags,
        },
        { Effect: 'Allow', Action: 'ec2:CreateSecurityGroup', Resource: anyOf('security-group'), Condition: withOurTags },
        {
          Effect: 'Allow',
          Action: ['ec2:CreateRouteTable', 'ec2:CreateSecurityGroup', 'ec2:CreateSubnet'],
          Resource: anyOf('vpc'),
          Condition: onlyOurs,
        },
        {
          Effect: 'Allow',
          Action: 'ec2:CreateTags',
          Resource: ['internet-gateway', 'route-table', 'security-group', 'security-group-rule', 'subnet', 'vpc'].map(anyOf),
          Condition: {
            StringEquals: {
              'ec2:CreateAction': [
                'AuthorizeSecurityGroupIngress', 'CreateInternetGateway', 'CreateRouteTable', 'CreateSecurityGroup', 'CreateSubnet', 'CreateVpc',
              ],
            },
          },
        },
        {
          Effect: 'Allow',
          Action: [
            'ec2:AssociateRouteTable',
            'ec2:AttachInternetGateway',
            'ec2:AuthorizeSecurityGroupIngress',
            'ec2:CreateRoute',
            'ec2:DeleteInternetGateway',
            'ec2:DeleteRouteTable',
            'ec2:DeleteSecurityGroup',
            'ec2:DeleteSubnet',
            'ec2:DeleteVpc',
            'ec2:DetachInternetGateway',
            'ec2:DisassociateRouteTable',
            'ec2:ModifySubnetAttribute',
            'ec2:ModifyVpcAttribute',
            'ec2:RevokeSecurityGroupEgress',
            'ec2:RevokeSecurityGroupIngress',
          ],
          Resource: ['internet-gateway', 'route-table', 'security-group', 'subnet', 'vpc'].map(anyOf),
          Condition: onlyOurs,
        },
        // For the drills: end a node of our group in our cluster, and nothing else. The tags come from EKS.
        {
          Effect: 'Allow',
          Action: 'ec2:TerminateInstances',
          Resource: anyOf('instance'),
          Condition: { StringEquals: { 'aws:ResourceTag/eks:cluster-name': 'notes-api', 'aws:ResourceTag/eks:nodegroup-name': 'notes-api' } },
        },
        // The only rights in IAM: hand over exactly these two roles, and only to EKS. The two after it only read.
        {
          Effect: 'Allow',
          Action: 'iam:PassRole',
          Resource: ['arn:aws:iam::ACCOUNT:role/notes-api-cluster', 'arn:aws:iam::ACCOUNT:role/notes-api-node'],
          Condition: { StringEquals: { 'iam:PassedToService': 'eks.amazonaws.com' } },
        },
        {
          Effect: 'Allow',
          Action: 'iam:GetRole',
          Resource: [
            'arn:aws:iam::ACCOUNT:role/aws-service-role/eks-nodegroup.amazonaws.com/AWSServiceRoleForAmazonEKSNodegroup',
            'arn:aws:iam::ACCOUNT:role/notes-api-cluster',
            'arn:aws:iam::ACCOUNT:role/notes-api-node',
          ],
        },
        {
          Effect: 'Allow',
          Action: 'iam:ListAttachedRolePolicies',
          Resource: ['arn:aws:iam::ACCOUNT:role/notes-api-cluster', 'arn:aws:iam::ACCOUNT:role/notes-api-node'],
        },
        {
          Effect: 'Allow',
          Action: 'eks:CreateCluster',
          Resource: CLUSTER,
          Condition: { ...withOurTags, Bool: { 'eks:bootstrapClusterCreatorAdminPermissions': 'false' } },
        },
        { Effect: 'Allow', Action: 'eks:CreateNodegroup', Resource: CLUSTER, Condition: inOurCluster },
        { Effect: 'Allow', Action: 'eks:TagResource', Resource: eks, Condition: withOurTags },
        { Effect: 'Allow', Action: ['eks:DeleteCluster', 'eks:DeleteNodegroup'], Resource: eks, Condition: onlyOurs },
        { Effect: 'Allow', Action: ['eks:DescribeCluster', 'eks:ListNodegroups'], Resource: CLUSTER },
        // Wider than the name, but only for reading: Terraform asks for the group until it is gone.
        { Effect: 'Allow', Action: 'eks:DescribeNodegroup', Resource: 'arn:aws:eks:us-east-2:ACCOUNT:nodegroup/notes-api/*' },
        {
          Effect: 'Allow',
          Action: ['rds:AddTagsToResource', 'rds:CreateDBInstance', 'rds:CreateDBSubnetGroup'],
          Resource: database,
          Condition: withOurTags,
        },
        { Effect: 'Allow', Action: 'rds:CreateDBInstance', Resource: inRds('og:default:postgres-17', 'pg:default.postgres17') },
        { Effect: 'Allow', Action: ['rds:DeleteDBInstance', 'rds:DeleteDBSubnetGroup'], Resource: database, Condition: onlyOurs },
        // For the drills: restart exactly our database.
        { Effect: 'Allow', Action: 'rds:RebootDBInstance', Resource: inRds('db:notes-api')[0], Condition: onlyOurs },
        readDatabase,
        {
          Effect: 'Allow',
          Action: ['rds:DescribeDBInstanceAutomatedBackups', 'rds:DescribeDBInstances', 'rds:DescribeDBSnapshots'],
          Resource: inRds('auto-backup:*', 'db:*', 'snapshot:*'),
        },
        // Without GetSecretValue, so nobody in GitHub can read the password.
        {
          Effect: 'Allow',
          Action: ['secretsmanager:CreateSecret', 'secretsmanager:DescribeSecret', 'secretsmanager:TagResource'],
          Resource: 'arn:aws:secretsmanager:us-east-2:ACCOUNT:secret:rds!db-*',
        },
        { Effect: 'Allow', Action: 'kms:DescribeKey', Resource: 'arn:aws:kms:us-east-2:ACCOUNT:key/*' },
        listBucket,
        { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject'], Resource: STATE },
        // Only the lock may be deleted.
        { Effect: 'Allow', Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'], Resource: `${STATE}.tflock` },
      ],
    },
  }]);
});

test('environment decides who gets into our cluster: itself as administrator, anybody else only as a reader', () => {
  const { ManagedPolicyName, PolicyDocument, ...others } = resources.EnvironmentAccessPolicy.Properties;
  assert.equal(ManagedPolicyName, 'notes-api-environment-access');
  assert.deepEqual(Object.keys(others), ['Description'], 'only the role itself says that it has this policy');
  assert.deepEqual(PolicyDocument, {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: 'eks:CreateAccessEntry',
        Resource: CLUSTER,
        Condition: {
          ...inOurCluster,
          StringEquals: { ...inOurCluster.StringEquals, 'eks:accessEntryType': 'STANDARD' },
          ArnLike: { 'eks:principalArn': 'arn:aws:iam::ACCOUNT:*' },
          'ForAllValues:StringEquals': { 'eks:kubernetesGroups': 'notes-api-readers' },
        },
      },
      {
        Effect: 'Allow',
        Action: 'eks:AssociateAccessPolicy',
        // Only its own entry.
        Resource: 'arn:aws:eks:us-east-2:ACCOUNT:access-entry/notes-api/role/ACCOUNT/notes-api-environment/*',
        Condition: {
          StringEquals: { 'eks:accessScope': 'cluster' },
          ArnEquals: { 'eks:policyArn': 'arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy' },
        },
      },
      { Effect: 'Allow', Action: ['eks:CreateAddon', 'eks:CreatePodIdentityAssociation'], Resource: CLUSTER, Condition: inOurCluster },
      { Effect: 'Allow', Action: 'eks:TagResource', Resource: inCluster, Condition: withOurTags },
      {
        Effect: 'Allow',
        Action: ['eks:DeleteAccessEntry', 'eks:DeleteAddon', 'eks:DeletePodIdentityAssociation', 'eks:DisassociateAccessPolicy'],
        Resource: inCluster,
      },
      readAccess,
      {
        Effect: 'Allow',
        Action: 'iam:PassRole',
        Resource: ['secrets', 'incident-ai'].map((name) => `arn:aws:iam::ACCOUNT:role/notes-api-${name}`),
        Condition: { StringEquals: { 'iam:PassedToService': 'pods.eks.amazonaws.com' } },
      },
      {
        Effect: 'Allow',
        Action: 'iam:GetRole',
        Resource: ['check', 'environment', 'secrets', 'incident-ai'].map((name) => `arn:aws:iam::ACCOUNT:role/notes-api-${name}`),
      },
      { Effect: 'Allow', Action: 'ecr:DescribeImages', Resource: bothRegistries },
    ],
  });
});

test('a human with a role that has a path can get an entry, and GitHub can read and delete it', () => {
  // How AWS compares: * stands for any characters, also for a slash.
  const fits = (pattern, text) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(text);
  const { Statement: statements } = resources.EnvironmentAccessPolicy.Properties.PolicyDocument;
  const principal = statements.find(({ Action }) => Action === 'eks:CreateAccessEntry').Condition.ArnLike['eks:principalArn'];
  assert.ok(fits(principal, 'arn:aws:iam::ACCOUNT:role/some/path/a-role'));
  assert.ok(!fits(principal, 'arn:aws:iam::OTHER:role/some/path/a-role'));
  // AWS does not say whether the address of the entry keeps the path. If a right did not fit, every removal would be red.
  for (const name of ['a-role', 'some/path/a-role']) {
    const entry = `arn:aws:eks:us-east-2:ACCOUNT:access-entry/notes-api/role/ACCOUNT/${name}/an-id`;
    for (const action of ['eks:DescribeAccessEntry', 'eks:DeleteAccessEntry', 'eks:TagResource']) {
      const { Resource } = statements.find(({ Action }) => [Action].flat().includes(action));
      assert.ok(Resource.some((pattern) => fits(pattern, entry)), `${action} ${name}`);
      assert.ok(!Resource.some((pattern) => fits(pattern, entry.replace('/notes-api/', '/other/'))), action);
    }
    const [administrator] = statements.filter(({ Action }) => Action === 'eks:AssociateAccessPolicy');
    assert.ok(!fits(administrator.Resource, entry), 'a human must never become administrator');
  }
});

test('only External Secrets in our cluster can read passwords of databases, and it can do nothing else', () => {
  const { Tags, ...role } = resources.SecretsRole.Properties;
  assert.deepEqual(role, {
    RoleName: 'notes-api-secrets',
    AssumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Principal: { Service: 'pods.eks.amazonaws.com' },
        Action: ['sts:AssumeRole', 'sts:TagSession'],
        Condition: {
          StringEquals: {
            'aws:RequestTag/eks-cluster-arn': CLUSTER,
            'aws:RequestTag/kubernetes-namespace': 'external-secrets',
            'aws:RequestTag/kubernetes-service-account': 'external-secrets',
          },
        },
      }],
    },
    Policies: [{
      PolicyName: 'secrets',
      PolicyDocument: {
        Version: '2012-10-17',
        Statement: [{
          Effect: 'Allow',
          Action: 'secretsmanager:GetSecretValue',
          Resource: 'arn:aws:secretsmanager:us-east-2:ACCOUNT:secret:rds!db-*',
        }],
      },
    }],
  });
});

test('only incident-ai in our cluster can ask the AI: exactly one model, in our region, and it can do nothing else', () => {
  const { Tags, ...role } = resources.IncidentAiRole.Properties;
  assert.deepEqual(role, {
    RoleName: 'notes-api-incident-ai',
    AssumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Principal: { Service: 'pods.eks.amazonaws.com' },
        Action: ['sts:AssumeRole', 'sts:TagSession'],
        Condition: {
          StringEquals: {
            'aws:RequestTag/eks-cluster-arn': CLUSTER,
            'aws:RequestTag/kubernetes-namespace': 'incident-ai',
            'aws:RequestTag/kubernetes-service-account': 'incident-ai',
          },
        },
      }],
    },
    Policies: [{
      PolicyName: 'incident-ai',
      PolicyDocument: {
        Version: '2012-10-17',
        Statement: [{
          Effect: 'Allow',
          // Without InvokeModelWithResponseStream, so no streaming.
          Action: 'bedrock:InvokeModel',
          Resource: [
            // No account number: a foundation model belongs to AWS. An inference profile would have one.
            'arn:aws:bedrock:us-east-2::foundation-model/amazon.nova-lite-v1:0',
            // AWS asks for the right on the project too. Only the default one of our account, and it alone allows no model.
            'arn:aws:bedrock:us-east-2:ACCOUNT:project/default',
          ],
        }],
      },
    }],
  });
});

test('no other role or policy has a right for the AI, so GitHub cannot call it itself', () => {
  const { IncidentAiRole, ...others } = resources;
  assert.match(JSON.stringify(IncidentAiRole), /bedrock:/);
  assert.doesNotMatch(JSON.stringify(others), /bedrock/i);
});

// Every policy of every role, also one that is added later.
const allActions = (name) => {
  const { Policies = [], ManagedPolicyArns = [] } = resources[name].Properties;
  const documents = [...Policies.map((policy) => policy.PolicyDocument),
    ...(ManagedPolicyArns.includes('ACCESS-POLICY') ? [resources.EnvironmentAccessPolicy.Properties.PolicyDocument] : [])];
  return documents.flatMap(({ Statement }) => Statement.flatMap(({ Action }) => Action));
};

test('GitHub cannot read a password from AWS, and cannot change a role or a policy', () => {
  for (const name of ['CheckRole', 'EnvironmentRole', 'PublishRole']) {
    const actions = allActions(name);
    assert.ok(actions.length > 0 && actions.every((action) => !action.includes('*')), name);
    assert.ok(!actions.some((action) => /^secretsmanager:.*(GetSecretValue|Put|Update)/.test(action)), name);
    const inIam = [...new Set(actions.filter((action) => action.startsWith('iam:')))].sort(byText);
    assert.deepEqual(inIam, name === 'EnvironmentRole' ? ['iam:GetRole', 'iam:ListAttachedRolePolicies', 'iam:PassRole'] : [], name);
  }
});

test('only the drills can end a machine or restart the database, and nobody can make another machine look like a node', () => {
  const documents = ['CheckRole', 'EnvironmentRole', 'PublishRole'].flatMap((name) => [
    ...resources[name].Properties.Policies.map(({ PolicyDocument }) => PolicyDocument), ...(name === 'EnvironmentRole' ? [resources.EnvironmentAccessPolicy.Properties.PolicyDocument] : []),
  ]);
  const statements = documents.flatMap(({ Statement }) => Statement).map((each) => ({ ...each, actions: [each.Action].flat(), places: [each.Resource].flat() }));
  const changing = statements.flatMap(({ actions }) => actions).filter((action) => /^(ec2:.*Instance|rds:.*DBInstance$|autoscaling:)/.test(action) && !/:Describe/.test(action));
  assert.deepEqual(changing.sort(byText), ['ec2:TerminateInstances', 'rds:CreateDBInstance', 'rds:CreateDBInstance', 'rds:DeleteDBInstance', 'rds:RebootDBInstance']);
  // The right to end a machine depends on its tags. So no right to set tags may reach a machine, not even while something is created.
  for (const { actions, places } of statements.filter(({ actions: list }) => list.some((action) => /^ec2:(CreateTags|DeleteTags|RunInstances|CreateFleet|CreateLaunchTemplate)/.test(action)))) {
    assert.deepEqual(actions, ['ec2:CreateTags']);
    assert.ok(places.every((place) => !/\*$/.test(place.replace(/\/\*$/, '')) && !/:instance\//.test(place)), `${places}`);
  }
});

test('the rights of a role fit into what AWS allows', () => {
  for (const { Type, Properties } of Object.values(resources)) {
    if (Type !== 'AWS::IAM::Role') continue;
    // AWS allows 10240 characters. The real account number and names are longer than the ones made up here.
    assert.ok(JSON.stringify(Properties.Policies ?? []).length < 9000, Properties.RoleName);
  }
});

test('with names of the real length, every policy stays below the limit of AWS', () => {
  const number = '1234'.repeat(3); // put together here: see private-data.test.js
  const real = fillIn(template, {
    ...values, 'AWS::AccountId': number, StateBucket: `notes-api-terraform-state-${number}`,
    'AWS::StackName': 'notes-api-foundation', Budget: `Budget-${'x'.repeat(12)}`,
  }).Resources;
  const sizeOf = (document) => JSON.stringify(document).length; // AWS does not count spaces
  for (const [name, { Type, Properties }] of Object.entries(real)) {
    if (Type === 'AWS::IAM::ManagedPolicy') assert.ok(sizeOf(Properties.PolicyDocument) <= 6144, name);
    if (Type !== 'AWS::IAM::Role') continue;
    // All policies inside a role count together. The trust has its own limit.
    const inside = (Properties.Policies ?? []).reduce((sum, { PolicyDocument }) => sum + sizeOf(PolicyDocument), 0);
    assert.ok(inside <= 10_240, `${name}: ${inside}`);
    assert.ok(sizeOf(Properties.AssumeRolePolicyDocument) <= 2048, name);
  }
});

test('the template stays below the smaller limit of AWS', () => {
  // The console uploads it to a bucket, and then 1 MB is allowed. Below 51200 bytes, every other way works too.
  assert.ok(statSync(new URL('../aws/foundation.yaml', import.meta.url)).size <= 51_200);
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

for (const [resource, RepositoryName] of [['Registry', 'notes-api'], ['IncidentAiRegistry', 'incident-ai']]) {
  test(`the registry ${RepositoryName} never overwrites a tag and keeps the newest 10 images`, () => {
    const { Tags, LifecyclePolicy, ...registry } = resources[resource].Properties;
    // No RepositoryPolicyText either: it could give others access.
    assert.deepEqual(registry, { RepositoryName, ImageTagMutability: 'IMMUTABLE', EmptyOnDelete: true });
    const { rules } = JSON.parse(LifecyclePolicy.LifecyclePolicyText);
    assert.deepEqual(rules.map(({ selection, action }) => ({ selection, action })), [{
      selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 10 },
      action: { type: 'expire' },
    }]);
  });
}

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

test('every resource has our two tags, except the two policies and the service roles, which cannot have any', () => {
  const { StateBucketPolicy, EnvironmentAccessPolicy, EksServiceRole, EksNodesServiceRole, RdsServiceRole, ...taggable } = resources;
  assert.equal(StateBucketPolicy.Type, 'AWS::S3::BucketPolicy');
  assert.equal(EnvironmentAccessPolicy.Type, 'AWS::IAM::ManagedPolicy');
  for (const { Type } of [EksServiceRole, EksNodesServiceRole, RdsServiceRole]) assert.equal(Type, 'AWS::IAM::ServiceLinkedRole');
  for (const [name, { Properties }] of Object.entries(taggable)) {
    assert.deepEqual(Properties.Tags ?? Properties.ResourceTags,
      [{ Key: 'project', Value: 'notes-api' }, { Key: 'layer', Value: 'permanent' }], name);
  }
});
