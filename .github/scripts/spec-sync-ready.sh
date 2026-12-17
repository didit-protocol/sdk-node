#!/usr/bin/env bash
# Marks the spec sync pull request ready for review after a sync whose checks passed.
#
#   spec-sync-ready.sh <pull request number>      (reads GITHUB_REPOSITORY)
#
# A sync that fails a check opens its pull request as a draft, and create-pull-request applies
# `draft` only when it creates the pull request, so a later green sync has to clear it. This
# clears that draft, and only that draft:
#
# - converted to a draft: the actor of the latest conversion decides. The sync never converts,
#   so in practice that is a maintainer's hold, and the draft is kept.
# - never converted: it was a draft from the start. It is the sync's when the automation opened
#   it, or when the workflow token labelled it spec-sync-created-draft (the sync adds that label
#   when it opens a draft, so a draft opened with SPEC_SYNC_TOKEN counts too). A pull request a
#   maintainer opened as a draft is kept.
#
# Only this repository's automation counts (the same logins as is_bot in bot-pull-request.sh).
# A failed, empty or malformed lookup fails the step and leaves the pull request as it is.
set -euo pipefail

number="${1:?usage: spec-sync-ready.sh <pull request number>}"
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
marker="spec-sync-created-draft"

is_bot() {
  case "$1" in
    github-actions | 'github-actions[bot]' | app/github-actions) return 0 ;;
    *) return 1 ;;
  esac
}

state="$(gh pr view "$number" --repo "$repo" --json isDraft,author --jq '"\(.isDraft) \(.author.login)"')"
is_draft="${state%% *}"
author="${state#* }"
case "$is_draft" in
  false)
    echo "#${number} is not a draft."
    exit 0
    ;;
  true) ;;
  *)
    echo "::error::#${number}: unexpected draft state '${state}'."
    exit 1
    ;;
esac

# Every page, and the events themselves: the timeline's count ignores a type filter. gh prints
# one JSON array per page; anything else (no output, an object, text) fails the step.
pages="$(gh api --paginate "repos/${repo}/issues/${number}/timeline?per_page=100")"
if ! history="$(jq -ces --arg marker "$marker" '
  if length == 0 or any(.[]; type != "array") then error("expected timeline pages") else add end
  | {
      marked: any(.[]; .event == "labeled" and .actor.login == "github-actions[bot]"
                  and .label.name == $marker),
      conversions: (map(select(.event == "convert_to_draft")) | length),
      converter: (map(select(.event == "convert_to_draft")) | last | .actor.login? // "")
    }' <<< "$pages")"; then
  echo "::error::#${number}: the timeline could not be read; the draft is left as it is."
  exit 1
fi

conversions="$(jq -r '.conversions' <<< "$history")"
if [ "$conversions" -gt 0 ]; then
  converter="$(jq -r '.converter' <<< "$history")"
  if ! is_bot "$converter"; then
    echo "#${number} was converted to a draft by ${converter:-an unknown actor} (latest of ${conversions} conversions); left a draft."
    exit 0
  fi
  how="converted to a draft by ${converter}"
elif is_bot "$author"; then
  how="opened as a draft by ${author}"
elif [ "$(jq -r '.marked' <<< "$history")" = true ]; then
  how="opened as a draft by the spec sync (labelled ${marker})"
else
  echo "#${number} was opened as a draft by ${author} and has no ${marker} label from the workflow; left a draft."
  exit 0
fi

gh pr ready "$number" --repo "$repo"
echo "#${number} was ${how}, a failed sync; marked ready for review."
