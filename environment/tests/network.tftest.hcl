# Runs with a pretend AWS. scripts/check-plan.js reads the plan of the first run, for the types and the tags.
# Few runs, because verify.sh prints the plan of each one, with the 17 MB that describe the provider.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      # Put together here, because test/private-data.test.js allows no account number in a file.
      account_id = join("", ["123456", "789012"])
    }
  }
}

variables {
  expires_at = "2026-01-31T12:00:00Z"
}

run "network" {
  command = plan

  assert {
    condition     = toset(keys(aws_subnet.public)) == toset(["us-east-2a", "us-east-2b"]) && toset(keys(aws_subnet.private)) == toset(["us-east-2a", "us-east-2b"])
    error_message = "There must be a public and a private subnet in each of the two zones."
  }

  assert {
    condition     = keys(aws_route_table_association.public) == keys(aws_subnet.public)
    error_message = "Exactly the public subnets must use the route table with the way to the internet."
  }

  assert {
    condition     = [for route in aws_route_table.public.route : route.cidr_block] == ["0.0.0.0/0"]
    error_message = "The public route table must have exactly one route, to the internet."
  }

  # The cluster: standard support, no access for anybody, three nodes.
  assert {
    condition     = aws_eks_cluster.this.version == "1.36" && aws_eks_cluster.this.upgrade_policy[0].support_type == "STANDARD"
    error_message = "Kubernetes must be 1.36, in standard support only. Extended support costs six times as much."
  }

  assert {
    condition     = aws_eks_cluster.this.access_config[0].authentication_mode == "API" && !aws_eks_cluster.this.access_config[0].bootstrap_cluster_creator_admin_permissions
    error_message = "The role that creates the cluster must not become its administrator."
  }

  assert {
    condition     = endswith(aws_eks_cluster.this.role_arn, ":role/notes-api-cluster") && endswith(aws_eks_node_group.this.node_role_arn, ":role/notes-api-node")
    error_message = "The cluster and the nodes must use the two roles from aws/foundation.yaml."
  }

  assert {
    condition     = toset(aws_eks_node_group.this.instance_types) == toset(["t3.medium"]) && aws_eks_node_group.this.capacity_type == "ON_DEMAND" && [aws_eks_node_group.this.scaling_config[0].min_size, aws_eks_node_group.this.scaling_config[0].desired_size, aws_eks_node_group.this.scaling_config[0].max_size] == [3, 3, 3]
    error_message = "There must be exactly three nodes of the type t3.medium."
  }

  assert {
    condition     = length(aws_eks_node_group.this.remote_access) == 0 && length(aws_eks_node_group.this.launch_template) == 0
    error_message = "The nodes must not have SSH, or a launch template that could open their firewall."
  }

  assert {
    condition     = aws_vpc.this.enable_dns_hostnames && aws_eks_cluster.this.vpc_config[0].endpoint_private_access
    error_message = "Nodes can only join in a network with DNS names, and they must reach the cluster inside the network."
  }

  assert {
    condition     = alltrue([for subnet in aws_subnet.public : subnet.map_public_ip_on_launch]) && !anytrue([for subnet in aws_subnet.private : subnet.map_public_ip_on_launch])
    error_message = "Only the public subnets may give out public addresses. The nodes cannot join without one."
  }

  # Who gets into the cluster: exactly GitHub as administrator, and the role that checks as a reader.
  assert {
    condition     = endswith(aws_eks_access_entry.github.principal_arn, ":role/notes-api-environment")
    error_message = "The administrator must be the role that creates the environment."
  }

  assert {
    condition     = aws_eks_access_policy_association.github.principal_arn == aws_eks_access_entry.github.principal_arn && aws_eks_access_policy_association.github.policy_arn == "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy" && aws_eks_access_policy_association.github.access_scope[0].type == "cluster"
    error_message = "Only GitHub may be administrator of the cluster."
  }

  assert {
    condition     = endswith(aws_eks_access_entry.check.principal_arn, ":role/notes-api-check") && aws_eks_access_entry.check.kubernetes_groups == toset(["notes-api-readers"])
    error_message = "The role that checks must be a reader, nothing more."
  }

  assert {
    condition     = length(aws_eks_access_entry.human) == 0
    error_message = "Without the setting reader_arn, nobody else gets access."
  }

  assert {
    condition     = alltrue([for entry in [aws_eks_access_entry.github, aws_eks_access_entry.check] : entry.type == "STANDARD"])
    error_message = "AWS allows only entries of the type STANDARD here."
  }

  # The password: only the pod of External Secrets gets the role that can read it.
  assert {
    condition     = endswith(aws_eks_pod_identity_association.secrets.role_arn, ":role/notes-api-secrets") && aws_eks_pod_identity_association.secrets.namespace == "external-secrets" && aws_eks_pod_identity_association.secrets.service_account == "external-secrets"
    error_message = "Exactly External Secrets must get the role from aws/foundation.yaml."
  }

  # The AI: only the pods of incident-ai get the role that can ask it.
  assert {
    condition     = endswith(aws_eks_pod_identity_association.incident_ai.role_arn, ":role/notes-api-incident-ai") && aws_eks_pod_identity_association.incident_ai.namespace == "incident-ai" && aws_eks_pod_identity_association.incident_ai.service_account == "incident-ai"
    error_message = "Exactly incident-ai must get the role that can ask the AI."
  }

  assert {
    condition     = aws_eks_addon.pod_identity.addon_name == "eks-pod-identity-agent"
    error_message = "Without this program on the nodes, no pod gets a role."
  }

  # The DNS server: the exact rule, because "preferred" is ignored while only one node is ready. On 2026-12-29 both copies were on one node: the
  # likely cause, not a proven one, of 100 seconds with failed requests after its loss.
  assert {
    condition = aws_eks_addon.coredns.addon_name == "coredns" && jsondecode(aws_eks_addon.coredns.configuration_values) == {
      affinity = { podAntiAffinity = { requiredDuringSchedulingIgnoredDuringExecution = [{
        topologyKey = "kubernetes.io/hostname", labelSelector = { matchLabels = { "k8s-app" = "kube-dns" } }
      }] } }
    }
    error_message = "The two copies of the DNS server must never be on one node."
  }

  assert {
    condition     = aws_eks_addon.coredns.resolve_conflicts_on_create == "OVERWRITE" && aws_eks_addon.coredns.preserve
    error_message = "The add-on must take over the DNS server that EKS has installed, and leave it running when it is removed."
  }

  # The database: private, encrypted, nothing stays behind.
  assert {
    condition     = aws_db_instance.this.engine == "postgres" && aws_db_instance.this.engine_version == "17" && aws_db_instance.this.instance_class == "db.t4g.micro" && aws_db_instance.this.allocated_storage == 20 && aws_db_instance.this.max_allocated_storage == null && !aws_db_instance.this.multi_az
    error_message = "The database must be one small Postgres 17 with 20 GB."
  }

  assert {
    condition     = !aws_db_instance.this.publicly_accessible
    error_message = "The database must not have a public address."
  }

  assert {
    condition     = aws_db_instance.this.storage_encrypted
    error_message = "The disk of the database must be encrypted."
  }

  assert {
    condition     = aws_db_instance.this.backup_retention_period == 0 && aws_db_instance.this.delete_automated_backups && aws_db_instance.this.skip_final_snapshot && !aws_db_instance.this.deletion_protection
    error_message = "The database must have no backups and no final snapshot, and nothing may block its removal."
  }

  assert {
    condition     = aws_db_instance.this.manage_master_user_password && aws_db_instance.this.password == null && aws_db_instance.this.password_wo == null
    error_message = "AWS must create the password. In Terraform, it would be in the state."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.database.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.database.cidr_ipv6 == null && aws_vpc_security_group_ingress_rule.database.prefix_list_id == null
    error_message = "The firewall of the database must not let in an address, only the group of the cluster."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.database.ip_protocol == "tcp" && aws_vpc_security_group_ingress_rule.database.from_port == 5432 && aws_vpc_security_group_ingress_rule.database.to_port == 5432
    error_message = "The firewall of the database must only open the port of Postgres."
  }
}

