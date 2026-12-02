#!/bin/bash
# Archive finished Myco artifacts to Google Drive (#1076). Dry run unless --apply.
# How to run it, what it never touches, and the mirror-mode caveat: docs/env/archive-to-drive.md.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/archive-to-drive.ts" "$@"
