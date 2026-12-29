# platform-gitops

Where [notes-api](https://github.com/pavan302-git/notes-api) runs. It has two parts:

- **The permanent foundation in AWS:** sign-in from GitHub without stored keys, two registries for the images,
  a place for the state of Terraform, and an email before costs surprise us. It costs cents per month, and
  nothing in it is paid by the hour.
- **An environment that removes itself.** An EKS cluster with three nodes and a Postgres database, for 1 hour. In the
  cluster, Argo CD installs notes-api, incident-ai and a gateway from this repository. The gateway passes on only `/incidents`,
  `/summaries` and `/investigations`. Then two releases of notes-api show that a bad version is taken back, and in between a test records an incident. After that,
  incident-ai asks an AI for one real summary, and two releases show that all requests switch at once, or not at all. If you want, `drills` then
  breaks three things on purpose, measures what a client notices, and compares the cause that incident-ai suggests with the real one. It costs about 27 cents per hour.

`aws/foundation.yaml` describes the foundation. **You** create and update it, in the AWS console. GitHub
has no right to change it, so no workflow can give itself more rights. The reasons are in
`docs/decisions/0007-aws-foundation.md`, `0009-disposable-environment.md`, `0010-cluster-and-database.md`,
`0011-app-on-the-cluster.md`, `0012-canary-releases.md` and `0016-aws-package-for-bedrock.md` of `notes-api`.

| Role in AWS | Who can use it | What it can do |
|---|---|---|
| `notes-api-publish` | Only the workflow file `publish-job.yml` on `main` of `notes-api` | Upload images to the registry repositories `notes-api` and `incident-ai` |
| `notes-api-check` | Workflows on `main` of `platform-gitops` | Read what `check-foundation` and `verify-environment` check, and in the cluster the same as you: no secrets. It sees all networks, machines and databases in the account, because AWS cannot limit that |
| `notes-api-environment` | Only the workflow file `environment-job.yml` on `main` of `platform-gitops` | Create the network, the cluster and the database with our tags, and change or delete only what has `layer=temporary`. For `drills`: restart that database, and end a node of our cluster. Hand over the four roles below to EKS. It is administrator of the cluster. It cannot create or change a role, or change the foundation. AWS does not let it read the password of the database, but an administrator of the cluster can find it there |
| `notes-api-cluster` | Only the service EKS | What AWS defines for a cluster |
| `notes-api-node` | Only machines in EC2: the nodes | Join the cluster, set up its network, download images |
| `notes-api-secrets` | Only the program External Secrets in our cluster | Read the passwords that RDS makes, nothing else |
| `notes-api-incident-ai` | Only the pods of the service `incident-ai` in our cluster | Ask one AI model, Amazon Nova Lite, in us-east-2. Nothing else |

**In the cluster, incident-ai has one right of its own:** it may list the pods and events in `notes-api`, `envoy-gateway-system` and `kube-system`, and the
nodes. Those are its facts for the cause of an incident, together with the numbers of Prometheus. No logs, no secrets, no settings, and it cannot change anything.
Only its own pods get a token for that. The right is in `cluster/base/templates/incident-ai.yaml`, and `deploy` installs it, not Argo CD: so Argo CD still may
not touch `kube-system`, and a change of this right on `main` only arrives with the next `up`.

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
5. Confirm that the stack creates IAM resources with custom names. Those are the seven roles.
6. Wait for `CREATE_COMPLETE`.

The console keeps the uploaded file in a storage bucket named `cf-templates-...`. It is not part of
the stack. The file contains no email address and no ids.

**3. Tell GitHub the account number.** In both repositories: Settings, Secrets and variables, Actions,
Variables, New repository variable. Name: `AWS_ACCOUNT_ID`. Value: the 12 digits, without dashes.

**4. Check the quota.** In the AWS console, in us-east-2, open Service Quotas, Amazon EC2, "Running On-Demand
Standard (A, C, D, H, I, M, R, T, Z) instances". It must be at least 6, because the three nodes have 2 vCPUs each.

**5. Check it.** Open Actions, `check-foundation`, Run workflow, on `main`. It is green only if every
check ran and passed.

**6. Your access.** With this you can see in the AWS console what runs in the cluster. You may read pods, events, nodes, and the state of
Argo CD and the gateway, but no secrets, and you cannot change anything. Without it, everything else works.

1. Find the address of your user or role in AWS. It must be the one that you use in the console. In the console, open IAM,
   your user or role, and copy the ARN. Or in a terminal, for a role:

       aws iam get-role --role-name <name> --query Role.Arn --output text

   It looks like `arn:aws:iam::<account number>:role/<path>/<name>`, or `:user/<name>`. Do **not** use what
   `aws sts get-caller-identity` prints for a role: that is the address of one session, without the path. The
   root user gets no access to a cluster.
2. In this repository: Settings, Secrets and variables, Actions, **Secrets**, New repository secret. Name: `AWS_READER_ARN`.
   It is a secret and not a variable, because it contains your account number, and the logs are public.
3. Change or delete it only when no environment exists. Otherwise `verify-environment` is red.

## Choose the version

`cluster/notes-api/version.yaml` names two versions of notes-api. Each is the full commit id, 40 characters, of a commit on `main` of
`notes-api`. As long as one has only zeros, `up` refuses, before it creates anything. It also refuses if the registry does not have both images.

- **`version`:** the one that you want. `up` releases it in steps.
- **`before`:** the one that `up` installs first. Normally the value that `version` had until now.
- **Both can be the same.** The releases still happen, and the report says so.
- **Neither can be older than `52bdaf4`.** `0324590` and every later version delete the table of the notes for good, while `before` still
  runs. A version older than `52bdaf4` still uses that table: its requests about notes would get a 503, also after a release that was stopped.
  **Nothing checks this, and `up` could even be green,** because the gateway passes on only `/incidents`. Versions older than `cc75250` do not even
  know incidents: with them, `deploy` or `releases` is red.
- **Now:** `before` is `560665f` and `version` is `97d86b7`. **Both contain the same app as `0324590`,** also the migration that deletes the table: `src/` and
  `migrations/` have not changed since. Between the two, the packages and the `Dockerfile` have not changed either, so only what comes with a new build can be new.
  The good release shows a new image, not a change of the app, and `before` already deletes the table when it is installed. The report does not say this, because it
  compares only the ids. `560665f` ran on AWS on 2026-12-29. **This pair has not run there yet.**

1. In `notes-api`, open Actions, the newest green run of `verify` on `main`, and its job `publish`: it uploaded the image. Or open ECR
   in the AWS console, in us-east-2, the repository `notes-api`: the tag of the image is the commit id. It must be
   `52bdaf4` or later, and so must the `before` of step 2: see the rules above.
2. In `cluster/notes-api/version.yaml`, copy the old `version` to `before`, and write the new id into `version`. Do it in a pull request, and merge it. Then start `up`.

The registry keeps only the 10 newest images, so an old `before` can be gone.

**incident-ai has a file of its own,** `cluster/incident-ai/version.yaml`, with the same two names. Its images are in the registry `incident-ai`, and
their tags are commit ids of `notes-api` too. `deploy` installs `before`, and the job `blue-green` releases `version`. **Now `before` is `560665f` and
`version` is `97d86b7`,** which has other code: its facts say in words how a container ended. Both can answer `/investigations`. **As long as `560665f` serves,** for
example after a red `blue-green`, **the cause of the killed copy is probably wrong,** and `drills` is then red: in a test with made-up incidents, only 1 of 20 was right with
its facts and instructions, and 18 of 20 with the new ones. This pair has not run on AWS yet. With the next change, copy the old `version` to `before` as above. Do not change it while `blue-green` runs.

**A change while an environment exists** is also a release in steps, but only once the job `releases` has started its good release. Until then, Argo CD
keeps the version `before`, whatever `main` says. If `deploy` is red, or `releases` ends before its good release, it stays like that until the
hour is over. Do not change it while `releases` runs: the job then sees another version and is red.
Afterwards, Argo CD notices a change on `main` by itself after some minutes: first the migrations run, then the new version gets 10 percent of
the requests, 50, and all. If the migrations fail or the numbers are bad, the old version goes on running. **Going back does not undo the migrations,** so they must work with both versions.

## Use the environment

**It costs money while it exists:** about 27 cents per hour, so roughly 6 and a half dollars per day if it is forgotten.

| Part | Cents per hour |
|---|---|
| The cluster | 10 |
| Three nodes, `t3.medium` | 12 |
| The database, `db.t4g.micro` | 2 |
| Public addresses and disks | about 3, an estimate |

Each is a workflow: open Actions, choose it, Run workflow, on `main`.

| Workflow | What it does |
|---|---|
| `up` | Creates the environment for **1 hour**, checks it, installs notes-api and incident-ai, releases each of them twice, waits, and removes it. The hour starts before creating, which takes about 12 minutes. If creating or checking fails, it removes what it created and stays red. If only installing or a release fails, the environment stays, so that you can look at it. It refuses if anything exists already, or if one of the chosen versions has no image, so running it again never extends the time |
| `verify-environment` | Checks that the cluster, all three nodes and the database are ready and closed, compares AWS with what should exist, and checks that notes-api, incident-ai, the gateway, Prometheus and Argo Rollouts are ready. It never asks the AI. During a release it is red, and says so. It only reads, and cannot connect to the database |
| `drills` | Only if you want it: breaks three things in a running environment, one after the other, lets incident-ai suggest the cause of each, and writes a report. See "Break it on purpose". It never creates or removes the environment, and never makes the hour longer |
| `down` | Removes everything, then asks AWS whether anything is left. Green means that nothing is. It takes about 12 minutes. It stops trying after 43, or earlier if trying again does not help |
| `remove-expired` | The backup, scheduled every 30 minutes. Removes the environment when its hour is over |

**`up` runs for over an hour.** Its job `wait` sleeps until 1 minute after the hour, then its job `remove` removes
the environment. The run is green only if the removal worked too. So the environment exists a little more
than 10 minutes longer than 1 hour.

**How long it takes.** Measured in the second run of 2026-12-29, if nothing else is said. The first complete run took 1 hour and 14 minutes. AWS can be
slower or faster.

- **Installing, 4 minutes and 12 seconds:** the whole job `deploy`, with incident-ai. The script stops after 18, and GitHub after 20.
- **The two releases, 8 minutes and 35 seconds:** the whole job. The good one takes 5, the bad one 3, and taking the wrong setting back less than 1. The script
  stops after 17, and GitHub after 21. They also never run into the last 5 minutes of the hour.
- **The incident between them, about 2 seconds with the tunnel:** measured on 2026-12-28. The check gives up after 2 minutes, and closing its
  tunnel can take half a minute more. It ends so early that the bad release keeps its time, and the 17 minutes stay the same.
- **incident-ai, blue/green, 3 minutes and 15 seconds:** the whole job. The first summary takes a quarter of a minute, the good release 2 minutes, the bad one
  three quarters of a minute, and taking the wrong model back a quarter. The script stops after 12, and GitHub after 17. It does not start if less than
  8 and a half minutes are left before the last 5 of the hour. After it, about 30 minutes are left for you.
- **Creating, 11 minutes and 38 seconds:** the whole job. The cluster takes 8, then the nodes about 2. The database takes 5, at the same time as the cluster. At
  the end, AWS takes over the DNS server: 14 seconds, at the same time as the other add-on, which takes longer.
- **Removing, 12 minutes and 10 seconds:** the whole job. In the first complete run, the nodes took 8, then the cluster 2 and a half, and the database 2, at the
  same time as the nodes.

**If only the job `deploy`, `releases` or `blue-green` is red,** the environment stays until its hour is over. Then `wait` and `remove` do the same as always, and the run
stays red. `down` ends it sooner, also while one of them still runs.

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

### Download the reports

The jobs `releases`, `blue-green` and `drills` each write a report. It is on the page Summary of the run, and also a file with the same text, in Markdown. The
file is there after a red job too, but not if the job was cancelled, reached its time limit, or was red before its script started.

- **In the browser:** open the run. At the bottom of the page Summary, under Artifacts, are `report-releases` and `report-blue-green`, or in a run of
  `drills` `report-drills`. Each is a zip with one file.
- **In a terminal,** with the tool `gh`: `gh run download <number of the run>`. The number is at the end of the address of the run. For only one of them, add
  `--name report-drills`.
- **GitHub deletes them after 30 days.** If a job runs again in the same run, the new file replaces the old one.
- **A file is missing:** the page Summary still has the report, if there was one. The job does not get red because of it. The step `upload-artifact`,
  or the line "The report is not saved as a file" in the log, says why.

### Read the report of the releases

Open the run of `up` and its page Summary. The report is below the jobs. It also appears if `releases` is red, with what is known until then.

- **The first line** is green only if both releases ended as they should and the incident worked. Otherwise the reasons follow.
- **1. Good release:** your version. It should go through 10 and 50 percent to 100.
- **Incident:** after the good release, `releases` creates an incident through the gateway, adds an entry, resolves it and reads it back. Each
  answer must be what was sent. The table shows each step, or which one failed. "not tried" means that an earlier one failed, and "not checked"
  that the good release failed or that there was no time. A failed step makes `releases` red, but the bad release still runs, because it tests something else.
- **2. Bad release:** the same version with a wrong setting for the database. It starts and says that it is ready, but every request
  fails with 503. It should be stopped after 10 percent, because of its share of errors. That setting is never in git.
- **"Requests that failed":** what the program in the cluster saw that sends steady requests, 4 to 5 in a second. In the bad release,
  errors of the bad version do not count, so this shows whether the old version went on answering. More than 1 percent is red.
  A request failed if it got a 5xx, no answer, or was lost.
- **"lost":** that program reads incident 1 again and again. After the first time that worked, a 404 for it is no normal answer any more: the
  stored incident has disappeared, or the gateway itself answered 404. The report says how many were lost, if there were any. Before that first
  time, a 404 is harmless, because the incident may not exist yet. The program notices nothing, or almost nothing, in three cases:
  - **It started again,** for example because its node was ended, and the incident was already gone. It forgets what it has read.
  - **Incident 1 never existed,** because the very first write failed.
  - **The table of the incidents was emptied and its numbering started again,** for example because a migration dropped and created it. The program
    itself soon creates a new incident 1, so at most a few requests are lost: about 0.5 percent of a good release, by calculation. The report can
    stay green although all incidents are gone. So look for the reason of even a few lost requests in a green report.
- **The table of the steps:** for each share, when it began, how long it lasted, and the numbers of the new and the old version.
- **The table of the questions:** what Prometheus answered about the new version, and the limit. The new version needs at least 20 requests
  after 10 percent, and 100 after 50. At most 5 percent of its answers may be 5xx, and 95 percent must come within half a second.
- **The charts:** bars are the new version. The line is what the gateway was told, or the old version.
- **"missing"** means that nobody could measure it. It never means 0.

### Read the report of blue/green

It is on the same page, below the one of the releases, and comes from the job `blue-green`. That job only runs after green releases.

- **A real summary:** the job records a made-up incident, resolves it, and asks for its summary through the gateway, like a client. This also proves the
  version that was installed first, because Argo Rollouts never checks a first installation. The text comes from the AI, so nothing in it can become
  a link or a picture. It is only here, never in a log.
- **1. Good release:** the new version starts beside the old one, and a small job in the cluster asks it for one real summary. Only then all requests
  switch at once. The old version stays for 60 more seconds, and the measurement goes on until it is gone.
- **2. Bad release:** the same with a wrong name for the model. It starts and says that it is ready, but the check gets a 503. So it must never get a
  request of a client. That model name is never in git.
- **"Requests that were lost":** a program in the cluster asks once per second for the summary of an incident that does not exist. The right answer is
  the 404 of incident-ai. Anything else counts as lost, and a single one is red. The report says what came instead, and whether incident-ai or the
  gateway wrote it. This costs no AI call. The program exists only during this job.
- **"Requests that the bad version got":** what Prometheus counted there. It must be exactly the one of the check: more means that others arrived, and
  none that nobody measured. In rare cases, Argo Rollouts asks a second time because it could not find its own job.
- **"The log of incident-ai says":** why a summary failed, in one word of AWS. In the bad release it is only shown, and decides nothing. On
  2026-12-29 it was "ValidationException".
- **The AI in this environment:** normally 3 calls, 2 with a summary and 1 that failed. The cost is worked out from the tokens and the public price, not
  taken from a bill. On 2026-12-29, all of it cost 0.0057 cents. A copy makes at most 50 calls.
- **"missing"** means that nobody could measure it. It never means 0.

### Break it on purpose

The workflow `drills` causes three real failures. The program `load` in the cluster sends 4 to 5 requests in a second meanwhile.

| Drill | What happens | Requests may fail for | Everything healthy within |
|---|---|---|---|
| A copy of the app is killed | It gets no time to finish anything | 10 seconds | 2 minutes |
| The database restarts | Through AWS. No copy of the app may restart, and an incident from before must still be there, unchanged | 2 minutes | no goal, it waits up to 4 minutes |
| A node is ended | AWS ends the machine, without an orderly shutdown. It holds one of the two copies of the gateway and of the app | 1 minute | 8 minutes |

The limits are goals. **Measured in five runs:** A and B on 2026-12-28, C (run 52543070687), D (run 52559051155) and E (run 52615209056) on 2026-12-29. Only
C, D and E had incident-ai, which must be healthy again too. AWS can be slower. There was one more run between A and B, 52407137414: it was green, but its numbers are
missing here.

| Drill | Requests failed for, A / B / C / D / E | Everything healthy after, A / B / C / D / E |
|---|---|---|
| A copy of the app is killed | 0 / 0 / 0 / 0 / 0 seconds | 7 / 9 / 7 / 8 / 7 seconds |
| The database restarts | 20 / 15 / 15 / 15 / 15 seconds | 47 / 51 / 52 / 49 / 48 seconds |
| A node is ended | 30 / 5 / **100** / 10 / 5 seconds | 138 / 139 / 123 / 148 / 138 seconds |

**Run C was red:** after the loss of the node, 446 of 650 requests failed, for 100 seconds instead of at most 60. Both copies of the DNS server
`coredns` were on that node. That is the likely cause: without them, no program in the cluster can look up a name until Kubernetes has replaced them. But no log
shows a failed lookup, so it is not proven. Probably both had started on the first node that was ready, but that is not proven either. Since then,
`environment/main.tf` says that they never share a node, and `drills` refuses if they do.

**Runs D and E stayed within the limits, but do not prove that this is enough:** after the loss of the node, 2 of 767 requests failed in D and 5 of 720 in E, but in
both that node held no copy of `coredns`. What a client notices when one of the two is lost, nobody has measured yet.

**After each drill comes an incident.** All of this goes through the gateway, like from a client. Only run E had it.

**Run E was red, although the app survived:** all three failures stayed within their limits, but one of the three causes was wrong. For the killed copy, the AI said
`app_out_of_memory` instead of `app_crashed`. `database_down` and `node_lost` were right. That was version `560665f`. Since then, `97d86b7` describes in other words how a
container ended. That was only tested with made-up incidents, not on AWS.

What happens after each drill:

1. As soon as everything is healthy and the last requests are counted, `drills` records an incident and resolves it. Title and timeline say only what clients
   noticed: how many requests failed, for how long, and when everything was healthy again. Not what was broken, and not that it was on purpose.
2. It asks incident-ai for the cause: `/investigations`. The service looks up the facts itself, in Prometheus and in Kubernetes.
3. Only after the answer, it adds the real cause to the timeline: `app_crashed`, `database_down` or `node_lost`. Then it asks for a summary.
4. At least 30 seconds pass between "everything is healthy" and the next failure, so that one incident does not see the end of the one before.

These are 2 AI calls for each drill, 6 in all. A copy of incident-ai makes at most 50. In run E, all together cost about 0.1 cents, calculated. No request is ever sent
twice. **If the time gets short, the drills come first:** then the AI part is left out, and the job is red.

If a run misses a limit, that is a result: decide whether the app gets better or the goal changes.

1. **Once, before the first time:** update the stack, see "To the template with the drills" below.
2. Start `up`, and wait until its jobs `releases` and `blue-green` are over. `releases` should be **green**. A red `blue-green` does not stop the drills, unless
   incident-ai itself is not healthy. But if its good release was stopped, the old version of incident-ai answers. With `560665f`, `drills` is then probably red.
3. Within about 5 minutes, an estimate, open Actions, `drills`, Run workflow, on `main`. The whole job took between 4 and a half and about 5 minutes without the
   incidents, and about 5 and a half with them, in run E. The script stops after 20 at most. If less than about 24 minutes of the hour are left, also an estimate,
   there is no time for the AI after the first drill, because the other two could need all of it. Then the job is red.
   It ends at least 5 minutes before the hour is over. If the time is too short for all three, the log says so before the first one.
4. Read the report on the page Summary of that run. It also appears if the job is red. To save it, see "Download the reports".
5. Run `verify-environment` afterwards, if you want. **While `drills` runs it can be red**, and says what is not ready.

`down` works while `drills` runs: the removal wins, and `drills` ends red. Do not change `version.yaml` on `main` during the drills.

**The report.** The first line is green only if all three failures really happened and stayed within their limits, and all three causes were right. Below it are two
answers, because these are two questions:

- **"Did the app survive?"** The limits of the table above. The AI has nothing to do with it.
- **"Was the cause right?"** Only the word is compared, never the text. "wrong" means that incident-ai suggested another one, also "unknown". "without an answer" means
  that it was asked and gave none, and "not asked" that there was no incident, no time, or no repair.

**Red only because of a wrong cause?** Then the app survived, and the AI was wrong. Expect that often: only about half of all runs would have all three causes right, calculated
from a test with made-up incidents. The cause is a suggestion, and nothing acts on it. So there is nothing to repair, and no reason to run `drills` again.
The exception: `kubernetes` or `prometheus` under "What it could not see" in every drill. What was
measured, and why it stays like this, is in `docs/decisions/0018-investigator.md` of `notes-api`.

Then, for all drills and for each one:

- **"Requests failed for":** the sum of all steps of 5 seconds in which at least one request failed, from the failure until everything was healthy
  again, and 10 seconds more, because the gateway needs a moment. One failed request counts as 5 seconds. A failed request got a 5xx, no answer,
  or was lost: see "lost" in "Read the report of the releases".
- **"Everything was healthy again after":** exact to about 10 seconds. It means what `verify-environment` checks, and also three ready nodes, and two copies
  of the gateway and of the DNS server on different nodes.
- **"How we know that it happened":** code 137 of the killed container, the time at which Postgres started, or the state of the machine in AWS.
- **The chart:** the share of failed requests, only during the drills.
- **"Its reason" and "Its summary by the AI":** written by the AI, so nothing in them can become a link or a picture. They can be wrong. They are only here, never in a log.
- **"What it could not see":** what the service says was missing among its facts, such as `prometheus: from ... until ...`. That is no failure of the drill. After
  the loss of a node it is normal if Prometheus was on it. But if it says `kubernetes` in every drill, something is wrong: see "What it could not see: kubernetes" below.
  "Why, from the log of incident-ai" gives a short word for each, if something of Kubernetes or all of Prometheus was missing.
- **"The incident":** its timeline, by the clock of the cluster. The start is a few seconds before the failure, never after it.
- **"The AI in these drills":** normally 6 calls with an answer. The numbers come from Prometheus, so they are missing if it was on the machine that was ended. The cost
  is worked out from the tokens and the public price, not taken from a bill.
- **"missing"** means that nobody could measure it. It never means 0.
- **What it cannot see:** `load` is one client that keeps its connections open. After the loss of a node, a new client can still reach the lost copy of the
  gateway until Kubernetes notices it, for almost a minute.

### Look into the cluster

Nothing in it can be reached from the internet, and it has no page of its own. In the AWS console, in us-east-2, after step 6 of the setup:

- Open EKS, the cluster `notes-api`, tab Resources. **Pods:** choose all namespaces. notes-api runs in `notes-api`, incident-ai in `incident-ai`, Envoy in
  `envoy-gateway-system`, Prometheus in `prometheus`, and Argo Rollouts in `argo-rollouts`. A pod shows its state and its events.
- **Argo CD and the gateway:** `verify-environment` is green only if all six applications are Synced and Healthy and the gateway is
  ready. Otherwise it says which one is not. You have the right to read them yourself, but AWS does not document whether the console
  shows them. If it does, they are in the same tab under Extensions.
- **A message that you have no access** to secrets, settings and other kinds is right. If it appears for pods too, compare `AWS_READER_ARN` with the
  role or user at the top right of the console. A correction works with the next `up`.

If two runs wait for the same queue, GitHub cancels the older one. So if your `down` shows "cancelled",
start it again.

## Change or remove it

- **Change:** merge the change first. Then open the stack, Update, replace the existing template, and
  upload the file from `main`. For another id or email address, keep the template and change the
  parameter. Then run `check-foundation`. If only comments in the file have changed, the stack needs no update.
- **To the template with the cluster (ticket 017):** first open IAM, Roles, and search for `AWSServiceRoleForAmazonEKS`,
  `AWSServiceRoleForAmazonEKSNodegroup` and `AWSServiceRoleForRDS`. If one exists, the stack cannot create it: see
  "has been taken" below. During the update, confirm that the stack creates IAM resources with custom names.
- **To the template with the app (ticket 008):** merge it, update the stack, run `check-foundation`, and only then `up`. It adds one role
  and one policy. During the update, confirm that the stack creates IAM resources with custom names. No environment may exist meanwhile.
- **To the template with the drills (ticket 009):** merge it, update the stack, run `check-foundation`, and only then `up` and `drills`. It adds two
  rights to the role `notes-api-environment`: end a node of our cluster, and restart our database. It adds no role. The console still asks you to
  confirm IAM resources with custom names. Without the update, `up` works, but `drills` is red at the database, with "AccessDenied".
- **To the template with `incident-ai` (ticket 019):** merge it, update the stack, and run `check-foundation`.
  - **What it adds:** a second registry, `incident-ai`, and the role `notes-api-incident-ai`. The roles for GitHub get rights for the new registry, and
    `notes-api-environment` may hand over the new role, only to pods of EKS.
  - **Leave all parameters as they are.** The console does not fill in the email address, because it is hidden: choose "Use existing value" for
    `AlertEmail`. If you type it instead, `Budget` can appear in the change set too: with another address, AWS replaces the budget.
  - **Before you confirm the update,** look at the change set. It should show `Add` for `IncidentAiRegistry` and `IncidentAiRole`, and `Modify` for
    `PublishRole`, `CheckRole` and `EnvironmentAccessPolicy`. `EnvironmentRole` may also be there, because it uses that policy. If it shows `Remove`, or
    `True` under Replacement, stop. Confirm that the stack creates IAM resources with custom names.
  - **Without the update,** `check-foundation` is red and names the registry `incident-ai`, and `notes-api` cannot upload the image of `incident-ai`. So
    update before the service is merged there.
  - **`up` needs this template,** because it installs incident-ai and gives its pods that role.
- **A new version of Argo CD, External Secrets, Envoy Gateway or Argo Rollouts:** Dependabot does not see them. Replace the file in `cluster/<name>/charts/`, and
  in `Chart.yaml` its version, source and sha256. The images are in `values.yaml`, with their digests. The plugin of Argo Rollouts is
  in its `values.yaml`, with its sha256: check that it was made for that version. The image of Prometheus is in `cluster/prometheus/values.yaml` and in
  `.github/tools/Dockerfile`, and must be the same. For a new version of
  Kubernetes also replace `cluster/schemas/`. `verify.sh` says what does not fit together.
- **Remove:** run `down` first, because AWS keeps the service roles while a cluster or a database exists. Then empty the bucket `notes-api-terraform-state-...` in the S3 console, with
  "Empty": that also deletes the old versions. Then delete the stack. A bucket that is not empty blocks this.
  It removes everything the stack created, **including all images**.

## When something fails

- **"Not authorized to perform sts:AssumeRoleWithWebIdentity":** AWS does not know who is asking.
  - The run is not on `main`: start it again and choose `main`.
  - An id is wrong. The stack is created anyway, because AWS cannot check it. Compare the parameters
    of the stack with step 1, and correct them with Update.
  - `AWS_ACCOUNT_ID` is the number of another account, or the stack does not exist yet.
  - **Only `up`, `down`, `remove-expired` and `drills` are refused:** the stack still has the old template. Update it.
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
- **"up refuses: nobody has chosen a version" or "... the registry has no image with the tag":** nothing was created. See "Choose the version".
- **`up` is red with an error about `aws_eks_access_entry.human`:** only your own access failed, but `up` then removes everything. AWS does not
  document whether it looks at your user or role with GitHub's rights, and GitHub has no right to read it. Delete the secret `AWS_READER_ARN`
  and run `up` once without it. If that works, this was the reason: `aws/foundation.yaml` then needs the right that the message names.
- **"up refuses: the GitHub secret AWS_READER_ARN ...":** nothing was created. The message says what is wrong with it. See step 6 of the setup.
- **`deploy` is red:** the last line says what failed. Above it are the state in Argo CD, the pods that are not ready, the last warnings, and the
  log of the migrations. The environment stays, so look at it. To try again, run `down`, wait until it is green, correct the reason, and start
  `up`. "Re-run failed jobs" does **not** help: GitHub offers it only when the whole run is over, and then `remove` has removed the cluster.
  - **The migrations failed:** no new version of notes-api was started. The log says why. Correct it in `notes-api`, and choose the new version.
  - **`ExternalSecret database` or `SecretStore aws` is not healthy:** the password did not arrive. "AccessDenied" means that the role
    `notes-api-secrets` is missing or different: update the stack.
  - **"the summary of an incident that does not exist gives ...":** incident-ai runs, but this simple question got the wrong answer. An empty 404 comes from
    the gateway: look at `cluster/incident-ai/templates/route.yaml`. "incidents_unavailable" means that incident-ai does not reach notes-api.
  - **"the investigation of an incident that does not exist gives ...":** the same for `/investigations`. An empty 404 means that the route does not have this path.
  - **A pod of incident-ai ends at once, again and again:** it does not start without its token for Kubernetes. Look at `automountServiceAccountToken` in
    `cluster/incident-ai/templates/app.yaml`.
  - **A pod does not start:** "ImagePullBackOff" is a wrong version or a registry that does not answer, "OOMKilled" too small a limit in
    `cluster/`, "Insufficient memory" too little room on the three nodes.
  - **"exceeded quota":** something in a chart asked for a load balancer or a disk. The cluster refused, as it should. Switch it off in `values.yaml`.
  - **"the test through the gateway failed" or "no tunnel to the gateway":** everything runs, but a request got the wrong answer. The message says which.
    "creating an incident gives 404" with `not_found` means that `before` is too old, see "Choose the version".
  - **"another version runs":** something else changed the application while `up` was running. Run `down`, and then `up`.
  - **`argo-rollouts` does not get ready:** at its start it downloads the plugin, 78 MB, from GitHub, and compares it. Its log says whether the
    download or the sha256 is the problem. It tries again by itself.
  - **"took too long":** the message names what was still missing. If nothing explains it, run `down` and `up` once more.
- **`releases` is red:** the report on the page of the run says why. The environment stays until its hour is over. To try again, run `down`, and
  then `up`.
  - **"Good release: stopped ...":** your version had too many errors or was too slow. The old one goes on running.
    Correct it in `notes-api`, and choose the new version. If the numbers are only just over a limit, it can be chance: try once more.
  - **"The incident: ... failed":** the version went through, but one step of the check failed. The name of the step and the reason follow. No request is
    sent twice, so one missing answer is enough, and the incident may be stored all the same. It disappears with the environment.
    - **"the answer was 404":** with `not_found` at "creating it", `version` is too old and knows no incidents. With `not_found` at a later step, the app does
      not find the incident that it has just created: correct that in `notes-api`. Without any text, the gateway does not pass them on:
      look at `cluster/notes-api/templates/gateway.yaml`.
    - **"the answer was 503":** the database did not answer, or the two tables are missing. Look at the pods in `notes-api`.
    - **"... is ..., not ...":** the app answered something else than what was sent. Correct it in `notes-api`.
    - **"no answer", "no tunnel to the gateway" or "the check took too long":** probably the connection from GitHub to the cluster. Try once more.
  - **"it was not stopped by a question to Prometheus. Argo Rollouts says: ...":** the new version did not get ready within 3 minutes, so nothing
    was measured. Look at its pods in `notes-api`, or run `up` again and look at once. The old version goes on running.
  - **"it went through with ... good analyses, not 2":** the version runs, but Prometheus was not asked twice. The steps in
    `cluster/notes-api/templates/app.yaml` are not what they should be, or Argo Rollouts saw nothing new.
  - **"the bad version went through":** the most important alarm. Nothing would stop a bad version of yours either. From then on, **every request
    gets a 503**, until the job brings the good version back. That should take about 2 minutes, an estimate. Compare the answers of
    Prometheus in the report with the limits, and correct `cluster/notes-api/templates/analysis.yaml` before you release anything.
  - **"stopped, but not because of its numbers":** it was stopped, but the test proves nothing. The text after it says why.
  - **"too few requests":** the program `load` sends too little, or most of its requests get a 429. Look at its pod in the namespace `notes-api`.
  - **"Prometheus gave no usable answer" or "the answers of Prometheus took too long":** look at the pod in the namespace `prometheus`.
  - **"the first measurement took too long" or "the last measurement took too long":** the reason follows. Prometheus, the pod `load` in `notes-api`,
    or the cluster itself did not answer. Without both measurements, nobody could say what the release has changed.
  - **"nobody knows how many requests failed":** the same reasons. The release may have been fine, but that is not proven.
  - **"the app before the release took too long":** the version that already ran was not healthy, so no release started. Look at the pods in `notes-api`.
  - **"too many requests failed":** requests failed although the version was fine or was already stopped. Look at the warnings of the
    pods in `notes-api` and `envoy-gateway-system`. If the report says that some were lost, see "lost" in "Read the report of the releases", and
    look first at what the new version and its migrations do with the table of the incidents.
  - **"it took too long":** the last state is in the message. "waiting" means that Argo CD has not installed the version, "running" that Argo Rollouts
    did not go on.
  - **"Argo CD could not install it":** often the migrations failed. The old version goes on running.
  - **"nearly over":** creating and installing took so long that there was no time for a release or for the incident. Nothing is wrong with the version.
  - **"another version was released":** `main` changed while `up` was running.
  - **"The wrong setting: ..." is not "taken back":** the report says what the script saw last. The workflow `down` ends each of these. The setting
    is not in git, so the next `up` starts without it.
    - **"perhaps still in the application in Argo CD":** the change back did not arrive, so the setting can stay until the hour is over.
    - **"no longer in the application in Argo CD, but the app was not healthy in time":** the good version may still come back by itself.
    - **"the old version gets all requests":** clients notice nothing.
    - **"the bad version still gets a part of the requests":** those requests get a 503.
    - **"the bad version gets all requests":** every request gets a 503.
    - **"nobody knows which version answers":** the cluster gave no answer. Run `down`.
  - **There is no report:** somebody cancelled the job, or GitHub stopped it. Then nobody took the wrong setting back either, if the bad release had
    already started: everything from the list above is possible. Run `down`.
- **`blue-green` is red:** the report on the page of the run says why. notes-api is not affected. The environment stays until its hour is over. To try
  again, run `down`, and then `up`.
  - **"The first version wrote no summary, so nothing is released":** the reason follows. No request for a summary is sent twice.
    - **"ai_unavailable":** the AI is down, or refuses. "The log of incident-ai says" follows, with the name that AWS gives the error. You cannot read that
      log yourself, so the job does it. It shows up to three different lines, each only a fixed beginning and one word. "AccessDeniedException" means
      that the role may not ask this model: compare the role `notes-api-incident-ai` in `aws/foundation.yaml` with the stack, and the address of the
      model in it. "ValidationException" is what AWS answered to a wrong name of the model. "CredentialsProviderError" means that the pods got no role
      at all, "ThrottlingException" that AWS had too many requests: try again later.
    - **"names no cause" or "could not be read":** the log had none of the known lines, or the cluster did not give it. The reason before it still holds.
    - **"incidents_unavailable":** incident-ai did not reach notes-api. **"no_summary":** the AI refused, or its answer was cut off. Try again.
  - **"nothing was switched, and the old version still gets all requests":** the check of the new version got no summary, or it did not get ready
    within 2 minutes. The answer to the check is in the message. Clients notice nothing.
  - **"it was switched without a summary", "Prometheus saw no request of the load program there":** the switch is not proven.
  - **"requests were lost":** what came instead follows. Look at the pods in `incident-ai` and `envoy-gateway-system`.
    - **"none":** no answer. **"lost":** a 404 that incident-ai did not write.
    - **A number and a word, such as "503 incidents_unavailable":** incident-ai wrote it. After "ai_unavailable", "no_summary" and
      "incidents_unavailable", the cause from its log follows, if it is found there. For its other errors, incident-ai logs nothing.
    - **A number and "from the gateway":** the gateway wrote it. "no copy available" means that it knew no healthy copy, "no connection to a copy" that none
      accepted one, "connection broken off" that a copy closed it before its answer, and "no answer in time" that the time of the route was over.
      "another reason" is any other error of the gateway.
    - **Only a number:** nobody knows who wrote it.
    - **On 2026-12-29,** 1 of 110 requests got a 503 during the good release. Nobody knows who wrote it, because the program did not tell them apart yet, and
      the reason is not found. One suspicion: the gateway sent it on an idle connection that the service was just closing. Since then the gateway
      closes idle connections after 3 seconds, before the services do. That does not prove that this was the reason.
  - **"nobody knows whether requests were lost" or "so nobody knows whether one was lost":** the program `load` in `incident-ai` did not run all the time.
    "the load program started again" means the same: what it had counted is gone, and a lost request could be in it.
  - **"removing the mark of an earlier try took too long":** the cluster did not answer. Nothing was changed. `releases` can say it too.
  - **"marking the end of the releases took too long":** everything else may be fine, but `drills` cannot start in this environment. `releases` can say it too.
  - **"the bad version got the requests":** the most important alarm. The check does not protect against a bad version. The good setting comes back at once.
  - **"stopped, but the bad version got ... requests":** Argo Rollouts did not switch, but Prometheus saw more than the check there. Look for who sent them.
  - **"the check gave no answer":** its job took longer than 60 seconds and was ended, or its pod is gone. The version was not switched.
  - **"stopped, but not because the AI refused" or "does not even know the request of the check":** it was stopped, but the test proves nothing.
  - **"it took too long":** the last state follows. "waiting" means that Argo CD has not installed the version, "running" that the check did not end.
  - **"took too long" after a measurement, "the end of the old version" or "the load program":** the cluster did not answer, or a pod did not start or end.
  - **"Argo CD could not install it" or "another version was released":** as for `releases`.
  - **"nearly over":** creating and installing took so long that there was no time. Nothing was changed, and nothing is wrong with incident-ai.
  - **"taking the wrong model back took too long":** the report says who answers. The model is not in git, so the next `up` starts without it. Run `down`.
- **`drills` is red:** the last line and the report say why. The environment stays until its hour is over, unless the message says that it is being removed.
  In the report, a drill that is not green has one of these results:
  - **"not run":** the reason is behind it. No other drill starts after one that was refused, is not proven or had no clear answer, or while something is not healthy.
  - **"broken off":** the drill ended early. "nothing was broken" means that it was still preparing. Otherwise the failure had begun, and the reason follows.
  - **"missed its limits":** the failure happened, but requests failed for too long, the repair took too long, or something was not as it should be.
    That is a result. Do not raise the limit only to get green.
  - **"nobody measured":** the program `load` did not write all its numbers. Look at its pod in `notes-api`. How many requests failed is not known.
  - **"refused":** a right is missing, or the request made no sense, so nothing was broken. "AccessDenied" or "UnauthorizedOperation" means that the stack still
    has the old template: update it.
  - **"no clear answer":** AWS or Kubernetes gave another error, or none. Then `drills` looked for the proof itself. "but it happened" means that the failure was
    real, and its numbers are in the report. "nobody knows whether something was broken" means that there was no proof: look with
    `verify-environment`. "Everything stayed healthy for a minute, and nothing showed the failure" means that probably nothing was broken.
  - **"never happened":** AWS or Kubernetes said yes, but nothing broke. So the drill proves nothing. Start it again.
  - **"not proven":** something may have happened, but the question about it got no answer.

  The messages before the first drill. Nothing was broken:
  - **"there is no environment":** start `up` first. **"not ACTIVE":** it is just being created or removed.
  - **"the cluster does not say when its hour is over":** its tag `expires-at` is missing or was changed. Run `down`, and then `up`.
  - **"up is not finished ...":** wait until the job `releases` is over. If its good release was red, there was no bad one: correct
    that first, and start a new environment. `drills` looks for the traces of the bad release in the cluster. It cannot see whether `releases` was green.
  - **"its job blue-green still runs or can still start":** wait until it is over. It leaves a mark in the cluster at its end, green or red. If `releases`
    is red, `blue-green` never starts, and `releases` leaves the mark. If GitHub stopped one of them, or it was red before its script began, there is no
    mark, and no drills are possible in this environment.
  - **"incident-ai still has the wrong model":** `blue-green` could not take it back. Run `down`, and then `up`.
  - **"the hour of the environment is nearly over" or "no time":** start `drills` sooner after `blue-green`. The same if a drill says "preparing it took too long".
  - **"marking the environment":** Kubernetes did not answer or refused, so the run could not make sure that it is the only one. Start it again.
  - **"another run of drills is working, or was stopped in the middle":** two runs must never break something at the same time. Wait for the other one.
    If you cancelled it, or GitHub stopped it, its mark stays: no more drills in this environment. Run `down`, and then `up`.
  - **"not everything is healthy":** the message says what is not ready. Look at it, or wait and start again. After a drill, it means that this one did not recover.
  - **"2 copies of the DNS server coredns are ready, on 1 nodes, not 2 on 2":** both would be lost with one node, and then nobody finds a name. The add-on `coredns` in
    `environment/main.tf` should prevent that. Look in EKS, the cluster, Add-ons, whether it is there and healthy. Waiting does not help: run `down`, and then `up`.

  The messages of a drill. "(read ... seconds before the end). The last question got no answer" can follow what is not healthy, also in "not everything is healthy"
  above: the state before it is the last one that was really read. The time was over, or AWS, Kubernetes or Postgres was silent.
  - **"nobody measures":** the program `load` shows no numbers, so nothing was broken. Look at its pod in `notes-api`.
  - **"not everything was healthy again after ...":** the message names what is missing. "2 of 2 nodes are ready" means that AWS has not brought the
    new node: open EKS, the cluster, Compute, the group of nodes, Health issues. The removal works with two nodes too.
  - **"the environment is being removed":** `down` or the end of the hour was faster. Look at that run, not at this one.
  - **The copy: "Kubernetes does not say which container the copy is":** nothing was broken. The copy was just starting. Start `drills` again.
  - **"nothing was killed: the program that should do it has failed":** it did not find the process of the copy, or was not allowed to end it. Look at the pod
    `drill-kill` in `argocd`, if it is still there. It is not in `notes-api`, because incident-ai lists the pods there. If it happens again, the program in `scripts/drills.js` does not fit to the nodes any more.
  - **"the copy ended with code ..., not because of signal 9":** it ended for another reason. The drill proves nothing. Start it again.
  - **The database: "asking the database when it started" or "writing an incident":** nothing was broken. The app, the database or the gateway did not answer these
    questions in time. The reason follows. Run `verify-environment`.
  - **"a copy of the app restarted", "the incident from before the drill is gone" or "the incident from before the drill is different now":** a fault in
    the app or in the database. Look at the pods in `notes-api`.
    **"reading the incident":** the gateway gave no usable answer, so nobody knows whether the incident is still there.
  - **The node: "no node holds exactly one copy of the gateway and one of the app":** the copies are spread in another way in this environment. Losing a node
    would show something else, so nothing was ended. Start `drills` again in the next environment.
  - **"Kubernetes does not say which machine the node is":** its address has another form than expected. Nothing was ended. `scripts/drills.js` needs a change.
  - **"moving load to another node" or "the pods have changed their places meanwhile":** the only node that fits also had `load`. It did not start elsewhere, something
    else was not healthy, or another pod moved too. No node was ended. Start it again.
  - **"the machine of the node was not ended: ...":** AWS says something else about the machine than Kubernetes. If the tags are missing, stop: the right in
    `aws/foundation.yaml` depends on them.
  - **"One node is still closed for new pods":** `drills` could not open it again. Run `down`, and then `up`.

  The messages about an incident. They begin with the name of the drill and "its incident". The other drills run all the same. The drill itself can be green:
  - **"the suggested cause was ..., but the real one is ...":** incident-ai was wrong. If this is the only message, the app survived, and there is nothing to
    repair: about half of all runs would have a wrong cause, calculated. See "Red only because of a wrong cause?" in "Break it on purpose". Its reason is in the report, and
    what it could not see. Do not start again until it is right by chance. Whoever changes the instructions for the AI after a run says so in
    `docs/decisions/` of `notes-api`, because three known cases are easy to fit.
  - **The step that failed:** "recording the incident", "adding what clients noticed", "resolving the incident", "asking for the cause", "adding the real cause" or "asking
    for a summary". The reason follows. After a failed step no later one is tried, except after "asking for the cause".
  - **"the answer got lost":** no answer came, or only a part. Perhaps it worked all the same. It is not sent twice, because an entry could then be there twice.
  - **"the answer was ...":** the gateway or a service gave an error. For the errors of incident-ai, its log is shown as in `blue-green`.
    - **"probably an old version of incident-ai serves":** the answer about the cause was "404 not_found", because that version does not know `/investigations`. `560665f` and later ones do. Look
      at the report of `blue-green`: if its good release was stopped, or it never came to it, correct that first. See "Choose the version".
    - **"facts_unavailable":** after "facts error", "NOTHING_ANSWERED" means that neither Prometheus nor Kubernetes answered. "NOT_SET" means that this copy has the
      address of neither. "BUSY" means that this copy was already looking for 2 others.
    - **"no_cause":** the AI refused, was cut off, or did not answer with one word of the list. "wrong_form" in the log means the last one.
    - **"ai_limit_reached":** this copy has made its 50 AI calls. **"ai_unavailable":** as in `blue-green`.
    - **"503" or "database_unavailable" when recording:** the gateway or the database did not answer. Run `verify-environment`.
  - **"What it could not see: kubernetes" in every drill:** incident-ai got nothing from Kubernetes. If Prometheus works, that is no error: the AI answers without these
    facts, so the cause is probably "unknown" or wrong. The line "Why" below it says more. "STATUS_403" means that the right in
    `cluster/base/templates/incident-ai.yaml` is missing. "STATUS_401" means that Kubernetes did not accept the token of incident-ai. With `kubernetes: nodes`,
    `kubernetes: pods in ...` or `kubernetes: events in ...`, only that part is missing. "the reason could not be read" means that the log did not answer, or had no such line.
  - **"What it could not see: prometheus" in every drill:** incident-ai does not reach Prometheus, or Prometheus has no numbers of the two services for that time
    ("NO_NUMBERS" in the line "Why"). Run `verify-environment`: it says whether Prometheus runs. It does not ask for numbers, so it can be green with "NO_NUMBERS".
    Then look at the report of `releases`, which needs the numbers of notes-api.
  - **"not in the form of incident-ai" or "without the number of the incident":** the answer was a success, but something else than `docs/incident-ai-api.md` or `docs/api.md` of
    `notes-api` says. The versions do not fit together.
  - **"left out, because there was no time":** the drills came first, or the hour was nearly over. Start `drills` sooner after `blue-green`.
  - **"the incident stays open":** not everything was healthy again in time. The reason is in the result of the drill. Nobody asked for the cause.
  - **"no copy of the app runs, so nobody could ask the gateway":** the requests come from a copy of notes-api, and none was ready. The incident is not recorded.
  - **"no time: everything must be healthy for 30 seconds before the next drill":** something broke again between two drills, or the time was over. The next one did not start.

  And about the run itself:
  - **"no report":** GitHub did not accept the text. The log has the result of each drill.
  - **"The mark of this run is still in the cluster", in the log:** the drills are over, and their results are right. But no other run can start in this environment.
  - **There is no report at all, because somebody cancelled the job or GitHub stopped it:** run `down`. Until then, this can be left: the mark, so that no other run
    starts, the pod `drill-kill`, which has ended, and a node that is closed for new pods. What was just broken goes on repairing itself. `down` removes all of it.
- **`verify-environment` is red with "the app or the gateway is not ready":** `deploy`, `releases`, `blue-green` or `drills` still runs, or one failed. "a release runs" is
  normal in the meantime, and "notes-api is ... Degraded" or "incident-ai is ... Degraded" after a version was stopped. The run of `up` says why.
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
  GitHub may not delete them, and they block the network. They cost nothing. After `drills` this is a little more likely, because one node had no time to clean up. Do steps 4, 6 and 7 above.
- **"AWS still has: network-interface ... (ELB ...)":** something in the cluster made a load balancer, although the cluster should refuse that.
  **It costs money.** Open EC2, Load Balancers, and find the name that the message shows after "ELB". Check that it is in our VPC. Delete it,
  wait some minutes, and run `down`. If a firewall group is left after that, do steps 6 and 7 above.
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
