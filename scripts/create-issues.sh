#!/usr/bin/env bash
# Creates one GitHub issue per "## N. Title (Complexity, points)" section of
# docs/wave-issues.md, labelled "Stellar Wave" and "complexity:<level>".
#
# Idempotent: labels are created or updated, and an issue whose exact title
# already exists (open or closed) is skipped. Run it from a clone with an
# authenticated `gh`:
#
#   bash scripts/create-issues.sh                 # current repository
#   bash scripts/create-issues.sh --repo owner/x  # another repository
#   bash scripts/create-issues.sh --dry-run       # print, create nothing
set -euo pipefail

cd "$(dirname "$0")/.."
file="docs/wave-issues.md"
repo=""
dry_run=false
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --dry-run) dry_run=true; shift ;;
    *) echo "usage: $0 [--repo owner/name] [--dry-run]" >&2; exit 2 ;;
  esac
done

$dry_run || command -v gh >/dev/null || { echo "gh is required" >&2; exit 2; }
[ -f "$file" ] || { echo "$file not found" >&2; exit 2; }
repo_args=()
[ -n "$repo" ] && repo_args=(--repo "$repo")

label_color() {
  case "$1" in
    "Stellar Wave") echo "5319e7" ;;
    complexity:*) echo "fbca04" ;;
    *) echo "ededed" ;;
  esac
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Section N goes to $tmp/N.head (the heading) and $tmp/N.body (the text below it).
# The first fenced code block of the preamble (the test command) goes to
# $tmp/test and is appended to every issue.
awk -v dir="$tmp" '
  /^## / { n++; sub(/^## /, ""); print > (dir "/" n ".head"); close(dir "/" n ".head"); next }
  n { print >> (dir "/" n ".body"); next }
  /^```/ { fence++; if (fence <= 2) print >> (dir "/test"); next }
  fence == 1 { print >> (dir "/test") }
' "$file"

count=$(find "$tmp" -name '*.head' | wc -l | tr -d ' ')
[ "$count" -gt 0 ] || { echo "no issues found in $file" >&2; exit 2; }

existing="$tmp/existing"
if $dry_run; then
  : > "$existing"
else
  gh issue list "${repo_args[@]}" --state all --limit 1000 --json title --jq '.[].title' > "$existing"
fi

created=0
skipped=0
for i in $(seq 1 "$count"); do
  head="$(cat "$tmp/$i.head")"
  # "3. Title (Medium, 150)" -> title "Title", complexity "medium".
  title="$(printf '%s' "$head" | sed -E 's/^[0-9]+\.[[:space:]]*//; s/[[:space:]]*\((Trivial|Medium|High), *[0-9]+\)$//')"
  level="$(printf '%s' "$head" | sed -nE 's/.*\((Trivial|Medium|High), *[0-9]+\)$/\1/p' | tr '[:upper:]' '[:lower:]')"
  [ -n "$level" ] || { echo "no complexity in heading: $head" >&2; exit 2; }
  touch "$tmp/$i.body"
  if [ -s "$tmp/test" ]; then
    printf '\n**Test command.**\n\n' >> "$tmp/$i.body"
    cat "$tmp/test" >> "$tmp/$i.body"
  fi
  if grep -qxF -- "$title" "$existing"; then
    echo "skip (exists): $title"
    skipped=$((skipped + 1))
    continue
  fi
  labels=("Stellar Wave" "complexity:$level")
  if $dry_run; then
    echo "would create: $title [${labels[*]}]"
  else
    label_args=()
    for label in "${labels[@]}"; do
      gh label create "${repo_args[@]}" "$label" --color "$(label_color "$label")" --force >/dev/null
      label_args+=(--label "$label")
    done
    gh issue create "${repo_args[@]}" --title "$title" --body-file "$tmp/$i.body" "${label_args[@]}" >/dev/null
    echo "created: $title"
  fi
  created=$((created + 1))
done
echo "done: $created to create/created, $skipped skipped"
