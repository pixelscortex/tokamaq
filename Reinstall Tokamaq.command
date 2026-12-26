#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.proto/bin:$HOME/.proto/shims:$HOME/.cargo/bin:$PATH"
exec ./install.sh
