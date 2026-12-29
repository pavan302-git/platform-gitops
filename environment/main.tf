# The temporary environment: a network, an EKS cluster with three nodes, and a Postgres database. About 27 cents per hour.
# scripts/environment.js runs Terraform here. Nobody runs it by hand.
terraform {
  required_version = ">= 1.17"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
    }
  }

  # The bucket is in aws/foundation.yaml. Its name contains the account number, so it is not in this file.
  backend "s3" {
    key          = "environment.tfstate"
    region       = "us-east-2"
    use_lockfile = true
  }
}

provider "aws" {
  region = "us-east-2"
}

variable "expires_at" {
  description = "After this time, remove-expired removes everything"
  type        = string

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.expires_at))
    error_message = "This must be a time in UTC, like 2026-01-31T12:00:00Z."
  }
}

variable "reader_arn" {
  description = "The AWS user or role of the human, who may look into the cluster. Empty: nobody"
  type        = string
  default     = ""
  # It contains the account number and a name, and the log is public. scripts/environment.js hides them too.
  sensitive = true
}

# For the addresses of the roles below. AWS answers it without any right.
data "aws_caller_identity" "this" {}

locals {
  # aws/foundation.yaml allows exactly this name for the cluster, its nodes and the database.
  name = "notes-api"

  # Every resource names these tags itself, so that the test sees them. AWS refuses to create one without them.
  tags = {
    project    = "notes-api"
    layer      = "temporary"
    expires-at = var.expires_at
  }

  # Fixed zones, because looking them up would need one more right.
  public_subnets = {
    us-east-2a = "10.0.0.0/20"
    us-east-2b = "10.0.16.0/20"
  }
  private_subnets = {
    us-east-2a = "10.0.128.0/20"
    us-east-2b = "10.0.144.0/20"
  }
}

# AWS adds a route table, a security group and a network ACL without tags. They disappear with the VPC.
resource "aws_vpc" "this" {
  cidr_block           = "10.0.0.0/16"
  enable_dns_hostnames = true # without it, nodes cannot join the cluster
  tags                 = local.tags
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = local.tags
}

resource "aws_subnet" "public" {
  for_each = local.public_subnets

  vpc_id            = aws_vpc.this.id
  availability_zone = each.key
  cidr_block        = each.value
  # The nodes need a public address to reach the internet, because there is no NAT. Their firewall lets nobody in.
  map_public_ip_on_launch = true
  tags                    = local.tags
}

# Private, because they keep the route table that comes with the VPC: it has no way to the internet.
resource "aws_subnet" "private" {
  for_each = local.private_subnets

  vpc_id            = aws_vpc.this.id
  availability_zone = each.key
  cidr_block        = each.value
  tags              = local.tags
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = local.tags

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  for_each = aws_subnet.public

  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

# The human creates every role in aws/foundation.yaml. GitHub may only hand them over: this one, and those of the nodes, of
# External Secrets and of incident-ai.
resource "aws_eks_cluster" "this" {
  name     = local.name
  version  = "1.36"
  role_arn = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-cluster"
  tags     = local.tags

  # The default of AWS is EXTENDED, which costs six times as much once the standard support ends.
  upgrade_policy {
    support_type = "STANDARD"
  }

  # Whoever creates a cluster would become its administrator, without a word about it here. The entries below say who has access.
  access_config {
    authentication_mode                         = "API"
    bootstrap_cluster_creator_admin_permissions = false
  }

  vpc_config {
    subnet_ids = [for subnet in aws_subnet.public : subnet.id]
    # Public, because GitHub's machines have no fixed address. Private too, so that the nodes reach it inside the network.
    endpoint_public_access  = true
    endpoint_private_access = true
  }
}

# Without a launch template, the nodes get only the firewall group that EKS makes. It lets in only its own members.
resource "aws_eks_node_group" "this" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = local.name
  node_role_arn   = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-node"
  subnet_ids      = [for subnet in aws_subnet.public : subnet.id]
  ami_type        = "AL2023_x86_64_STANDARD"
  instance_types  = ["t3.medium"]
  capacity_type   = "ON_DEMAND"
  tags            = local.tags

  scaling_config {
    desired_size = 3
    min_size     = 3
    max_size     = 3
  }

  # The nodes need the way to the internet to join, and until they are gone.
  depends_on = [aws_route_table_association.public]
}

# Who gets into the cluster. GitHub installs the app, so it is administrator: the role that creates this environment.
resource "aws_eks_access_entry" "github" {
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-environment"
  type          = "STANDARD"
  tags          = local.tags
}

resource "aws_eks_access_policy_association" "github" {
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = aws_eks_access_entry.github.principal_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }
}

