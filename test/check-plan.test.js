// scripts/check-plan.js must fail for a plan that costs money or would be forgotten.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problemsIn } from '../scripts/check-plan.js';

const tags = { project: 'notes-api', layer: 'temporary', 'expires-at': '2026-01-31T12:00:00Z' };
const counts = {
  aws_vpc: 1, aws_subnet: 4, aws_internet_gateway: 1, aws_route_table: 1, aws_route_table_association: 2,
  aws_eks_cluster: 1, aws_eks_node_group: 1, aws_db_instance: 1, aws_db_subnet_group: 1,
  aws_security_group: 1, aws_vpc_security_group_ingress_rule: 1,
  aws_eks_access_entry: 2, aws_eks_access_policy_association: 1, aws_eks_addon: 2, aws_eks_pod_identity_association: 2,
};
const WITHOUT_TAGS = ['aws_route_table_association', 'aws_eks_access_policy_association'];

function outputWith(change = () => {}, status = 'pass') {
  const resource = (type, index = 0, itsTags = tags) => ({
    address: `${type}.x[${index}]`, type, provider_name: 'aws',
    change: { after: WITHOUT_TAGS.includes(type) ? {} : { tags: { ...itsTags } } },
  });
  const plan = {
    resource_changes: Object.entries(counts).flatMap(([type, number]) => Array.from({ length: number }, (_, index) => resource(type, index))),
    provider_schemas: {
      aws: {
        resource_schemas: Object.fromEntries([...Object.keys(counts), 'aws_nat_gateway'].map((type) =>
          [type, { block: { attributes: WITHOUT_TAGS.includes(type) ? {} : { tags: {} } } }])),
      },
    },
  };
  change(plan.resource_changes, resource);
  return [
    { type: 'test_plan', '@testrun': 'network', test_plan: plan },
    ...(status === 'pass' ? [] : [{ type: 'diagnostic', '@level': 'error', '@message': 'Error: the reason' }]),
    { type: 'test_summary', test_summary: { status } },
  ].map((message) => JSON.stringify(message)).join('\n');
}

test('passes for exactly the network, the cluster and the database', () => {
  assert.deepEqual(problemsIn(outputWith()), []);
});

test('fails for a type that is not on the list, and for one too many or too few', () => {
  assert.match(problemsIn(outputWith((all, resource) => all.push(resource('aws_nat_gateway'))))[0], /aws_nat_gateway is not on the list/);
  assert.match(problemsIn(outputWith((all, resource) => all.push(resource('aws_vpc', 1))))[0], /must be 1 of aws_vpc, not 2/);
  assert.match(problemsIn(outputWith((all) => all.shift()))[0], /must be 1 of aws_vpc, not 0/);
});

test('fails for a second cluster, node group or database, and for a firewall rule inside its group', () => {
  for (const type of ['aws_eks_cluster', 'aws_eks_node_group', 'aws_db_instance', 'aws_vpc_security_group_ingress_rule']) {
    assert.deepEqual(problemsIn(outputWith((all, resource) => all.push(resource(type, 1)))), [`there must be 1 of ${type}, not 2`]);
  }
  for (const direction of ['ingress', 'egress']) {
    const problems = problemsIn(outputWith((all) => {
      all.find(({ type }) => type === 'aws_security_group').change.after[direction] = [{ cidr_blocks: ['0.0.0.0/0'] }];
    }));
    assert.deepEqual(problems, ['aws_security_group.x[0]: a firewall rule must be a separate resource']);
  }
});

test('fails for one more entry to the cluster, for a second administrator, and for one more add-on', () => {
  for (const [type, number] of [['aws_eks_access_entry', 2], ['aws_eks_access_policy_association', 1], ['aws_eks_pod_identity_association', 2], ['aws_eks_addon', 2]]) {
    assert.deepEqual(problemsIn(outputWith((all, resource) => all.push(resource(type, number)))),
      [`there must be ${number} of ${type}, not ${number + 1}`]);
  }
});

test('fails when one of the three tags is missing or wrong', () => {
  for (const key of Object.keys(tags)) {
    assert.match(problemsIn(outputWith(([vpc]) => { delete vpc.change.after.tags[key]; }))[0], /three tags/, key);
    assert.match(problemsIn(outputWith(([vpc]) => { vpc.change.after.tags[key] = 'other'; }))[0], /three tags/, key);
  }
  assert.match(problemsIn(outputWith(([vpc]) => { vpc.change.after.tags = null; }))[0], /three tags/);
});

test('fails when the Terraform tests failed or there is no plan', () => {
  assert.deepEqual(problemsIn(outputWith(() => {}, 'fail')), ['the Terraform tests did not pass', 'Error: the reason']);
  assert.deepEqual(problemsIn(outputWith((all) => all.splice(0))), ['there is no plan to check']);
  assert.deepEqual(problemsIn(JSON.stringify({ type: 'test_summary', test_summary: { status: 'pass' } })), ['there is no plan to check']);
});
