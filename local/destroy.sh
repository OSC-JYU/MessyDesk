#!/usr/bin/env bash
# Removes everything compose.yaml created: the containers, volumes and network of compose project
# "messydesk", and every image compose.yaml names (built localhost/messydesk/* and pulled upstream
# ones, profiles included). All MessyDesk data is lost.
#   ./destroy.sh            asks first
#   ./destroy.sh -y         no question
#   ENGINE=docker ./destroy.sh
#
# Not touched: volumes of a service's own compose project (md-*, e.g. md-indra-ocr_indra-models)
# and untagged images left by rebuilds (podman image prune). An image still used by a container
# outside this project (e.g. md-consumer by a service's own compose) is kept and reported.
set -u

ENGINE="${ENGINE:-podman}"
PROJECT=messydesk
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
label="com.docker.compose.project=$PROJECT"

mapfile -t images < <(sed -n 's/^[[:space:]]*image:[[:space:]]*\([^[:space:]#]*\).*/\1/p' \
  "$here/compose.yaml" | sort -u)
mapfile -t containers < <("$ENGINE" ps -a --filter "label=$label" --format '{{.Names}}')
mapfile -t volumes < <("$ENGINE" volume ls --filter "label=$label" --format '{{.Name}}')
mapfile -t networks < <("$ENGINE" network ls --filter "label=$label" --format '{{.Name}}')

present=()
for img in "${images[@]}"; do
  "$ENGINE" image exists "$img" 2>/dev/null || "$ENGINE" image inspect "$img" >/dev/null 2>&1 \
    && present+=("$img")
done

echo "Containers: ${containers[*]:-none}"
echo "Volumes:    ${volumes[*]:-none}"
echo "Networks:   ${networks[*]:-none}"
echo "Images:     ${present[*]:-none}"

if [ $((${#containers[@]} + ${#volumes[@]} + ${#networks[@]} + ${#present[@]})) -eq 0 ]; then
  echo "Nothing to remove."
  exit 0
fi

if [ "${1:-}" != "-y" ]; then
  read -r -p "Remove all of the above, including all MessyDesk data? Type 'yes': " answer
  [ "$answer" = "yes" ] || { echo "Cancelled."; exit 1; }
fi

failed=0
[ ${#containers[@]} -gt 0 ] && { "$ENGINE" rm -f "${containers[@]}" >/dev/null || failed=1; }
for v in "${volumes[@]}"; do
  "$ENGINE" volume rm "$v" >/dev/null || failed=1
done
for n in "${networks[@]}"; do
  "$ENGINE" network rm "$n" >/dev/null || { echo "Network $n is still used by another project." >&2; failed=1; }
done
for img in "${present[@]}"; do
  # No -f: podman would also remove containers of other projects that use the image.
  "$ENGINE" rmi "$img" >/dev/null || failed=1
done

[ $failed -eq 0 ] && echo "Done." || { echo "Done, but some items were not removed (see above)." >&2; exit 1; }
