# platform-gitops

Where [notes-api](https://github.com/pavan302-git/notes-api) runs. It has two parts:

- **The permanent foundation in AWS:** sign-in from GitHub without stored keys, a registry for the image,
  a place for the state of Terraform, and an email before costs surprise us. It costs cents per month, and
  nothing in it is paid by the hour.
- **An environment that removes itself.** An EKS cluster with two nodes and a Postgres database, for 1 hour. The
  cluster is still empty. It costs about 22 cents per hour.

`aws/foundation.yaml` describes the foundation. **You** create and update it, in the AWS console. GitHub
has no right to change it, so no workflow can give itself more rights. The reasons are in
`docs/decisions/0007-aws-foundation.md`, `0009-disposable-environment.md` and `0010-cluster-and-database.md` of `notes-api`.

| Role in AWS | Who can use it | What it can do |
|---|---|---|
| `notes-api-publish` | Only the workflow file `publish-job.yml` on `main` of `notes-api` | Upload images to the registry repository `notes-api` |
| `notes-api-check` | Workflows on `main` of `platform-gitops` | Read what `check-foundation` and `verify-environment` check. It sees all networks, machines and databases in the account, because AWS cannot limit that |
| `notes-api-environment` | Only the workflow file `environment-job.yml` on `main` of `platform-gitops` | Create the network, the cluster and the database with our tags, and change or delete only what has `layer=temporary`. Hand over the two roles below to EKS. It cannot create or change a role, read the password of the database, or change the foundation |
| `notes-api-cluster` | Only the service EKS | What AWS defines for a cluster |
| `notes-api-node` | Only machines in EC2: the nodes | Join the cluster, set up its network, download images |

The stack also creates three **service roles** of AWS: for EKS, its nodes and RDS. AWS would create them at the
first use, but then GitHub would need the right to create roles. A fourth one, `AWSServiceRoleForAutoScaling`,
appears with the first nodes: EKS may create it itself. It is not in the stack, and it costs nothing.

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
5. Confirm that the stack creates IAM resources with custom names. Those are the five roles.
6. Wait for `CREATE_COMPLETE`.

The console keeps the uploaded file in a storage bucket named `cf-templates-...`. It is not part of
the stack. The file contains no email address and no ids.

**3. Tell GitHub the account number.** In both repositories: Settings, Secrets and variables, Actions,
Variables, New repository variable. Name: `AWS_ACCOUNT_ID`. Value: the 12 digits, without dashes.

**4. Check the quota.** In the AWS console, in us-east-2, open Service Quotas, Amazon EC2, "Running On-Demand
Standard (A, C, D, H, I, M, R, T, Z) instances". It must be at least 4, because the two nodes have 2 vCPUs each.

**5. Check it.** Open Actions, `check-foundation`, Run workflow, on `main`. It is green only if every
check ran and passed.

## Use the environment

**It costs money while it exists:** about 22 cents per hour, so roughly 5 dollars per day if it is forgotten.

| Part | Cents per hour |
|---|---|
| The cluster | 10 |
| Two nodes, `t3.medium` | 8 |
| The database, `db.t4g.micro` | 2 |
| Public addresses and disks | about 2, an estimate |

Each is a workflow: open Actions, choose it, Run workflow, on `main`.

| Workflow | What it does |
|---|---|
| `up` | Creates the environment for **1 hour**, checks it, waits, and removes it. The hour starts before creating, which takes about 12 minutes. If creating or checking fails, it removes what it created and stays red. It refuses if anything exists already, so running it again never extends the time |
| `verify-environment` | Checks that the cluster, both nodes and the database are ready and closed, and compares AWS with what should exist. It only reads, and cannot connect to the database |
| `down` | Removes everything, then asks AWS whether anything is left. Green means that nothing is. It takes about 12 minutes. It stops trying after 43, or earlier if trying again does not help |
| `remove-expired` | The backup, scheduled every 30 minutes. Removes the environment when its hour is over |

**`up` runs for over an hour.** Its job `wait` sleeps until 1 minute after the hour, then its job `remove` removes
the environment. The run is green only if the removal worked too. So the environment exists a little more
than 10 minutes longer than 1 hour.

**How long it takes.** Measured in the first complete run. AWS can be slower or faster. The whole run took 1 hour and 14 minutes.

- **Creating, 12 minutes:** the cluster 8, then the nodes 2 and a half. The database takes 5, at the same time as the cluster.
- **Removing, 12 minutes:** the nodes 8, then the cluster 2 and a half. The database takes 2, at the same time as the nodes.

**If creating fails or takes more than 25 minutes,** `up` removes everything at once and is red. If it cannot, it still
waits for the hour, and `remove` tries again. The run stays red then, also if `remove` is green.

- **Finished earlier?** Run `down`. It works while `up` still waits. `up` then finds nothing to remove and ends
  green. If you started a new environment in the meantime, it leaves that one alone.
- **Do not cancel `up`:** then it removes nothing, and the environment **goes on costing money**. AWS even finishes a
  cluster that was only half created. If you did, or if `wait` or `remove` is red, run `down`. It ignores the time, so
  it also removes a newer environment that was started since.
- **The schedule is only the backup.** GitHub can start `remove-expired` late, or skip it for hours. Do not rely on it.
- **Was it really removed?** Open the job `remove` in the run of `up`. Its part `run` was executed, and the log says
  "Nothing of ours is left in AWS." If `run` is skipped and the log of `look` says "Decision: nothing", something
  else removed it first: your `down`, or `remove-expired`. That run has the line above in its log.

If two runs wait for the same queue, GitHub cancels the older one. So if your `down` shows "cancelled",
start it again.

## Change or remove it

- **Change:** merge the change first. Then open the stack, Update, replace the existing template, and
  upload the file from `main`. For another id or email address, keep the template and change the
  parameter. Then run `check-foundation`.
- **To the template with the cluster (ticket 017):** first open IAM, Roles, and search for `AWSServiceRoleForAmazonEKS`,
  `AWSServiceRoleForAmazonEKSNodegroup` and `AWSServiceRoleForRDS`. If one exists, the stack cannot create it: see
  "has been taken" below. During the update, confirm that the stack creates IAM resources with custom names.
- **Remove:** run `down` first, because AWS keeps the service roles while a cluster or a database exists. Then empty the bucket `notes-api-terraform-state-...` in the S3 console, with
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
- **"Service role name ... has been taken in this account":** the role exists already, so the stack cannot create it. If no
  EKS cluster and no RDS database exists in any region, delete that role in IAM, and update the stack again. AWS
  refuses to delete it while something uses it. Then stop: the template has to change first.
- **`up` is red with "AWS says about the nodes: ... vCPU":** the quota is too small, see step 4 of the setup. If the
  message says "what it created is removed", nothing is left. Otherwise see "AWS still has" below. Ask for a higher quota in Service Quotas, and wait for the answer.
- **"AccessDenied" or "is not authorized to perform":** the message names the missing right. First check that the stack
  has the template from `main`: merging does not update it. If it has, `aws/foundation.yaml` needs a change.
- **"terraform apply took too long":** AWS needed more than 25 minutes. `up` stopped to have time for the removal. Try again.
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
- **"AWS still has: ... Terraform reported success":** Terraform does not know them. The state is lost, or a machine died before
  Terraform saved it. The message lists the type and the id of each resource. Run `down` once more first: some things
  disappear by themselves after some minutes. If it is still red, remove them by hand, in this order, because the first
  ones cost the most and block the others:
  1. In the AWS console, choose the region us-east-2.
  2. `nodegroup` and `cluster`: open EKS, the cluster `notes-api`. Check its tags: `project=notes-api` and
     `layer=temporary`. If they differ, stop. In Compute, delete the node group and wait until it is gone. Then delete the cluster.
  3. `db-instance`: open RDS, Databases, `notes-api`. Check the same tags. Delete it, **without** a final snapshot and without
     keeping backups. Then delete `db-subnet-group`, `db-snapshot` and `db-backup` in Subnet groups, Snapshots and Automated backups.
  4. `instance`, `volume` and `network-interface`: open EC2, search for the id. Nodes and disks have the tag `eks:cluster-name` with
     the value `notes-api`, or the instance is in our VPC. Terminate the instance, then delete the disk and the interface.
  5. `secret`: it disappears with the database. If it does not, delete it in Secrets Manager.
  6. `vpc`: open VPC, Your VPCs, and the VPC with that id. Check the same tags. Actions, Delete VPC. That also deletes its
     subnets, route tables, firewall groups and internet gateway. A gateway that was never attached is in Internet gateways:
     delete it there.
  7. Run `down`. It must be green.
- **"AWS still has: network-interface ..., security-group ...":** EKS can leave these behind. They do not have our tags, so
  GitHub may not delete them, and they block the network. They cost nothing. Do steps 4, 6 and 7 above.
- **"could not check":** AWS did not answer, or refused to. So something is not known, and the run is red. `down` removes
  anyway, and also lists what it found: other things can be left too. Run it again. If it stays, the message shows the reason.
- **"could not decide whether to remove something":** `remove-expired`, or the job `remove` of `up`, asked for up to 5 minutes, and
  still does not know everything. It found no time that is over, so it removed nothing. If the hour is over, run `down`.

## What the budget does, and does not

AWS sends an email when the costs of a month go over 5 dollars, over 10 dollars, and when it expects
them to go over 10 dollars. It counts costs before free credits are deducted. Otherwise the credits
would hide a forgotten cluster until they run out.

- **It only warns.** It stops nothing.
- **It is late:** AWS updates the numbers every 8 to 12 hours, and a cost can take longer to arrive.
- **The forecast needs about 5 weeks of data** before it says anything.
