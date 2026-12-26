# platform-gitops

Where [notes-api](https://github.com/pavan302-git/notes-api) runs. For now it holds the permanent
foundation in AWS: sign-in from GitHub without stored keys, a registry for the image, and an email
before costs surprise us. It costs cents per month, and nothing in it is paid by the hour.

`aws/foundation.yaml` describes all of it. **You** create and update it, in the AWS console. GitHub
has no right to change it, so no workflow can give itself more rights. The reasons are in
`docs/decisions/0007-aws-foundation.md` of `notes-api`.

| Role in AWS | Who can use it | What it can do |
|---|---|---|
| `notes-api-publish` | Only the workflow file `publish-job.yml` on `main` of `notes-api` | Upload images to the registry repository `notes-api` |
| `notes-api-check` | Workflows on `main` of `platform-gitops` | Read the settings that `check-foundation` checks |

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
5. Confirm that the stack creates IAM resources with custom names. Those are the two roles.
6. Wait for `CREATE_COMPLETE`.

The console keeps the uploaded file in a storage bucket named `cf-templates-...`. It is not part of
the stack. The file contains no email address and no ids.

**3. Tell GitHub the account number.** In both repositories: Settings, Secrets and variables, Actions,
Variables, New repository variable. Name: `AWS_ACCOUNT_ID`. Value: the 12 digits, without dashes.

**4. Check it.** Open Actions, `check-foundation`, Run workflow, on `main`. It is green only if every
check ran and passed.

## Change or remove it

- **Change:** merge the change first. Then open the stack, Update, replace the existing template, and
  upload the file from `main`. For another id or email address, keep the template and change the
  parameter. Then run `check-foundation`.
- **Remove:** delete the stack. That removes everything it created, **including all images**.

## When something fails

- **"Not authorized to perform sts:AssumeRoleWithWebIdentity":** AWS does not know who is asking.
  - The run is not on `main`: start it again and choose `main`.
  - An id is wrong. The stack is created anyway, because AWS cannot check it. Compare the parameters
    of the stack with step 1, and correct them with Update.
  - `AWS_ACCOUNT_ID` is the number of another account, or the stack does not exist yet.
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
- **"could not check":** AWS did not answer, or refused to. Nothing is known, so the run is red. Run it
  again. If it stays, the message shows the reason.

## What the budget does, and does not

AWS sends an email when the costs of a month go over 5 dollars, over 10 dollars, and when it expects
them to go over 10 dollars. It counts costs before free credits are deducted. Otherwise the credits
would hide a forgotten cluster until they run out.

- **It only warns.** It stops nothing.
- **It is late:** AWS updates the numbers every 8 to 12 hours, and a cost can take longer to arrive.
- **The forecast needs about 5 weeks of data** before it says anything.
