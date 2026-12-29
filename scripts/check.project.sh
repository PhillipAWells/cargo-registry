#!/bin/sh
# Checks of this repository, run by scripts/check.sh. Needs Node 22 or later and
# stable Rust (1.90 or later); installs nothing.
set -eu

cd "$(dirname "$0")/.."

node --test test/*.test.mjs