# The other two are only in a group. cluster/base/templates/readers.yaml says what it may read: no secrets.
resource "aws_eks_access_entry" "check" {
  cluster_name      = aws_eks_cluster.this.name
  principal_arn     = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-check"
  kubernetes_groups = ["notes-api-readers"]
  type              = "STANDARD"
  tags              = local.tags
}

resource "aws_eks_access_entry" "human" {
  # Whether there is a human is no secret, only who it is.
  count = nonsensitive(var.reader_arn != "") ? 1 : 0

  cluster_name      = aws_eks_cluster.this.name
  principal_arn     = var.reader_arn
  kubernetes_groups = ["notes-api-readers"]
  type              = "STANDARD"
  tags              = local.tags
}

# A small program on each node. It gives a pod its role in AWS, without a key that somebody has to store.
resource "aws_eks_addon" "pod_identity" {
  cluster_name = aws_eks_cluster.this.name
  addon_name   = "eks-pod-identity-agent"
  tags         = local.tags

  # It is only ready when it runs on the nodes.
  depends_on = [aws_eks_node_group.this]
}

# The DNS server of the cluster, two copies. EKS installs it by itself, but lets both copies start on one node: on 2026-12-29 the drills ended
# that node, and requests failed for 100 seconds. The loss of both copies is the likely cause, but no log proves it. As an add-on, we can say that
# they never share a node. With one copy lost, there is always another node for a new one.
# No version is named: AWS then takes its default for this version of Kubernetes. The add-on is only created and deleted, never
# changed, so GitHub needs no right to update it.
resource "aws_eks_addon" "coredns" {
  cluster_name = aws_eks_cluster.this.name
  addon_name   = "coredns"
  tags         = local.tags

  # It takes over what EKS has installed. Without this, a setting that differs could stop it.
  resolve_conflicts_on_create = "OVERWRITE"
  # Deleting only ends the management by AWS. The two copies run on until their nodes are gone, as without the add-on.
  preserve = true

  configuration_values = jsonencode({
    affinity = {
      podAntiAffinity = {
        # Required, not preferred: a preferred rule is ignored as long as only one node is ready.
        requiredDuringSchedulingIgnoredDuringExecution = [{
          topologyKey   = "kubernetes.io/hostname"
          labelSelector = { matchLabels = { "k8s-app" = "kube-dns" } }
        }]
      }
    }
  })

  # AWS can return the same JSON with other spaces or in another order. The provider 6.75.0 compares only the text, so the check at the
  # end of "up" would see a change, and remove the environment. https://github.com/hashicorp/terraform-provider-aws/issues/39391
  lifecycle {
    ignore_changes = [configuration_values]
  }

  # The two copies need two nodes before it is ready.
  depends_on = [aws_eks_node_group.this]
}

# Only the pod of External Secrets gets the role that can read the password of the database.
resource "aws_eks_pod_identity_association" "secrets" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "external-secrets"
  service_account = "external-secrets"
  role_arn        = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-secrets"
  tags            = local.tags
}

# Only the pods of incident-ai get the role that can ask the AI. It can do nothing else.
resource "aws_eks_pod_identity_association" "incident_ai" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "incident-ai"
  service_account = "incident-ai"
  role_arn        = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/notes-api-incident-ai"
  tags            = local.tags
}

resource "aws_db_subnet_group" "this" {
  name       = local.name
  subnet_ids = [for subnet in aws_subnet.private : subnet.id]
  tags       = local.tags
}

# Terraform removes the rule to the outside that AWS adds by itself.
resource "aws_security_group" "database" {
  name        = "notes-api-database"
  description = "The database. Only the cluster gets in"
  vpc_id      = aws_vpc.this.id
  tags        = local.tags
}

# Separate from the group, because it needs the cluster. So the database does not have to wait for the cluster.
resource "aws_vpc_security_group_ingress_rule" "database" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  tags                         = local.tags
}

resource "aws_db_instance" "this" {
  identifier     = local.name
  engine         = "postgres"
  engine_version = "17" # AWS chooses the minor version
  instance_class = "db.t4g.micro"
  multi_az       = false
  db_name        = "notes"
  username       = "notes"
  tags           = local.tags

  # AWS creates the password and keeps it in Secrets Manager, so Terraform never sees it.
  manage_master_user_password = true

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.database.id]
  publicly_accessible    = false

  # It lives for 1 hour and starts empty each time, so nothing may stay behind.
  backup_retention_period  = 0
  delete_automated_backups = true
  skip_final_snapshot      = true
  deletion_protection      = false

  # An update would only make the hour shorter.
  auto_minor_version_upgrade = false
}
