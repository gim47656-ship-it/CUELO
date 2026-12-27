#!/usr/bin/env bash
# Run from the source root, with the pinned rustc and the wasm32 target.
set -euo pipefail
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/native/rulec/target}"
cargo test --locked --manifest-path native/rulec/Cargo.toml
bun native/build.mjs --check
bun native/rules.mjs --check
bun native/server/generate.mjs --check
bun native/transcript-scan/generate.mjs --check
cargo test --locked --manifest-path native/session-policy/Cargo.toml
cargo run --locked --manifest-path native/session-policy/Cargo.toml -- pending --check lib/session-policy.ts
