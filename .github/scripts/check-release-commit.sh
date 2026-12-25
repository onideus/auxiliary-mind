#!/usr/bin/env bash
# Checks that a commit is ready to be released as a stable version:
#
#   - CHANGELOG.md has a section for the version. It goes into the release notes.
#   - Every place that names a published image names the tag people should
#     follow: "latest" for a 0.x version, the major version from 1.0 on. So a
#     compose file or installer that someone keeps never jumps to the next major.
#
# Reads the commit, not the working folder, and reports every problem at once.
#
# Env: VERSION (without "v"), FULL_SHA
set -euo pipefail

SHORT="${FULL_SHA:0:7}"
failed=0
problem() {
  echo "::error title=$1::$2"
  failed=1
}

heading="## [${VERSION}]"
if ! git cat-file -e "${FULL_SHA}:CHANGELOG.md" 2>/dev/null; then
  problem "No changelog" "${SHORT} has no CHANGELOG.md. Add it on main with a \`${heading}\` section, wait for the image, and release that commit."
elif ! git show "${FULL_SHA}:CHANGELOG.md" | awk -v heading="$heading" 'index($0, heading) == 1 { found = 1 } END { exit !found }'; then
  problem "CHANGELOG.md has no section for v${VERSION}" "Rename \`## [Unreleased]\` to \`${heading} - $(date -u +%F)\` on main, add an empty Unreleased above it and the compare links below, wait for the image, and release that commit."
fi

needed="${VERSION%%.*}"
if [ "$needed" = "0" ]; then needed=latest; fi
# After "image:" in a compose file, "IMAGE=" in a script, or "docker pull". The
# changelog and the upgrade page name old versions on purpose. git grep ends
# with 1 when it finds nothing; anything above that is a fault.
found=$(git grep -noIiE "(image[:=] *|docker pull +(-.* )?)[\"']?ghcr\.io/onideus/auxiliary-mind:[a-z0-9._-]+" "$FULL_SHA" \
  -- . ':!CHANGELOG.md' ':!docs/upgrading-from-context-library.md') || [ $? -eq 1 ]
# <commit>:<path>:<line>:<match> becomes <path>:<line> (<tag>)
places=$(sed -E 's/^[^:]+:([^:]+:[0-9]+):.*:([^:]+)$/\1 (\2)/' <<< "$found")
wrong=$(grep -vF " (${needed})" <<< "$places" | paste -sd ',' - | sed 's/,/, /g') || true
if [ -z "$found" ]; then
  problem "No image tag" "${SHORT} names no image tag in any compose file or guide, so nothing can be checked."
elif [ -n "$wrong" ]; then
  problem "Wrong image tag" "v${VERSION} needs the image tag '${needed}', but ${SHORT} has another one in ${wrong}. Change it on main, wait for the image, and release that commit."
fi

if [ "$failed" -ne 0 ]; then exit 1; fi
echo "${SHORT} has a changelog section for v${VERSION}, and names ':${needed}' everywhere."
