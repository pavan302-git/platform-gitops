# The linter for CloudFormation. AWS publishes no image of it, so scripts/verify.sh builds this one.
FROM python:3.14.10-slim-trixie@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604
COPY requirements.txt /
# Installs only finished packages with the exact hashes in the file, so no code of a package runs here.
RUN pip install --no-cache-dir --root-user-action ignore --only-binary :all: --require-hashes -r /requirements.txt
ENTRYPOINT ["cfn-lint"]
