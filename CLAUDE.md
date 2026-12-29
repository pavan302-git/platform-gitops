# platform-gitops

Where `notes-api` and `incident-ai` run. The permanent foundation in AWS is one CloudFormation template: a human creates and updates it in the AWS console. The temporary environment is Terraform: a network, an EKS cluster with three nodes and an RDS database, about 27 cents per hour. GitHub creates it for 1 hour, installs both in it with Argo CD, and releases each once well and once badly: notes-api in steps, with an incident recorded in between, and incident-ai blue/green, with one real summary by an AI. Then it removes everything in the same run. By hand, `drills` breaks three things in it and measures what a client notices. Tests need Node 26 and Docker, never an AWS account.

## Map
- `aws/foundation.yaml`: everything that exists permanently in AWS
- `test/foundation.test.js`: who may sign in, what each role may do, which resources are allowed. `test/cloudformation.js` reads the template for it, and refuses what it does not understand. `test/cloudformation.test.js` checks that.
- `test/workflows.test.js`: the rights of the workflows. `test/private-data.test.js`: no email address, account number or AWS key.
- `scripts/check-foundation.js`: compares AWS with the template, only by reading. `test/check-foundation.test.js` runs it against a pretend AWS.
- `environment/`: the temporary environment, in Terraform, also the rule that the two copies of the DNS server never share a node. Its test in `tests/` uses a pretend AWS, and checks that nothing is public, unencrypted or left behind.
- `scripts/environment.js`: creates, checks and removes it, waits until its hour is over, and decides whether it is expired. It also stops Terraform before the sign-in to AWS ends. Only the workflows run it. `test/environment.test.js` runs it against a pretend AWS and a pretend Terraform.
- `cluster/`: what runs in the cluster, one Helm chart per folder. `base` has the namespaces, the quotas and the rights of readers. `argo-cd` and `applications` are what `deploy` installs. Argo CD installs `external-secrets`, `envoy-gateway`, `argo-rollouts`, `prometheus`, `notes-api` and `incident-ai` from `main`. The charts of others are checked in, unchanged. `notes-api/version.yaml` has the version of the app and the one before. `notes-api/templates/analysis.yaml` has the questions that decide about a release, and `notes-api/files/load.mjs` sends the requests for them. `test/analysis.test.js` asks the real Prometheus, `test/load.test.js` runs the program.
- `cluster/incident-ai/`: its own `version.yaml`, its route `/summaries` in the namespace of notes-api, and the check before a switch: `templates/summary.yaml` runs `files/ask.mjs`. `templates/load.yaml` is only for `blue-green`, and Argo CD never installs it. `test/incident-ai.test.js` runs both programs.
- `scripts/charts.js` renders them. `scripts/check-charts.js` compares them with Kubernetes 1.36 (`cluster/schemas/`) and with our rules: no load balancer, no disk, no secret, the right order, and enough room. `verify.sh` runs it. `test/check-charts.test.js` breaks each rule once, `test/cluster.test.js` checks where the files come from.
- `scripts/version.js`: reads both versions of each service and asks whether their images exist, for `up` and `deploy`.
- `scripts/deploy.js`: installs them after `up` and tests both services through the gateway, which passes on only `/incidents` and `/summaries`. For `verify-environment` it only looks. `test/deploy.test.js` runs it against a pretend cluster.
- `scripts/releases.js`: after `deploy`, one good release, then an incident through the gateway, and one release with a wrong setting, which must be stopped by its numbers. `scripts/report.js` writes the report, and puts all three reports on the page of the run and into a file. `test/releases.test.js` and `test/report.test.js` test them without a cluster.
- `scripts/blue-green.js`: after `releases`, one real summary, one good release of incident-ai that is switched, and one with a wrong model that must never get a request. `scripts/blue-green-report.js` writes its report. `test/blue-green.test.js` tests both with a pretend cluster. `scripts/changes.js` has what it shares with `releases.js`, also the mark in the cluster that lets `drills` start: `blue-green` leaves it at its end, also if it is red, and `releases` only if it is red.
- `scripts/drills.js`: only by hand. Kills a copy of the app, restarts the database and ends a node, each time only if everything is healthy. `scripts/drill-report.js` writes its report. `test/drills.test.js` and `test/drill-report.test.js` test them with a pretend cluster and a pretend AWS.
- `scripts/stop-terraform.sh`: the last step of a run. Ends what a cancelled run left behind, so that the lock is released. `test/stop-terraform.test.js` checks the order.
- `scripts/check-plan.js`: fails if the environment would contain another type, or a resource without our tags. `verify.sh` runs it.
- `scripts/verify.sh`: the tests, the linters for the template and the workflows, the checks of Terraform and of the charts, and the search for secrets
- `.github/workflows/`: `verify` is CI. `show-ids` and `check-foundation` are started by hand. `check-foundation-job.yml` is the second half of `check-foundation`. `up`, `down`, `verify-environment` and `drills` are started by hand. `up` also installs, releases, waits and removes, and `remove-expired` is the backup, scheduled every 30 minutes. `environment-job.yml` is the second half of `up`, `down`, `remove-expired` and `drills`, and the only file that the role in AWS trusts. It also uploads the three reports as files. `verify-environment-job.yml` is the second half of `verify-environment`.
- `.github/tools/`: the versions of the tools, pinned by digest or hash. Dependabot updates them.
- `README.md`: the steps for the human, and what to do when something fails
- Contracts, decisions and the plan are in the repository `notes-api`: `plans/`, `docs/decisions/` and `docs/architecture.md`.

## Rules
- Done means `bash scripts/verify.sh` prints `VERIFY PASSED`.
- One branch per ticket: `ticket/<id>`. Never commit to `main`. A human merges and pushes.
- Do not weaken or delete a test, or edit `scripts/verify.sh`, to get a pass.
- Never put an email address, an account number or an AWS key in a file.
- GitHub never gets the right to change the foundation stack.
