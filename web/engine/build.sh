#!/bin/sh
# Builds the spreadsheet engine the app uses: the published release with the
# fixes in this folder's .patch file, packed as the .tgz package.json points
# at. Only needed to change the engine; `npm ci` installs the .tgz as it is.
#
#   web/engine/build.sh <empty work folder>
#
# Needs git, cargo with the wasm32-unknown-unknown target, wasm-pack, node and
# python3. After it: `npm install` in web/, then scripts/probe-engine.mjs,
# `npm run check-headless` and tests/sheet-engine-unit.mjs.
set -eu

TAG=v0.9.1
VERSION=0.9.1-opensuite.1

here=$(cd "$(dirname "$0")" && pwd)
work=${1:?usage: build.sh <empty work folder>}

git clone --quiet --depth 1 --branch "$TAG" https://github.com/ironcalc/IronCalc.git "$work/src"
cd "$work/src"
git apply "$here/ironcalc-$TAG.patch"
cargo test --quiet -p ironcalc_base -p ironcalc

cd bindings/wasm
npm exec --yes --package=typescript@6.0.3 -- tsc types.ts --target esnext --module esnext
wasm-pack build --target web --scope ironcalc --release --out-dir pkg-xlsx -- --features xlsx
cp README.pkg-xlsx.md pkg-xlsx/README.md
python3 fix_types.py pkg-xlsx
python3 fix_package.py pkg-xlsx @ironcalc/wasm-xlsx
cp ../../LICENSE-MIT ../../LICENSE-Apache-2.0 pkg-xlsx/
python3 third_party_notices.py --manifest-path Cargo.toml --name @ironcalc/wasm-xlsx \
  --target wasm32-unknown-unknown --features xlsx \
  --include ../../base/THIRD-PARTY-NOTICES.md --output pkg-xlsx/THIRD-PARTY-NOTICES.md
PKG_DIR=pkg-xlsx node --test tests/test_package.mjs

cd pkg-xlsx
npm version --no-git-tag-version "$VERSION"
npm pack --pack-destination "$here"
