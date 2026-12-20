#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
exec bash lib/ci/verify-component.sh contextrules
