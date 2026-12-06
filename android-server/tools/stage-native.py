#!/usr/bin/env python3
"""Stage Android executables and compile the existing npm native addons with the NDK."""
import argparse
import concurrent.futures
import gzip
import hashlib
import pathlib
import re
import shutil
import subprocess
import urllib.parse
import uuid
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
TERMUX = "https://packages.termux.dev/apt/termux-main/"
TERMUX_KEY = "https://raw.githubusercontent.com/termux/termux-packages/master/packages/termux-keyring/termux-autobuilds.gpg"
TERMUX_KEY_HASH = "21c385d5a30107453bd60582d64e2f6e5f5ce11e340ac05e57f943f9c0235420"
SYSTEM_LIBS = {"libc.so", "libm.so", "libdl.so", "liblog.so", "libandroid.so", "libz.so",
               "libmediandk.so", "libcamera2ndk.so", "libEGL.so", "libGLESv2.so", "libvulkan.so", "libjnigraphics.so"}
ABI = {
    "arm64-v8a": ("aarch64", "arm64", "aarch64-linux-android"),
    "x86_64": ("x86_64", "x64", "x86_64-linux-android"),
}


def run(*args, **kwargs):
    return subprocess.run([str(x) for x in args], check=True, **kwargs)


def output(*args):
    return run(*args, stdout=subprocess.PIPE, text=True).stdout.strip()


def sha256(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def download(url, dest, expected):
    if dest.exists() and sha256(dest) == expected:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    temp = dest.with_name(f"{dest.name}.{uuid.uuid4().hex}.part")
    try:
        run("curl", "--fail", "--silent", "--show-error", "--location", "--retry", "2", url, "-o", temp)
        if sha256(temp) != expected:
            raise ValueError(f"SHA256 mismatch for {url}")
        temp.replace(dest)
    finally:
        temp.unlink(missing_ok=True)
    return dest


def termux_index(cache):
    key = download(TERMUX_KEY, cache / "termux-autobuilds.gpg", TERMUX_KEY_HASH)
    signed = cache / "InRelease"
    run("curl", "-fsSL", TERMUX + "dists/stable/InRelease", "-o", signed)
    with (cache / "Release").open("wb") as stream:
        run("gpgv", "--keyring", key, "--output", "-", signed, stdout=stream)
    sha_section = (cache / "Release").read_text().split("SHA256:\n", 1)[1].split("\nSHA512:", 1)[0]
    return {path: digest for digest, _, path in map(str.split, sha_section.splitlines())}


def termux_files(cache, arch, checksums):
    index = f"main/binary-{arch}/Packages.gz"
    packed = download(TERMUX + "dists/stable/" + index, cache / f"Packages-{arch}.gz", checksums[index])
    packages = {}
    for entry in gzip.decompress(packed.read_bytes()).decode().strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in entry.splitlines() if not line.startswith(" ") and ": " in line)
        packages[fields["Package"]] = fields

    selected = {}
    pending = ["nodejs-lts", "ffmpeg", "libvips"]
    while pending:
        name = pending.pop()
        if name in selected:
            continue
        package = packages[name]
        selected[name] = package
        for requirement in package.get("Depends", "").split(","):
            if not requirement:
                continue
            alternatives = [part.strip().split()[0] for part in requirement.split("|")]
            match = next((name for name in alternatives if name in packages), None)
            if match is None:
                raise ValueError(f"Missing dependency for {name}: {requirement}")
            pending.append(match)

    sysroot = cache / f"termux-{arch}"
    if sysroot.exists():
        shutil.rmtree(sysroot)
    sysroot.mkdir()

    def get_package(package):
        filename = package["Filename"]
        url = TERMUX + urllib.parse.quote(filename, safe="/:")
        return download(url, cache / "deb" / pathlib.Path(filename).name, package["SHA256"])

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        for deb in pool.map(get_package, selected.values()):
            with subprocess.Popen(["bsdtar", "-xOf", str(deb), "data.tar.xz"], stdout=subprocess.PIPE) as archive:
                run("bsdtar", "-xkf", "-", "-C", sysroot, stdin=archive.stdout)
                if archive.wait() != 0:
                    raise RuntimeError(f"Failed to unpack {deb}")
    return sysroot / "data/data/com.termux/files/usr", selected


