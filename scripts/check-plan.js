// Reads what `terraform test -json -verbose` prints, from the standard input. Fails if the environment would contain
// a type that is not on the list, or a resource without our tags. scripts/verify.sh runs it.
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

// The cluster, its nodes and the database cost about 27 cents per hour. The others cost nothing.
// Think about cost, and about the rights in aws/foundation.yaml, before you add one.
const TYPES = {
  aws_db_instance: 1,
  aws_db_subnet_group: 1,
  aws_eks_access_entry: 2, // GitHub, and the role that checks. The human is the third, if there is one
  aws_eks_access_policy_association: 1, // the only administrator
  aws_eks_addon: 2, // the agent that gives pods their roles, and the DNS server
  aws_eks_cluster: 1,
  aws_eks_node_group: 1,
  aws_eks_pod_identity_association: 2, // External Secrets and incident-ai
  aws_internet_gateway: 1,
  aws_route_table: 1,
  aws_route_table_association: 2,
  aws_security_group: 1,
  aws_subnet: 4,
  aws_vpc: 1,
  aws_vpc_security_group_ingress_rule: 1,
};

export function problemsIn(output) {
  const messages = output.trim().split('\n').map((line) => JSON.parse(line));
  const summary = messages.find(({ type }) => type === 'test_summary')?.test_summary;
  if (summary?.status !== 'pass') {
    const errors = messages.filter((message) => message['@level'] === 'error').map((message) => message['@message']);
    return ['the Terraform tests did not pass', ...errors];
  }
  // The run "network" in environment/tests/ plans the environment as it is.
  const plan = messages.find((message) => message.type === 'test_plan' && message['@testrun'] === 'network')?.test_plan;
  if (!plan?.resource_changes?.length) return ['there is no plan to check'];

  const problems = [];
  const counts = {};
  for (const { address, type, provider_name: provider, change } of plan.resource_changes) {
    counts[type] = (counts[type] ?? 0) + 1;
    if (!Object.hasOwn(TYPES, type)) problems.push(`${address}: the type ${type} is not on the list`);
    // The tests in environment/tests/ look at the separate rule. A rule in the group itself would escape them.
    if (type === 'aws_security_group' && (change.after.ingress || change.after.egress)) {
      problems.push(`${address}: a firewall rule must be a separate resource`);
    }
    const { attributes } = plan.provider_schemas[provider].resource_schemas[type].block;
    if (!attributes.tags) continue;
    const { project, layer, 'expires-at': expiresAt } = change.after.tags ?? {};
    // The time is the one in environment/tests/network.tftest.hcl.
    if (project !== 'notes-api' || layer !== 'temporary' || expiresAt !== '2026-01-31T12:00:00Z') {
      problems.push(`${address}: it does not have our three tags`);
    }
  }
  for (const [type, number] of Object.entries(TYPES)) {
    if (counts[type] !== number) problems.push(`there must be ${number} of ${type}, not ${counts[type] ?? 0}`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = problemsIn(await text(process.stdin));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
}
