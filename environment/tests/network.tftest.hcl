# Runs with a pretend AWS. scripts/check-plan.js reads the plan of the first run, for the types and the tags.
mock_provider "aws" {}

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
}

run "refuses_a_time_that_nobody_can_read" {
  command = plan

  variables {
    expires_at = "tomorrow"
  }

  expect_failures = [var.expires_at]
}
