#!/bin/bash
# Checks the licenses of every package installed in the current folder and writes license-report.json there.
set -euo pipefail

ALLOWED="MIT;ISC;BSD-3-Clause;BSD-2-Clause;Apache-2.0;MIT-0;Unlicense;MPL-2.0;OFL-1.1;Python-2.0;PSF-2.0;CC-BY-4.0;BlueOak-1.0.0;CC0-1.0;0BSD;Zlib"
REPORT=license-report.json

# When the checker stops before reading any package it exits 0, and prints {} without --out. Only the missing file shows it.
checker() { bunx license-checker-rseidelsohn@5.0.1 --json "$@"; }

rm -f "$REPORT"
checker --onlyAllow "$ALLOWED" --out "$REPORT"
[ -s "$REPORT" ] || { echo "The license checker stopped without writing a report." >&2; exit 1; }

# --onlyAllow accepts "MIT AND GPL-3.0-only" because it contains MIT. --excludeLicenses reads the expression, but takes UNLICENSED for Unlicense.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
checker --excludeLicenses "${ALLOWED//;/,}" --out "$tmp/refused.json"
[ -s "$tmp/refused.json" ] || { echo "The license checker stopped before reading the license expressions." >&2; exit 1; }
if [ "$(cat "$tmp/refused.json")" != "{}" ]; then
  echo "These packages have a license that is not on the allow list in scripts/check-licenses.sh:" >&2
  jq -r 'to_entries[] | "  \(.key): \(.value.licenses)"' "$tmp/refused.json" >&2
  exit 1
fi
