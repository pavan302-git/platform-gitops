#!/usr/bin/env bash
# The last step of environment-job.yml. A cancelled run can leave scripts/environment.js and Terraform running.
# If the machine disappears then, the lock stays. After a normal run this finds nothing to do.
# GitHub gives a cancelled job 5 minutes, and stopping the step before this one takes some seconds of them.
# That is enough, also while AWS creates a cluster: Terraform stops waiting, and saves the cluster in the state as unfinished.
# AWS goes on creating it. README.md says to run "down" then, which waits for AWS and removes it.
set -euo pipefail
name=notes-api-terraform
deadline=230

# ask_docker <seconds> <command>: a Docker that hangs must not use up all the time. For 0, "timeout" would have no limit.
ask_docker() { timeout -k 2 "$1" docker "${@:2}"; }

# pkill answers 1 if there is nothing to kill. Any other problem is an error.
kill_all() { pkill -KILL -f "$1" || [[ $? -eq 1 ]]; }

# First the script: it would answer the end of one Terraform by starting the next one.
script='node scripts/environment\.js'
kill_all "$script"
for _ in {1..10}; do
  pgrep -f "$script" >/dev/null || break
  sleep 1
done
# Then "docker run", which can still be downloading the image. This does not end a container that runs already.
kill_all "docker run .*--name $name"

# Docker can still be busy with what it was asked last, so "nothing" must be true twice.
nothing=0
while (( SECONDS < deadline )); do
  left=$((deadline - SECONDS))
  # Docker that does not answer says nothing about the container, so ask again.
  if ! state=$(ask_docker $((left < 20 ? left : 20)) ps --all --filter "name=^$name\$" --format '{{.State}}'); then
    nothing=0
    sleep 1
    continue
  fi
  # The answer can take long. Docker reads a negative time as "wait forever".
  left=$((deadline - SECONDS))
  (( left > 0 )) || break
  case "$state" in
    '') nothing=$((nothing + 1)); (( nothing < 2 )) || exit 0 ;;
    # Terraform finishes what it is doing, saves the state and releases the lock.
    running) nothing=0; ask_docker "$left" stop -t "$left" "$name" || true ;;
    # Not started yet. Without --force this fails if it starts just now, and the next round stops it.
    created) nothing=0; ask_docker $((left < 20 ? left : 20)) rm "$name" || true ;;
    *) nothing=0 ;; # it is ending
  esac
  sleep 1
done
echo "::error::Terraform could not be stopped in an orderly way. If the state is locked now, see README.md."
exit 1
