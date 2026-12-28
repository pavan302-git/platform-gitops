#!/usr/bin/env bash
# The one definition of "done". Used by people, agents and CI. Needs Node, git and Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 # stops Git Bash from rewriting paths that are meant for the container

fail() { echo "FAILED: $1" >&2; exit 1; }

# A path that Docker on Windows understands too.
host_path() { if command -v cygpath >/dev/null; then cygpath -am "$1"; else realpath "$1"; fi; }

# The tools get no network, no Docker socket, no variables from this shell and only read-only mounts.
container="platform-gitops-verify-$$-$RANDOM"
locked=(--rm --init --name "$container" --network none --read-only --tmpfs /tmp
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)")
run_tool() { timeout -k 10 300 docker run "${locked[@]}" "$@"; }
# A stopped or interrupted run can leave its container behind.
trap 'timeout 30 docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

# image_of <name>: the pinned image from .github/tools/Dockerfile
image_of() {
  local image
  image=$(sed -n "s/^FROM \(.*\) AS $1\$/\1/p" .github/tools/Dockerfile)
  [[ "$image" =~ ^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] || fail "$1 is not pinned by digest"
  echo "$image"
}

echo "== packages"
if ! npm ls >/dev/null 2>&1; then npm ci --ignore-scripts; fi

echo "== rules for the template and the workflows"
node --test test/*.test.js

echo "== tools"
timeout 60 docker version >/dev/null || fail "Docker does not answer. Is it running?"
actionlint=$(image_of actionlint)
gitleaks=$(image_of gitleaks)
terraform=$(image_of terraform)
for image in "$actionlint" "$gitleaks" "$terraform"; do
  timeout 60 docker image inspect "$image" >/dev/null 2>&1 || timeout -k 10 300 docker pull --quiet "$image" >/dev/null
done
timeout -k 10 600 docker build --quiet --provenance=false --tag platform-gitops-cfn-lint .github/tools/cfn-lint >/dev/null

echo "== template"
run_tool --mount "type=bind,src=$(host_path aws),dst=/aws,readonly" platform-gitops-cfn-lint \
  --regions us-east-2 --template /aws/foundation.yaml

echo "== environment"
environment() { run_tool --mount "type=bind,src=$(host_path environment),dst=/environment$1" --workdir /environment "$terraform" "${@:2}"; }
# The only step with network, to download the provider. Terraform compares it with the hashes in the lock file.
timeout -k 10 600 docker run --rm --init --name "$container" --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --mount "type=bind,src=$(host_path environment),dst=/environment" --workdir /environment \
  "$terraform" init -backend=false -input=false -no-color -lockfile=readonly >/dev/null
environment ,readonly fmt -check -diff -recursive
environment ,readonly validate -no-color
# With a pretend AWS. The first command prints everything for the second one, which looks at every resource.
environment ,readonly test -json -verbose | node scripts/check-plan.js

echo "== charts"
# Renders everything in cluster/ without network, and compares it with Kubernetes 1.36 and with our own rules.
node scripts/check-charts.js

echo "== workflows"
run_tool --mount "type=bind,src=$(host_path .),dst=/repo,readonly" --workdir /repo "$actionlint" .github/workflows/*.yml

echo "== secrets in the git history"
[[ "$(git rev-parse --is-shallow-repository)" = false ]] ||
  fail "the git history is incomplete. Run: git fetch --unshallow"
commit=$(git rev-parse --verify HEAD)
git_dir=$(git rev-parse --path-format=absolute --git-common-dir)
code=0
# A merge is compared with its first parent, or a secret added in the merge itself would be missed.
report=$(run_tool -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/repo.git \
  --mount "type=bind,src=$(host_path "$git_dir"),dst=/repo.git,readonly" "$gitleaks" git /repo.git \
  --log-opts="--full-history --diff-merges=first-parent $commit" --platform none --ignore-gitleaks-allow \
  --redact --no-banner --no-color --exit-code 10 --report-format json --report-path - 2>&1) || code=$?
# Prints only the messages and the places. The report also quotes the lines around a secret.
grep -E '^([0-9]+:[0-9]+[AP]M|docker:|Error)' <<<"$report" || true
sed -n 's/^ *"Fingerprint": "\(.*\)",*$/  \1/p' <<<"$report"
[[ "$code" -ne 10 ]] || fail "secrets in the git history, at the places above (commit:file:rule:line). See README.md"
[[ "$code" -eq 0 ]] || fail "secrets not scanned completely: gitleaks exits with $code"
grep -Eq '(^| )[1-9][0-9]* commits scanned' <<<"$report" || fail "secrets not scanned: gitleaks saw no commits"

echo "VERIFY PASSED"
