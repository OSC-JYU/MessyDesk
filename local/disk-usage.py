#!/usr/bin/env python3
"""Show how much disk space MessyDesk images and volumes use.

    ./disk-usage.py                  podman (default)
    ENGINE=docker ./disk-usage.py

Images: everything under */messydesk/* plus the upstream images compose.yaml uses (arcadedb,
solr, libretranslate, ...). Untagged images left behind by rebuilds are summed separately.
Volumes: those of compose project "messydesk" (this directory) or of a service's own compose
project "md-*" (e.g. MD-indra-ocr/compose.yaml).

SIZE counts layers shared with other images in full and UNIQUE only what no other image uses, so
neither sums to the real usage. With podman the total is computed from distinct layers instead.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ENGINE = os.environ.get("ENGINE", "podman")
HERE = Path(__file__).resolve().parent
UNITS = {"B": 1, "kB": 1e3, "KB": 1e3, "MB": 1e6, "GB": 1e9, "TB": 1e12}


def run(*args):
    return subprocess.run([ENGINE, *args], check=True, capture_output=True, text=True).stdout


def to_bytes(s):
    m = re.fullmatch(r"([\d.]+)\s*([kKMGT]?B)", s)
    return float(m[1]) * UNITS[m[2]] if m else 0.0


def human(b):
    for unit, size in (("GB", 1e9), ("MB", 1e6), ("kB", 1e3)):
        if b >= size:
            return f"{b / size:.2f} {unit}"
    return f"{b:.0f} B"


def upstream_images():
    text = (HERE / "compose.yaml").read_text()
    names = set(re.findall(r"^\s*image:\s*(\S+)", text, re.M))
    return {n for n in names if "/messydesk/" not in n}


def short(name):
    return re.sub(r"^docker\.io/(library/)?", "", name)


def parse_df():
    """Rows of `system df -v`: images (repo, tag, id, size, unique, containers) and volumes."""
    images, volumes, section = [], [], None
    for line in run("system", "df", "-v").splitlines():
        if line.startswith("Images space usage"):
            section = "img"
        elif line.startswith("Containers space usage"):
            section = None
        elif line.startswith("Local Volumes space usage"):
            section = "vol"
        elif not line.strip() or line.startswith(("REPOSITORY", "VOLUME NAME", "CONTAINER ID")):
            continue
        elif section == "img":
            f = line.split()
            # CREATED may contain spaces ("2 years"), so read the size columns from the right.
            images.append((f[0], f[1], f[2], to_bytes(f[-4]), to_bytes(f[-2]), f[-1]))
        elif section == "vol":
            f = line.split()
            volumes.append((f[0], f[1], to_bytes(f[-1])))
    return images, volumes


def project_volumes():
    names = set()
    for line in run("volume", "ls", "--format", "{{.Name}} {{.Labels}}").splitlines():
        name, _, labels = line.partition(" ")
        if re.search(r"compose\.project[:=](messydesk|md-[^\] ,]*)(?:[\] ,]|$)", labels):
            names.add(name)
    return names


def distinct_layer_bytes(image_ids):
    """Size of the distinct layers under the given images (podman only, else None)."""
    if ENGINE != "podman" or not image_ids:
        return None
    try:
        root = run("info", "--format", "{{.Store.GraphRoot}}").strip()
        driver = run("info", "--format", "{{.Store.GraphDriverName}}").strip()
        layers = json.loads(Path(root, f"{driver}-layers", "layers.json").read_text())
        sizes = {l["diff-digest"]: l.get("diff-size", 0) for l in layers if "diff-digest" in l}
        out = run("image", "inspect", "--format", "{{range .RootFS.Layers}}{{.}} {{end}}", *image_ids)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
        return None
    return sum(sizes.get(d, 0) for d in set(out.split()))


def main():
    upstream = upstream_images()
    images, volumes = parse_df()
    wanted_vols = project_volumes()

    rows, ids, size_sum, uniq_sum = [], set(), 0.0, 0.0
    dangling = [0, 0.0]
    for repo, tag, img_id, size, uniq, ctrs in images:
        name = f"{repo}:{tag}"
        if repo == "<none>":
            dangling[0] += 1
            dangling[1] += uniq
        elif "/messydesk/" in repo or name in upstream or short(name) in upstream:
            rows.append((name, size, uniq, ctrs))
            ids.add(img_id)
            size_sum += size
            uniq_sum += uniq

    w = 58
    print(f"{'IMAGE':<{w}} {'SIZE':>10} {'UNIQUE':>10} {'CTRS':>4}")
    for name, size, uniq, ctrs in sorted(rows):
        print(f"{name:<{w}} {human(size):>10} {human(uniq):>10} {ctrs:>4}")
    distinct = distinct_layer_bytes(sorted(ids))
    print(f"{f'images ({len(rows)}), sums':<{w}} {human(size_sum):>10} {human(uniq_sum):>10}")
    if distinct is not None:
        print(f"{'images, distinct layers (real disk use)':<{w}} {human(distinct):>10}")
    if dangling[0]:
        label = f"untagged images ({dangling[0]}, all projects), at least"
        print(f"{label:<{w}} {human(dangling[1]):>10}   ({ENGINE} image prune)")

    print()
    vol_rows = sorted(v for v in volumes if v[0] in wanted_vols)
    print(f"{'VOLUME':<{w}} {'SIZE':>10} {'LINKS':>5}")
    for name, links, size in vol_rows:
        print(f"{name:<{w}} {human(size):>10} {links:>5}")
    vol_sum = sum(v[2] for v in vol_rows)
    print(f"{f'volumes ({len(vol_rows)})':<{w}} {human(vol_sum):>10}")

    print()
    images_total = distinct if distinct is not None else size_sum
    print(f"{'TOTAL images + volumes':<{w}} {human(images_total + vol_sum):>10}")


if __name__ == "__main__":
    try:
        main()
    except FileNotFoundError:
        sys.exit(f"{ENGINE} not found; set ENGINE=docker or ENGINE=podman")
    except subprocess.CalledProcessError as e:
        sys.exit(e.stderr.strip() or str(e))
