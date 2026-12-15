#!/usr/bin/env bash
# Reads the access a pull request's author has to the repository, for
# outside-prs-slack.ts (the notify job of outside-prs.yml): step output `permission`,
# which is admin, write, read or none. GitHub gives maintain as write, and triage as read.
# Needs GITHUB_REPOSITORY, PR_AUTHOR (a login), and GH_TOKEN with metadata: read, which
# every job's token has.
#
# Exit codes: 0 read; 1 the GitHub API refused or failed, and gh says why.
set -euo pipefail

permission=$(gh api "repos/${GITHUB_REPOSITORY:?}/collaborators/${PR_AUTHOR:?}/permission" \
  --jq '.permission')
delimiter="output-$(openssl rand -hex 16)"
printf 'permission<<%s\n%s\n%s\n' "${delimiter}" "${permission}" "${delimiter}" \
  >>"${GITHUB_OUTPUT:-/dev/null}"
