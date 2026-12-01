#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
[[ $# -eq 1 && ( -e docker/.managed/intent.json || -e docker/.managed/in-progress ) ]] || { printf 'Managed recovery requires the registered backup UUID. Source installations can use the documented isolated recovery procedure.\n' >&2; exit 1; }
exec bash scripts/enable-updates.sh recovery "$1"