def elf_lib_name(name):
    if name.startswith("libomnio_"):
        return name
    # Keep Android's own system libraries from resolving against a bundled name.
    return "libomnio_dep_" + name.removeprefix("lib").replace(".", "_") + ".so"



def stage_elfs(sources, libraries, dest):
    """ELF code is installed in Android's read-only native library directory."""
    staged = set()
    while sources:
        name, file = sources.popitem()
        if name in staged:
            continue
        staged.add(name)
        target = dest / elf_lib_name(name)
        shutil.copyfile(file, target)
        needed = output("patchelf", "--print-needed", file).splitlines()
        flags = []
        for dependency in needed:
            if dependency in SYSTEM_LIBS:
                continue
            dependency_file = libraries.get(dependency)
            if dependency_file is None:
                raise ValueError(f"{file.name} needs missing library {dependency}")
            sources[dependency] = dependency_file
            if dependency != elf_lib_name(dependency):
                flags += ["--replace-needed", dependency, elf_lib_name(dependency)]
        if name != elf_lib_name(name):
            flags += ["--set-soname", elf_lib_name(name)]
        if output("patchelf", "--print-rpath", file) != "$ORIGIN":
            flags += ["--set-rpath", "$ORIGIN"]
        if flags:
            run("patchelf", "--page-size", "16384", *flags, target)
        for line in output("readelf", "-Wl", target).splitlines():
            if line.split()[:1] == ["LOAD"] and int(line.split()[-1], 16) < 16384:
                raise ValueError(f"{target.name} requires 4 KB device pages")


