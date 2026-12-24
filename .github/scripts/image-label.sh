#!/usr/bin/env bash
# Prints one label of a published image, or "unknown" if the image does not have
# it. Prints nothing if the tag does not exist.
#
# buildx ends the error for a missing tag with "not found". Any other failure
# exits non-zero: a registry fault must never look like a version that is free.
#
# Usage: image-label.sh <image>:<tag> <label>
set -euo pipefail

errors=$(mktemp)
trap 'rm -f "$errors"' EXIT

# --raw reads the tag's own manifest and nothing else, so "not found" here can
# only be about the tag, never about a part of an image that does exist.
if ! docker buildx imagetools inspect --raw "$1" >/dev/null 2>"$errors"; then
  if [[ "$(cat "$errors")" == *"not found" ]]; then
    exit 0
  fi
  echo "::error::Could not read $1 from the registry: $(tail -n 1 "$errors")" >&2
  exit 1
fi

# One platform gives a single config; several give a map keyed by platform.
docker buildx imagetools inspect "$1" --format '{{json .Image}}' \
  | jq -r --arg label "$2" '(.["linux/amd64"] // .).config.Labels[$label] // "unknown"'
