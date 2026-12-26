# The temporary environment. For now an empty network, which costs nothing per hour.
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

locals {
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
  cidr_block = "10.0.0.0/16"
  tags       = local.tags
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
  tags              = local.tags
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
