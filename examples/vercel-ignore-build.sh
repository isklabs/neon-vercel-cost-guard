#!/bin/sh
# Vercel Ignored Build Step — exit 0 skips the build, exit 1 builds.
# Adjust the exclusion patterns below to match paths that never affect
# your deployed bundle or runtime output.

case "$VERCEL_GIT_COMMIT_REF" in
  dependabot/*)
    echo "Dependabot branch ($VERCEL_GIT_COMMIT_REF) — skipping build."
    exit 0
    ;;
esac

PREV="${VERCEL_GIT_PREVIOUS_SHA:-HEAD~1}"
CUR="${VERCEL_GIT_COMMIT_SHA:-HEAD}"

CHANGED=$(git diff --name-only "$PREV" "$CUR" 2>/dev/null || echo "")

if [ -z "$CHANGED" ]; then
  echo "No diff available ($PREV..$CUR) — building."
  exit 1
fi

if echo "$CHANGED" | grep -qvE '(^[^/]+\.(md|txt|markdown)$)|(^docs/)|(^\.github/)|(^e2e/)|(^test-results/)'; then
  echo "Source files changed in $PREV..$CUR — building."
  exit 1
fi

echo "Docs/test-only changes in $PREV..$CUR — skipping build."
exit 0
