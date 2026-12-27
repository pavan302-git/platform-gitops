# platform-gitops

Where [notes-api](https://github.com/pavan302-git/notes-api) runs. It has two parts:

- **The permanent foundation in AWS:** sign-in from GitHub without stored keys, a registry for the image,
  a place for the state of Terraform, and an email before costs surprise us. It costs cents per month, and
  nothing in it is paid by the hour.
- **An environment that removes itself.** For now it is only an empty network, which has no hourly cost.

`aws/foundation.yaml` describes the foundation. **You** create and update it, in the AWS console. GitHub
has no right to change it, so no workflow can give itself more rights. The reasons are in
`docs/decisions/0007-aws-foundation.md` and `0009-disposable-environment.md` of `notes-api`.

| Role in AWS | Who can use it | What it can do |
|---|---|---|
| `notes-api-publish` | Only the workflow file `publish-job.yml` on `main` of `notes-api` | Upload images to the registry repository `notes-api` |
| `notes-api-check` | Workflows on `main` of `platform-gitops` | Read what `check-foundation` and `verify-environment` check. It sees all networks in the account, because AWS cannot limit that |
| `notes-api-environment` | Only the workflow file `environment-job.yml` on `main` of `platform-gitops` | Create network parts with our tags, and change or delete only those with `layer=temporary`. No rights to IAM or to the foundation |

## Check a change

Needs Node 26, git and Docker. On Windows, use Git Bash.

    npm ci --ignore-scripts
    bash scripts/verify.sh

It needs no AWS account and prints `VERIFY PASSED`. If it finds a secret in the git history and the
secret is real, replace it first, at the service it belongs to. Deleting it in a new commit is not
enough: it stays in the history.

## Set up AWS, once

Before you start: turn on MFA for your AWS user, and make sure that it has no access keys.

**1. Get the ids.** GitHub's sign-in names the account and the repositories with ids that never
change. In this repository, open Actions, `show-ids`, Run workflow. The log shows `OwnerId` and
`PlatformGitopsId`. For `NotesApiId`, run this in Git Bash. It uses the GitHub login that Git has
saved, without showing it, and prints one line with the id:

    printf 'protocol=https\nhost=github.com\n\n' | git credential fill |
      sed -n 's/^password=\(.*\)/header = "Authorization: Bearer \1"/p' |
      curl -sSK - https://api.github.com/repos/pavan302-git/notes-api | grep -m 1 '"id":'

**2. Create the stack.** In the AWS console:

1. Choose the region **US East (Ohio), us-east-2**, at the top right.
2. Open CloudFormation, Create stack, With new resources. Upload `aws/foundation.yaml` from `main`.
3. Stack name: `notes-api-foundation`, exactly. Fill in the three ids and your email address.
4. Leave the other settings as they are: when something fails, AWS rolls everything back.
5. Confirm that the stack creates IAM resources with custom names. Those are the three roles.
6. Wait for `CREATE_COMPLETE`.

The console keeps the uploaded file in a storage bucket named `cf-templates-...`. It is not part of
the stack. The file contains no email address and no ids.

**3. Tell GitHub the account number.** In both repositories: Settings, Secrets and variables, Actions,
Variables, New repository variable. Name: `AWS_ACCOUNT_ID`. Value: the 12 digits, without dashes.

**4. Check it.** Open Actions, `check-foundation`, Run workflow, on `main`. It is green only if every
check ran and passed.

## Use the environment

Each is a workflow: open Actions, choose it, Run workflow, on `main`.

| Workflow | What it does |
|---|---|
| `up` | Creates the environment for **1 hour**, checks it, waits, and removes it. If creating or checking fails, it removes what it created and stays red. It refuses if anything exists already, so running it again never extends the time |
| `verify-environment` | Compares AWS with what should exist. It only reads |
| `down` | Removes everything, then asks AWS whether anything is left. Green means that nothing is |
| `remove-expired` | The backup, scheduled every 30 minutes. Removes the environment when its hour is over |

**`up` runs for over an hour.** Its job `wait` sleeps until 1 minute after the hour, then its job `remove` removes
the environment. The run is green only if the removal worked too. So the environment exists a few minutes
longer than 1 hour.

- **Finished earlier?** Run `down`. It works while `up` still waits. `up` then finds nothing to remove and ends
  green. If you started a new environment in the meantime, it leaves that one alone.
- **Do not cancel `up` while it waits:** then it removes nothing. If you did, or if `wait` or `remove` is red, run
  `down`. It ignores the time, so it also removes a newer environment that was started since.
- **The schedule is only the backup.** GitHub can start `remove-expired` late, or skip it for hours. Do not rely on it.
- **Was it really removed?** Open the job `remove` in the run of `up`. Its part `run` was executed, and the log says
  "Nothing with our tags is left in AWS." After an early `down`, `run` is skipped, and the log of `look` says
  "Decision: nothing".

If two runs wait for the same queue, GitHub cancels the older one. So if your `down` shows "cancelled",
start it again.

## Change or remove it

- **Change:** merge the change first. Then open the stack, Update, replace the existing template, and
  upload the file from `main`. For another id or email address, keep the template and change the
  parameter. Then run `check-foundation`.
- **Remove:** run `down` first. Then empty the bucket `notes-api-terraform-state-...` in the S3 console, with
  "Empty": that also deletes the old versions. Then delete the stack. A bucket that is not empty blocks this.
  It removes everything the stack created, **including all images**.

## When something fails

- **"Not authorized to perform sts:AssumeRoleWithWebIdentity":** AWS does not know who is asking.
  - The run is not on `main`: start it again and choose `main`.
  - An id is wrong. The stack is created anyway, because AWS cannot check it. Compare the parameters
    of the stack with step 1, and correct them with Update.
  - `AWS_ACCOUNT_ID` is the number of another account, or the stack does not exist yet.
  - **Only `up`, `down` and `remove-expired` are refused:** the stack still has the old template. Update it.
    Until then `remove-expired` is red every 30 minutes. If the stack is up to date, compare the trust of the
    role `notes-api-environment` with the path of `environment-job.yml`.
  - **Only the job `publish` of `notes-api` is refused:** its log shows the two claims `sub` and
    `job_workflow_ref`. In IAM, open the role `notes-api-publish`, Trust relationships, and compare
    them. If the stack still has the old template, update it. If GitHub writes a claim in another way,
    correct `aws/foundation.yaml` and its test, merge, and update the stack.
- **The stack fails because the identity provider already exists:** an account can have only one for
  GitHub. In IAM, Identity providers, open `token.actions.githubusercontent.com`. If nothing uses it,
  delete it, then create the stack again. If something does, do not delete it: the template has to
  change first, to use the existing one.
- **The stack shows `ROLLBACK_COMPLETE`:** creating it failed, and AWS removed what it had created. The
  tab Events shows the first error. Delete the empty stack, solve the error, and create it again.
- **The stack shows `UPDATE_ROLLBACK_COMPLETE`:** this is something else. An update failed, and AWS went
  back to the settings from before it, which still work. **Do not delete this stack: that would remove
  all images.** The tab Events shows the first error. Solve it, then update the stack again. Until an
  update succeeds, `check-foundation` stays red.
- **"up refuses: the workflow remove-expired is off":** GitHub switches a schedule off after 60 days without
  activity in the repository. Open Actions, `remove-expired`, Enable workflow. Then start `up` again.
- **"cannot wait: ...":** the job `wait` of `up` got no usable time, so `up` does not remove the environment. Run
  `down`, but not if a newer environment was started since: `down` would remove that one too.
- **"Error acquiring the state lock":** another run holds the lock, or ended without releasing it. The message
  shows `Who`, for example `...@github-run-123`: the last part is the number of the run.
  1. Open that run: `https://github.com/pavan302-git/platform-gitops/actions/runs/123`.
  2. If it still runs, wait. **Never release the lock then:** two runs at once can damage the state.
  3. Only if it has ended, also after you cancelled it: in the S3 console, open the bucket
     `notes-api-terraform-state-...` and delete the object `environment.tfstate.tflock`. Only this one,
     never `environment.tfstate`.
  4. Run `down`. Do not wait for `remove-expired`: GitHub can start it late or skip it.
- **"AWS still has: ..., Terraform does not know them":** the state is lost, or a machine died before Terraform
  saved it. The message lists the type and the id of each resource. Remove them by hand:
  1. In the AWS console, choose the region us-east-2. Open VPC, Your VPCs, and the VPC with that id. If the
     list has no VPC, open each resource by its id.
  2. Check its tags: `project=notes-api` and `layer=temporary`. If they differ, stop.
  3. Actions, Delete VPC. That also deletes its subnets, route tables and internet gateway. A gateway that was
     never attached is in Internet gateways: delete it there.
  4. Run `down`. It must be green.
- **"could not check":** AWS did not answer, or refused to. Nothing is known, so the run is red. Run it
  again. If it stays, the message shows the reason.

## What the budget does, and does not

AWS sends an email when the costs of a month go over 5 dollars, over 10 dollars, and when it expects
them to go over 10 dollars. It counts costs before free credits are deducted. Otherwise the credits
would hide a forgotten cluster until they run out.

- **It only warns.** It stops nothing.
- **It is late:** AWS updates the numbers every 8 to 12 hours, and a cost can take longer to arrive.
- **The forecast needs about 5 weeks of data** before it says anything.
