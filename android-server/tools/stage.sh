#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
if [[ -z "$sdk" && -f local.properties ]]; then
    sdk=$(sed -n 's/^sdk.dir=//p' local.properties | tr -d '\r')
fi
ndk=${ANDROID_NDK_HOME:-$sdk/ndk/29.0.14206865}
if [[ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]]; then
    printf '%s\n' 'Install Android NDK r29 in the SDK or set ANDROID_NDK_HOME.' >&2
    exit 1
fi

mkdir -p build
stage=$(mktemp -d "$PWD/build/android-server-stage.XXXXXXXX")
trap 'find "$stage" -depth -delete' EXIT
npm run build:web
node android-server/tools/stage-app.mjs "$stage/out" "$stage/app"
python3 android-server/tools/stage-native.py --out "$stage/out" --cache build/android-server-cache \
    --ndk "$ndk" --modules "$stage/app/node_modules"
find build/android-server-runtime -depth -delete 2>/dev/null || test ! -e build/android-server-runtime
mv "$stage/out" build/android-server-runtime
