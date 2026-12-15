#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
[[ ${GIT_COMMIT:?} =~ ^[a-f0-9]{40}$ && $(git rev-parse HEAD) == "$GIT_COMMIT" ]]
[[ $(git remote get-url origin) == 'https://github.com/ContextShare/contextrules.git' ]]
[[ -z "$(git status --porcelain --untracked-files=all)" ]]
image='node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31'
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"
mkdir dist
# Package code runs offline without credentials, a socket or a writable host
# mount. Only the archive bytes return to the build workspace via stdout.
root=()
for entry in src test package.json component.json README.md; do
  [[ -e $entry && ! -L $entry ]]
  root+=(--mount "type=bind,src=$PWD/$entry,dst=/package/$entry,readonly")
done
archive=dist/package.tgz
docker run --rm --pull=never --network none --read-only --user 1000:1000 \
  --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=128 --memory=768m --cpus=2 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777,size=160m --env HOME=/tmp \
  --env npm_config_offline=true --env npm_config_ignore_scripts=true \
  "${root[@]}" --workdir /package -i "$image" bash -seu > "$archive" <<'CHECK'
node --test test/*.test.mjs >&2
mkdir /tmp/packed /tmp/unpack
npm pack --ignore-scripts --offline --pack-destination /tmp/packed --silent >&2
tar -xzf /tmp/packed/*.tgz -C /tmp/unpack --no-same-owner
cd /tmp/unpack/package
node --input-type=module >&2 <<'VERIFY'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { name, version } = JSON.parse(await readFile('package.json', 'utf8'));
const meta = JSON.parse(await readFile('component.json', 'utf8'));
assert.equal(name, '@contextshare/contextrules');
assert.equal(name, '@contextshare/' + meta.id);
assert.equal(meta.version, version);
const library = await import(name);
const symbols = Object.keys(library).sort();
assert.deepEqual(symbols, [...meta.exports].sort());
for (const key of symbols) assert.equal(typeof library[key], 'function');
console.log('Verified packed', name, version, symbols.join(', '));
VERIFY
cat /tmp/packed/*.tgz
CHECK
test -s "$archive"
cd dist
printf '{"repository":"ContextShare/contextrules","commit":"%s"}\n' "$GIT_COMMIT" > source.json
mv package.tgz "contextrules-$GIT_COMMIT.tgz"
sha256sum -- *.tgz source.json > SHA256SUMS
sha256sum --check SHA256SUMS
