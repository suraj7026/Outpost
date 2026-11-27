#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
node ../scripts/package-host-release.mjs
node ../scripts/sign-releases.mjs
publisher_key=$(node ../scripts/sign-releases.mjs --public-key)
export OUTPOST_TRUSTED_PUBLISHER_KEYS="${OUTPOST_TRUSTED_PUBLISHER_KEYS:-$publisher_key}"
if ! tr ',' '\n' <<< "$OUTPOST_TRUSTED_PUBLISHER_KEYS" | awk -v key="$publisher_key" '$1 == key && NF == 1 { found = 1 } END { exit !found }'; then
  echo 'The server release signer must be included in OUTPOST_TRUSTED_PUBLISHER_KEYS.' >&2
  exit 1
fi
npx tauri build --bundles app "$@"
app='src-tauri/target/release/bundle/macos/Outpost.app'
# Local builds need a complete bundle seal, not just the Mach-O ad-hoc signature.
# Respect an explicitly configured distribution signing identity.
if [[ -z ${APPLE_SIGNING_IDENTITY:-} ]]; then
  codesign --force --deep --sign - "$app"
fi
codesign --verify --deep --strict "$app"
