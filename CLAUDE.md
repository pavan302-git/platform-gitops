# platform-gitops

Where `notes-api` runs. For now: the permanent foundation in AWS, one CloudFormation template. A human creates and updates it in the AWS console. Tests need Node 26 and Docker, never an AWS account.

## Map
- `aws/foundation.yaml`: everything that exists permanently in AWS
- `test/foundation.test.js`: who may sign in, what each role may do, which resources are allowed. `test/cloudformation.js` reads the template for it, and refuses what it does not understand. `test/cloudformation.test.js` checks that.
- `test/workflows.test.js`: the rights of the workflows. `test/private-data.test.js`: no email address, account number or AWS key.
- `scripts/check-foundation.js`: compares AWS with the template, only by reading. `test/check-foundation.test.js` runs it against a pretend AWS.
- `scripts/verify.sh`: the tests, the linters for the template and the workflows, and the search for secrets
- `.github/workflows/`: `verify` is CI. `show-ids` and `check-foundation` are started by hand. `check-foundation-job.yml` is the second half of `check-foundation`.
- `.github/tools/`: the versions of the tools, pinned by digest or hash. Dependabot updates them.
- `README.md`: the steps for the human, and what to do when something fails
- Contracts, decisions and the plan are in the repository `notes-api`: `plans/`, `docs/decisions/` and `docs/architecture.md`.

## Rules
- Done means `bash scripts/verify.sh` prints `VERIFY PASSED`.
- One branch per ticket: `ticket/<id>`. Never commit to `main`. A human merges and pushes.
- Do not weaken or delete a test, or edit `scripts/verify.sh`, to get a pass.
- Never put an email address, an account number or an AWS key in a file.
- GitHub never gets the right to change the foundation stack.