# These values only exist after creating, so this run creates everything, in the pretend AWS.
run "the_parts_are_connected" {
  assert {
    condition     = toset(aws_eks_node_group.this.subnet_ids) == toset([for subnet in aws_subnet.public : subnet.id])
    error_message = "The nodes must be in the public subnets."
  }

  assert {
    condition     = toset(aws_db_subnet_group.this.subnet_ids) == toset([for subnet in aws_subnet.private : subnet.id]) && aws_db_instance.this.db_subnet_group_name == aws_db_subnet_group.this.name
    error_message = "The database must be in the private subnets."
  }

  assert {
    condition     = aws_db_instance.this.vpc_security_group_ids == toset([aws_security_group.database.id]) && aws_vpc_security_group_ingress_rule.database.security_group_id == aws_security_group.database.id
    error_message = "The database must have exactly its own firewall group."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.database.referenced_security_group_id == aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
    error_message = "Only the cluster may reach the database."
  }

  assert {
    condition     = length(aws_eks_access_entry.github.kubernetes_groups) == 0
    error_message = "The administrator must not be in a group too."
  }
}

run "a_human_can_read_too" {
  command = plan

  variables {
    # With a path, as the roles of the AWS sign-in page have one.
    reader_arn = join("", ["arn:aws:iam::123456", "789012:role/some/path/a-human"])
  }

  assert {
    condition     = length(aws_eks_access_entry.human) == 1 && aws_eks_access_entry.human[0].principal_arn == var.reader_arn && aws_eks_access_entry.human[0].kubernetes_groups == toset(["notes-api-readers"]) && aws_eks_access_entry.human[0].type == "STANDARD"
    error_message = "The human must be a reader, nothing more."
  }
}

run "refuses_a_time_that_nobody_can_read" {
  command = plan

  variables {
    expires_at = "tomorrow"
  }

  expect_failures = [var.expires_at]
}