def stage(abi, cache, out, ndk, checksums, modules, ort, addon, ort_sources):
    arch, node_arch, triplet = ABI[abi]
    prefix, packages = termux_files(cache, arch, checksums)
    print(f"{abi}: Node {packages['nodejs-lts']['Version']}, FFmpeg {packages['ffmpeg']['Version']}", flush=True)
    working = cache / abi
    working.mkdir(exist_ok=True)
    dest = out / "jniLibs" / abi
    dest.mkdir(parents=True)
    (out / "assets/licenses" / abi).mkdir(parents=True)
    notices = out / "assets/licenses" / abi
    for name, package in packages.items():
        doc = prefix / "share/doc" / name
        if doc.is_dir():
            for file in doc.rglob("*"):
                if file.is_file() and re.search(r"licen[cs]e|copying|copyright|notice", file.name, re.I):
                    target = notices / name / file.relative_to(doc)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(file, target)
    (notices / "termux-packages.tsv").write_text(
        "\n".join(f"{p['Package']}\t{p['Version']}\t{p['SHA256']}\t{TERMUX}{p['Filename']}" for p in packages.values()) + "\n")

    cc = ndk / "toolchains/llvm/prebuilt/linux-x86_64/bin" / f"{triplet}29-clang"
    cxx = cc.with_name(cc.name + "++")
    node_headers = prefix / "include/node"
    common = ["-O2", "-DNDEBUG", "-fPIC"]
    cxx_flags = ["-std=c++20", "-shared", "-I", node_headers, "-I", addon, *common, "-Wl,-z,max-page-size=16384"]

    sqlite_package = modules / "better-sqlite3"
    sqlite_src = sqlite_package / "deps/sqlite3"
    defines = re.findall(r"'([A-Z][A-Z_0-9]+(?:=-?\d+)?)'", (sqlite_package / "deps/defines.gypi").read_text())
    run(cc, *common, *(f"-D{define}" for define in defines), "-c", sqlite_src / "sqlite3.c", "-o", working / "sqlite.o")
    sqlite = working / "libomnio_sqlite.so"
    run(cxx, *cxx_flags, "-Wl,-Bsymbolic", "-I", sqlite_src, sqlite_package / "src/better_sqlite3.cpp",
        working / "sqlite.o", "-o", sqlite)

    libdir = prefix / "lib"
    sharp = working / "libomnio_sharp.so"
    sharp_src = modules / "sharp/src"
    vips_args = ["-I", prefix / "include", "-I", prefix / "include/glib-2.0",
                 "-I", libdir / "glib-2.0/include", "-L", libdir,
                 "-lvips-cpp", "-lvips", "-lgobject-2.0", "-lglib-2.0"]
    run(cxx, *cxx_flags, "-DNAPI_VERSION=9", "-DNODE_ADDON_API_DISABLE_DEPRECATED",
        "-DNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS", "-DG_DISABLE_ASSERT", "-DG_DISABLE_CAST_CHECKS",
        "-DG_DISABLE_CHECKS", *sorted(sharp_src.glob("*.cc")), *vips_args, "-o", sharp)

    onnx_so = ort / "jni" / abi / "libonnxruntime.so"
    binding = working / "libomnio_onnx.so"
    run(cxx, *cxx_flags, "-DNAPI_VERSION=6", "-DORT_API_MANUAL_INIT", "-I", ort / "headers",
        *sorted(ort_sources.glob("*.cc")), onnx_so, "-o", binding)

    launcher = working / "libomnio_launch.so"
    run(cc, *common, "-Wl,-z,max-page-size=16384", ROOT / "android-server/tools/launch.c", "-o", launcher)

    libraries = {p.name: p for p in libdir.glob("*.so*") if p.is_file()}
    libraries[onnx_so.name] = onnx_so
    sources = {
        "libomnio_node.so": prefix / "bin/node",
        "libomnio_ffmpeg.so": prefix / "bin/ffmpeg",
        "libomnio_ffprobe.so": prefix / "bin/ffprobe",
        sqlite.name: sqlite,
        sharp.name: sharp,
        binding.name: binding,
        launcher.name: launcher,
    }
    stage_elfs(sources, libraries, dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=pathlib.Path, required=True)
    parser.add_argument("--cache", type=pathlib.Path, required=True)
    parser.add_argument("--ndk", type=pathlib.Path, required=True)
    parser.add_argument("--modules", type=pathlib.Path, required=True)
    args = parser.parse_args()
    cache = args.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)
    checksums = termux_index(cache)

    if (args.modules / "onnxruntime-node/package.json").is_file():
        import json
        version = json.loads((args.modules / "onnxruntime-node/package.json").read_text())["version"]
        if version != "1.30.0":
            raise ValueError(f"Update the Android ONNX runtime and its binding to {version}")

    addon_archive = download("https://registry.npmjs.org/node-addon-api/-/node-addon-api-8.9.2.tgz",
                             cache / "node-addon-api.tgz", "4cd65698541b19a33f798f1dc25c02c6ed1c9d7749b8824b1a1ccecdd197c8ea")
    addon = cache / "node-addon-api"
    addon.mkdir(exist_ok=True)
    run("tar", "-xf", addon_archive, "-C", addon, "--strip-components=1")

    ort = cache / "ort-1.30.0"
    ort_archive = download("https://repo.maven.apache.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/1.30.0/onnxruntime-android-1.30.0.aar",
                           cache / "onnxruntime-android.aar", "e7fb945e402205f6db858d65bb78d2bdb0812317b383976c9e3bceb4862c73f1")
    with zipfile.ZipFile(ort_archive) as archive:
        archive.extractall(ort)
    ort_sources = cache / "ort-src-1.30.0"
    for digest, filename in map(str.split, (ROOT / "android-server/tools/onnx-sources.sha256").read_text().splitlines()):
        download(f"https://cdn.jsdelivr.net/gh/microsoft/onnxruntime@v1.30.0/{filename}", ort_sources / filename, digest)

    third_party = args.out / "assets/licenses"
    third_party.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(addon / "LICENSE.md", third_party / "node-addon-api.txt")
    for filename in ("LICENSE", "ThirdPartyNotices.txt"):
        shutil.copyfile(ort_sources / filename, third_party / f"onnxruntime-{filename}")
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        builds = [pool.submit(stage, abi, cache, args.out, args.ndk, checksums, args.modules,
                              ort, addon, ort_sources / "js/node/src") for abi in ABI]
        for build in builds:
            build.result()


if __name__ == "__main__":
    main()
