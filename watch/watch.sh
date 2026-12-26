#!/usr/bin/env bash
# Opens one issue (GitHub emails the owner) when a workflow has not succeeded in time; closes it when all is well.
set -uo pipefail
bad=""
while read -r repo wf hours; do
  case "$repo" in ''|\#*) continue ;; esac
  R="mediawizards/$repo"
  state=$(gh api "repos/$R/actions/workflows/$wf" -q .state 2>/dev/null || echo unreachable)
  last=$(gh api "repos/$R/actions/workflows/$wf/runs?status=success&per_page=1" -q '.workflow_runs[0].updated_at // empty' 2>/dev/null)
  if [ -n "$last" ]; then age=$(( ($(date +%s) - $(date -d "$last" +%s)) / 3600 )); else age=9999; fi
  echo "$repo/$wf: $state, last success ${age}h ago (limit ${hours}h)"
  if [ "$state" != active ] || [ "$age" -ge "$hours" ]; then
    bad+="- https://github.com/$R/actions/workflows/$wf : $state, last success ${age}h ago"$'\n'
  fi
done < "$(dirname "$0")/watch.txt"
[ "${DRY:-}" = 1 ] && { printf 'BAD:\n%s' "$bad"; exit 0; }
n=$(gh issue list -R "$GITHUB_REPOSITORY" --state open --json number,title -q '[.[]|select(.title|startswith("Automation ruk gayi"))][0].number // empty')
if [ -n "$bad" ]; then
  [ -n "$n" ] || gh issue create -R "$GITHUB_REPOSITORY" --title "Automation ruk gayi" --body "@${GITHUB_REPOSITORY_OWNER} yeh workflows waqt par kamyab nahi hue:

$bad"
elif [ -n "$n" ]; then
  gh issue close "$n" -R "$GITHUB_REPOSITORY" --comment "Sab dobara chal raha hai."
fi
