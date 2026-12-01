#!/bin/sh
# The prebuilt binaries that bcrypt and canvas fetch while `npm ci` runs, checked against fixed
# sha256 sums. server/Dockerfile.production runs this right after `npm ci`, and a sum that
# differs, a file that is missing, or a platform without fixed sums stops the build.
#
#   sh scripts/check-native-sums.sh <node_modules folder> <architecture, as dpkg --print-architecture says it>
#
# Why: package-lock.json checks every npm tarball (its sha512 integrity), but not what an
# install script fetches. bcrypt 5.1.1 (node-pre-gyp) streams its archive from GitHub straight
# into tar, so the archive's sum cannot be read in the build, and its project publishes none;
# canvas 3.2.1 (prebuild-install) publishes no checksum list either.
#
# The sums below are OUR OWN OBSERVATION, not the sources': read in a trial build of this
# image (2026-11-20, linux/arm64, Docker Desktop) from the files as installed, whose loading
# the build checks (`native ok`). They say "the same files as then", not "the files the
# authors made". linux/amd64 is not read: that build stops here until its sums are added,
# from a build whose files were checked the same way (Flimmer's register, entry
# server-npm-packages; docs/SERVER-SETUP.md, step 6).
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: sh scripts/check-native-sums.sh <node_modules folder> <architecture>" >&2
  exit 2
fi
modules=$1
arch=$2

BCRYPT=bcrypt/lib/binding/napi-v3/bcrypt_lib.node
CANVAS=canvas/build/Release/canvas.node

case "$arch" in
  arm64)
    bcrypt_sum=423d7690a2f5cd1d1bb7dacdc15526e117211c1afc7b5385ff27ef7729ab53af
    canvas_sum=a9facc278d4334a178ccea2af4333435e0a04237c9983f5da808e578b9f71556
    ;;
  *)
    echo "check-native-sums: the sha256 of bcrypt's and canvas's prebuilt binaries is not fixed for linux/$arch; refusing to build (server/scripts/check-native-sums.sh)" >&2
    exit 1
    ;;
esac

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

failed=0
for pair in "$BCRYPT $bcrypt_sum" "$CANVAS $canvas_sum"; do
  file=${pair% *}
  expected=${pair#* }
  if [ ! -f "$modules/$file" ]; then
    echo "check-native-sums: $file is missing in $modules (linux/$arch); refusing to build" >&2
    failed=1
    continue
  fi
  actual=$(sha256 "$modules/$file")
  if [ "$actual" = "$expected" ]; then
    echo "check-native-sums: $file ok (linux/$arch)"
  else
    echo "check-native-sums: $file has sha256 $actual, not $expected (linux/$arch); refusing to build" >&2
    failed=1
  fi
done
exit "$failed"
