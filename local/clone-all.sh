#!/usr/bin/env bash
# Clones the repositories compose.yaml builds from, next to this repository (../..).
# Existing checkouts are updated from their configured upstream (fast-forward only).
#   ./clone-all.sh          base repositories
#   ./clone-all.sh --all    also MD-gensim and MD-Gliner2 (the optional compose profiles)
set -u

BASE=(
  MessyDesk-UI MD-consumers MD-sharp MD-poppler MD-pypdf_fs MD-zip_fs MD-text-base_fs
  MD-tesseract MD-docori MD-indra-ocr MD-UVDoc MD-lingua MD-MiniSBD MD-LibreTranslate
)
OPTIONAL=(MD-gensim MD-Gliner2)

repos=("${BASE[@]}")
[ "${1:-}" = "--all" ] && repos+=("${OPTIONAL[@]}")

parent="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
failed=()
for repo in "${repos[@]}"; do
  dir="$parent/$repo"
  if [ -d "$dir" ]; then
    if ! root="$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" ||
       [ "$root" != "$(cd "$dir" && pwd -P)" ]; then
      echo "Not a Git checkout: $dir" >&2
    elif git -C "$dir" pull --quiet --ff-only; then
      echo "updated  $repo"
      continue
    fi
  elif git clone --quiet "https://github.com/OSC-JYU/$repo.git" "$dir"; then
    echo "cloned   $repo"
    continue
  fi
  echo "FAILED   $repo" >&2
  failed+=("$repo")
done

if [ ${#failed[@]} -gt 0 ]; then
  echo "Could not clone or update: ${failed[*]}" >&2
  exit 1
fi
