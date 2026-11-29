#!/usr/bin/env python3
"""Capture the exact static AppImage runtime, its injected Ubuntu libraries, sources and notices."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("collector", Path(__file__).with_name("collect-linux-sources.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

# electron-builder's `toolsets.appimage: "1.0.3"`. app-builder-lib pins the same archive digest.
toolset_version = "1.0.3"
toolset_name = "appimage-tools-runtime-20251108.tar.gz"
toolset_sha = "84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665"
toolset_url = "https://github.com/electron-userland/electron-builder-binaries/releases/download/appimage%401.0.3/" + toolset_name
architecture = "arm64" if collector.ubuntu_architecture() == "arm64" else "x64"
# The toolset's runtimes are the official AppImage/type2-runtime 20251108 release assets, byte for byte.
runtime_release = "20251108"
runtime_commit = "dd6cebedcbddde9c82f89b011e8e1d40b6e43868"
runtimes = {
    "x64": ("runtime-x86_64", "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d", 944632),
    "arm64": ("runtime-aarch64", "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444", 936456),
}
runtime_version = "AppImage runtime version: https://github.com/AppImage/type2-runtime/commit/" + runtime_commit[:7]
# Versions the static runtime reports for the libraries linked into it.
runtime_markers = [b"squashfuse 0.5.2", b"3.15.0", b"1.5.6", b"1.3.1", runtime_version.split(": ", 1)[1].encode()]
pins = {"type2-runtime": ("AppImage/type2-runtime", runtime_commit)}
# The type2-runtime recipe downloads these and checks each digest before building.
recipe_sources = {
    "libfuse": ("https://github.com/libfuse/libfuse/releases/download/fuse-3.15.0/fuse-3.15.0.tar.xz", "fuse-3.15.0.tar.xz",
                "70589cfd5e1cff7ccd6ac91c86c01be340b227285c5e200baa284e401eea2ca0"),
    "squashfuse": ("https://github.com/vasi/squashfuse/archive/0.5.2.tar.gz", "squashfuse-0.5.2.tar.gz",
                   "db0238c5981dabbd80ee09ae15387f390091668ca060a7bc38047912491443d3"),
}
# type2-runtime builds in alpine:3.21 and links these Alpine static libraries. Its build log has
# expired, so the recipes come from aports 3.21-stable as of the release build on 2025-11-07.
# The runtime's own version strings confirm zstd 1.5.6 and zlib 1.3.1.
# Alpine's own GitLab answers GitHub runners with HTTP 418. Its official GitHub mirror holds the
# same commits, and the raw objects below prove the bytes whichever host served them.
aports = ("https://github.com/alpinelinux/aports.git", "3eefe013233a0474c75a51fdc0ba509d01efeb79")
alpine_packages = {
    "main/musl": ("1.2.5", "9", "https://musl.libc.org/releases/musl-1.2.5.tar.gz"),
    "main/zstd": ("1.5.6", "2", "https://github.com/facebook/zstd/archive/v1.5.6.tar.gz"),
    "main/zlib": ("1.3.1", "2", "https://zlib.net/fossils/zlib-1.3.1.tar.gz"),
    "community/mimalloc2": ("2.1.7", "0", "https://github.com/microsoft/mimalloc/archive/v2.1.7/mimalloc-2.1.7.tar.gz"),
}
# electron-builder-binaries' recipe for the toolset archive at its appimage@1.0.3 tag.
packaging = ("https://github.com/electron-userland/electron-builder-binaries.git", "b1a5814ae5230ab85ec9b92c0f23614bec1ebeff",
             ["packages/appimage/build.sh", "packages/appimage/assets/Dockerfile", "packages/appimage/assets/build-appimage.sh",
              "packages/appimage/assets/download-runtime.sh", "packages/appimage/assets/bundle-and-compress.sh"])
# The toolset copies lib/<arch> into usr/lib: these Ubuntu 18.04 files and one soname link to each.
libraries = {
    "libXss.so.1.0.0": ("libxss1", "1:1.2.2-1", "libXss.so.1"),
    "libXtst.so.6.1.0": ("libxtst6", "2:1.2.3-1", "libXtst.so.6"),
    "libnotify.so.4.0.0": ("libnotify4", "0.7.7-3ubuntu0.18.04.1", "libnotify.so.4"),
    "libgconf-2.so.4.1.5": ("libgconf-2-4", "3.2.6-4ubuntu1", "libgconf-2.so.4"),
    "libappindicator3.so.1.0.0": ("libappindicator3-1", "12.10.1+18.04.20200408.1-0ubuntu1", "libappindicator3.so.1"),
    "libindicator3.so.7.0.0": ("libindicator3-7", "16.10.0+18.04.20180321.1-0ubuntu1", "libindicator3.so.7"),
}
library_series = "bionic"
common_licenses = ["GPL-2", "GPL-3", "LGPL-2", "LGPL-2.1", "LGPL-3"]
project = Path(__file__).resolve().parents[1]


def record(root, file):
    return {"path": str(file.relative_to(root)), "sha256": collector.digest(file), "size": file.stat().st_size}


def sha512(file):
    with Path(file).open("rb") as stream:
        return hashlib.file_digest(stream, "sha512").hexdigest()


def tar_file(file, suffix):
    with tarfile.open(file) as archive:
        found = [member for member in archive if member.isfile() and member.name.endswith("/" + suffix)]
        if len(found) != 1:
            raise ValueError("Source archive does not identify one exact file: " + suffix)
        return archive.extractfile(found[0]).read()


def toolset_members(archive):
    """Map each toolset archive path to its bytes, or to ("link", target) for symlinks."""
    members = {}
    with tarfile.open(archive) as bundle:
        for member in bundle:
            name = member.name.removeprefix("./")
            if member.isdir() or not name:
                continue
            if name in members or name.startswith("/") or ".." in PurePosixPath(name).parts:
                raise ValueError("Unsafe or duplicate AppImage toolset member: " + member.name)
            if member.issym():
                members[name] = ("link", member.linkname)
            elif member.isfile():
                members[name] = bundle.extractfile(member).read()
            else:
                raise ValueError("Unsupported AppImage toolset member: " + member.name)
    return members


def check_toolset_members(members):
    runtime = members.get("runtimes/runtime-" + architecture)
    name, sha256, size = runtimes[architecture]
    if not isinstance(runtime, bytes) or hashlib.sha256(runtime).hexdigest() != sha256 or len(runtime) != size:
        raise ValueError("Toolset runtime differs from the official type2-runtime " + runtime_release + " " + name)
    folder = "lib/" + architecture + "/"
    injected = {name.removeprefix(folder): value for name, value in members.items() if name.startswith(folder)}
    expected = {name for name in libraries} | {link for _, _, link in libraries.values()}
    if set(injected) != expected:
        raise ValueError("Official toolset injects an unexpected library set")
    for filename, (_, _, link) in libraries.items():
        if not isinstance(injected[filename], bytes) or injected[link] != ("link", filename):
            raise ValueError("Official toolset library links differ: " + link)
    return runtime, {filename: injected[filename] for filename in libraries}


def check_runtime_bytes(runtime):
    for marker in runtime_markers:
        if marker not in runtime:
            raise ValueError("Static AppImage runtime does not report its recorded component version: " + marker.decode())


def project_toolset():
    build = json.loads((project / "package.json").read_text())["build"]
    if build.get("toolsets", {}).get("appimage") != toolset_version:
        raise ValueError("package.json does not select the recorded AppImage toolset " + toolset_version)


def deb_link(data, link, target):
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        found = [member.name for member in archive if member.issym() and PurePosixPath(member.name).name == link and member.linkname == target]
    return found[0] if len(found) == 1 else None


def git_object(cache, sha, kind):
    data = subprocess.check_output(["git", "-C", str(cache), "cat-file", kind, sha])
    if hashlib.sha1(kind.encode() + b" " + str(len(data)).encode() + b"\0" + data).hexdigest() != sha:
        raise ValueError("Git returned a different object")
    return data


def tree_entries(raw):
    entries, position = {}, 0
    while position < len(raw):
        space = raw.index(b" ", position)
        end = raw.index(b"\0", space)
        mode, name = raw[position:space].decode(), raw[space + 1:end].decode()
        entries[name] = (mode, raw[end + 1:end + 21].hex())
        position = end + 21
    return entries


def capture_git_paths(root, name, url, commit, paths, folder):
    """Store the raw commit and tree objects that prove each file's bytes belong to the commit."""
    cache = root / "git-cache" / name
    if not cache.exists():
        subprocess.check_call(["git", "init", "--bare", "-q", str(cache)])
        for key, value in [("remote.origin.url", url), ("remote.origin.promisor", "true"), ("remote.origin.partialclonefilter", "tree:0")]:
            subprocess.check_call(["git", "-C", str(cache), "config", key, value])
    if subprocess.run(["git", "-C", str(cache), "cat-file", "-e", commit + "^{commit}"], stderr=subprocess.DEVNULL).returncode:
        subprocess.check_call(["git", "-C", str(cache), "fetch", "-q", "--depth=1", "--filter=tree:0", "origin", commit])
    objects = root / "build" / (name + "-objects")
    objects.mkdir(parents=True, exist_ok=True)
    stored = {}

    def keep(sha, kind):
        target = objects / (sha + "." + kind)
        if sha not in stored:
            target.write_bytes(git_object(cache, sha, kind))
            stored[sha] = record(root, target)
        return target.read_bytes()

    root_tree = keep(commit, "commit").split(b"\n", 1)[0].decode().removeprefix("tree ")
    files = []
    for relative in paths:
        sha = root_tree
        for part in PurePosixPath(relative).parts:
            mode, sha = tree_entries(keep(sha, "tree"))[part]
        if mode not in {"100644", "100755"}:
            raise ValueError("Captured Git path is not a regular file: " + relative)
        target = folder / PurePosixPath(relative).name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(git_object(cache, sha, "blob"))
        files.append({"repositoryPath": relative, **record(root, target)})
    return {"repository": url, "commit": commit, "objects": sorted(stored.values(), key=lambda item: item["path"]), "files": files}


def verify_git_paths(root, proof, expected_url, expected_commit):
    if proof["repository"] != expected_url or proof["commit"] != expected_commit:
        raise ValueError("Git path proof names another repository or commit")
    objects = {}
    for item in proof["objects"]:
        file = collector.evidence_path(root, item["path"])
        sha, kind = file.name.split(".", 1)
        data = file.read_bytes()
        if kind not in {"commit", "tree"} or hashlib.sha1(kind.encode() + b" " + str(len(data)).encode() + b"\0" + data).hexdigest() != sha:
            raise ValueError("Captured Git object bytes differ from their object name")
        objects[sha] = (kind, data)
    if objects.get(expected_commit, ("",))[0] != "commit":
        raise ValueError("Git path proof misses its commit object")
    root_tree = objects[expected_commit][1].split(b"\n", 1)[0].decode().removeprefix("tree ")
    for item in proof["files"]:
        sha = root_tree
        for part in PurePosixPath(item["repositoryPath"]).parts:
            if objects.get(sha, ("",))[0] != "tree":
                raise ValueError("Git path proof misses a tree object")
            entry = tree_entries(objects[sha][1]).get(part)
            if not entry:
                raise ValueError("Captured file is absent from the immutable Git tree: " + item["repositoryPath"])
            mode, sha = entry
        data = collector.evidence_path(root, item["path"]).read_bytes()
        if mode not in {"100644", "100755"} or hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest() != sha:
            raise ValueError("Captured file bytes differ from the immutable Git tree: " + item["repositoryPath"])
    return {item["repositoryPath"]: collector.evidence_path(root, item["path"]) for item in proof["files"]}


def apkbuild_inputs(text, package):
    version, release, _ = alpine_packages[package]
    if not re.search(r"^pkgver=" + re.escape(version) + r"$", text, re.M) or not re.search(r"^pkgrel=" + re.escape(release) + r"$", text, re.M):
        raise ValueError("Alpine recipe builds another version of " + package)
    block = re.search(r'^sha512sums="\n?(.*?)"', text, re.S | re.M)
    if not block:
        raise ValueError("Alpine recipe has no source digests: " + package)
    return [tuple(line.split()) for line in block.group(1).strip().splitlines()]


def collect(args):
    root = Path(args.output).resolve()
    previous = root / "manifest.json"
    if previous.exists() and json.loads(previous.read_text()).get("toolset", {}).get("sha256") != toolset_sha:
        # A recovered packet from a release that used another toolset. Its evidence covers other bytes.
        print("Replace AppImage evidence recorded for another toolset", flush=True)
        shutil.rmtree(root)
    root.mkdir(parents=True, exist_ok=True)
    previous = json.loads((root / "manifest.json").read_text()) if (root / "manifest.json").exists() else None
    project_toolset()
    archived = root / toolset_name
    if args.archive:
        if collector.digest(Path(args.archive)) != toolset_sha:
            raise ValueError("AppImage toolset differs from electron-builder's pinned official archive")
        if Path(args.archive).resolve() != archived:
            shutil.copyfile(args.archive, archived)
    else:
        collector.download(toolset_url, archived, toolset_sha)
    manifest = {"version": 2, "toolset": {"name": toolset_name, "release": "appimage@" + toolset_version, "url": toolset_url, **record(root, archived)},
                "packages": [], "sources": [], "gitPaths": {}, "licenseFiles": [], "buildInstructions": [], "blockers": []}
    runtime_bytes, injected = check_toolset_members(toolset_members(archived))
    check_runtime_bytes(runtime_bytes)
    # Execute only the hash-pinned official runtime, in an isolated copy with no payload.
    runtime_copy = root / ("runtime-" + architecture)
    runtime_copy.write_bytes(runtime_bytes)
    runtime_copy.chmod(0o755)
    version = collector.run([str(runtime_copy), "--appimage-version"]).strip()
    if version != runtime_version:
        raise ValueError("Official runtime does not declare the captured type2-runtime source commit")
    upstream = "https://github.com/AppImage/type2-runtime/releases/download/" + runtime_release + "/" + runtimes[architecture][0]
    manifest["runtime"] = {**record(root, runtime_copy), "version": version, "upstream": upstream}
    for filename, (owner, version, link) in libraries.items():
        print("Capture AppImage " + owner + "=" + version, flush=True)
        actual = hashlib.sha256(injected[filename]).hexdigest()
        try:
            existing = next((package for package in previous["packages"] if package["binaryPackage"] == owner and package["binaryVersion"] == version), None) if previous else None
            if existing:
                validate_package(root, existing)
                if existing["file"]["sha256"] != actual:
                    raise ValueError("Cached source proof differs from current injected library bytes")
                manifest["packages"].append(existing)
                continue
            binary, source_record, binary_url, urls = collector.historical_inputs(root, owner, version, library_series)
            source, source_version = collector.source_identity(binary)
            folder = root / "packages" / owner
            folder.mkdir(parents=True, exist_ok=True)
            archive = folder / collector.archive_name(Path(binary["Filename"]).name)
            collector.download(binary_url, archive, binary["SHA256"])
            control = collector.paragraphs(collector.run(["dpkg-deb", "-f", str(archive)]))[0]
            if control["Package"] != owner or control["Version"] != version or collector.source_identity(control) != (source, source_version):
                raise ValueError("AppImage library package source identity disagrees")
            data = collector.deb_data(archive)
            member = collector.match_member(data, filename, actual)
            link_member = deb_link(data, link, filename)
            if not member or not link_member:
                raise ValueError("Injected AppImage library does not match the published Ubuntu package bytes")
            archives = []
            for line in source_record["Checksums-Sha256"].splitlines():
                if not line.strip():
                    continue
                digest, size, name = line.split()
                collector.archive_name(name)
                target = folder / name
                collector.download(urls[name], target, digest)
                if target.stat().st_size != int(size):
                    raise ValueError("Wrong AppImage corresponding source archive size")
                archives.append({**record(root, target), "url": urls[name]})
            with tarfile.open(fileobj=io.BytesIO(data)) as package:
                notices = [item for item in package if item.isfile() and item.name.removeprefix("./") == "usr/share/doc/" + owner + "/copyright"]
                if len(notices) != 1:
                    raise ValueError("Exact AppImage package copyright member missing")
                copyright_file = folder / "copyright.txt"
                copyright_file.write_bytes(package.extractfile(notices[0]).read())
            manifest["packages"].append({"binaryPackage": owner, "binaryVersion": version, "sourcePackage": source, "sourceVersion": source_version,
                                        "binaryArchive": {**record(root, archive), "url": binary_url}, "sourceArchives": archives,
                                        "copyright": {**record(root, copyright_file), "debMember": notices[0].name},
                                        "file": {"path": "usr/lib/" + filename, "sha256": actual, "size": len(injected[filename]), "debMember": member},
                                        "link": {"path": "usr/lib/" + link, "target": filename, "debMember": link_member}})
        except Exception as error:
            manifest["blockers"].append(filename + ": " + str(error))
        (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    sources = root / "sources"
    sources.mkdir(exist_ok=True)
    for name, (repository, commit) in pins.items():
        archive = sources / (name + "-" + commit + ".tar.gz")
        url = "https://codeload.github.com/" + repository + "/tar.gz/" + commit
        if not archive.exists():
            collector.download(url, archive, None)
        manifest["sources"].append({**record(root, archive), "repository": repository, "commit": commit, "url": url})
        cache = root / "git-cache" / name
        if not cache.exists():
            subprocess.check_call(["git", "init", "--bare", "-q", str(cache)])
        subprocess.check_call(["git", "-C", str(cache), "fetch", "-q", "--depth=1", "https://github.com/" + repository + ".git", commit])
        build = root / "build"
        build.mkdir(exist_ok=True)
        # The same records GitHub's tree API gives, produced from the fetched immutable objects.
        listing = subprocess.check_output(["git", "-C", str(cache), "ls-tree", "-r", "-t", "--full-tree", commit], text=True)
        tree = {"sha": commit, "truncated": False, "tree": []}
        for line in listing.splitlines():
            meta, path = line.split("\t", 1)
            mode, kind, sha = meta.split()
            tree["tree"].append({"path": path, "mode": mode, "type": kind, "sha": sha})
        (build / (name + "-tree.json")).write_text(json.dumps(tree, indent=2) + "\n")
        (build / (name + "-commit.raw")).write_bytes(git_object(cache, commit, "commit"))
        manifest["buildInstructions"].extend([record(root, build / (name + "-tree.json")), record(root, build / (name + "-commit.raw"))])
    for name, (url, filename, sha256) in recipe_sources.items():
        target = sources / filename
        collector.download(url, target, sha256)
        manifest["sources"].append({**record(root, target), "url": url, "recipe": "type2-runtime"})
    alpine = {"repository": aports[0], "commit": aports[1], "objects": [], "files": []}
    for package, (_, _, url) in alpine_packages.items():
        folder = package.replace("/", "-")
        recipe = capture_git_paths(root, "aports", *aports, [package + "/APKBUILD"], root / "build" / "alpine" / folder)
        inputs = apkbuild_inputs(collector.evidence_path(root, recipe["files"][0]["path"]).read_text(), package)
        tarball = sources / "alpine" / folder / inputs[0][1]
        if not tarball.exists() or sha512(tarball) != inputs[0][0]:
            collector.download(url, tarball, None)
        if sha512(tarball) != inputs[0][0]:
            raise ValueError("Alpine source archive differs from its recipe digest: " + inputs[0][1])
        manifest["sources"].append({**record(root, tarball), "url": url, "sha512": inputs[0][0], "recipe": package})
        local = capture_git_paths(root, "aports", *aports, [package + "/" + name for _, name in inputs[1:]], sources / "alpine" / folder)
        alpine["objects"] = sorted({item["path"]: item for item in alpine["objects"] + recipe["objects"] + local["objects"]}.values(), key=lambda item: item["path"])
        alpine["files"].extend(recipe["files"] + local["files"])
    builder = capture_git_paths(root, "electron-builder-binaries", *packaging, root / "build" / "electron-builder-binaries")
    manifest["gitPaths"] = {"aports": alpine, "electron-builder-binaries": builder}
    for proof in manifest["gitPaths"].values():
        manifest["buildInstructions"].extend(proof["objects"])
        for item in proof["files"]:
            kept = {"path": item["path"], "sha256": item["sha256"], "size": item["size"]}
            (manifest["sources"] if item["path"].startswith("sources/") else manifest["buildInstructions"]).append(kept)
    extract_notices(root, manifest)
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps({"packages": len(manifest["packages"]), "sources": len(manifest["sources"]), "notices": len(manifest["licenseFiles"]), "blockers": manifest["blockers"]}, indent=2))
    return 1 if manifest["blockers"] else 0


def validate_package(root, package):
    archive = collector.evidence_path(root, package["binaryArchive"]["path"])
    if collector.digest(archive) != package["binaryArchive"]["sha256"]:
        raise ValueError("AppImage official binary archive changed")
    control = collector.paragraphs(collector.run(["dpkg-deb", "-f", str(archive)]))[0]
    if control["Package"] != package["binaryPackage"] or control["Version"] != package["binaryVersion"] or collector.source_identity(control) != (package["sourcePackage"], package["sourceVersion"]):
        raise ValueError("AppImage exact binary/source identities changed")
    data = collector.deb_data(archive)
    filename = PurePosixPath(package["file"]["path"]).name
    if collector.match_member(data, filename, package["file"]["sha256"]) != package["file"]["debMember"]:
        raise ValueError("AppImage injected library has no exact official package byte proof")
    link = package["link"]
    if link["target"] != filename or link["path"] != "usr/lib/" + libraries[filename][2] or deb_link(data, PurePosixPath(link["path"]).name, filename) != link["debMember"]:
        raise ValueError("AppImage injected library link differs from its official package")
    copyright = package["copyright"]
    if collector.digest(collector.evidence_path(root, copyright["path"])) != copyright["sha256"] or collector.match_member(data, "copyright", copyright["sha256"]) != copyright["debMember"]:
        raise ValueError("AppImage full package notice differs from official package")
    dsc, by_name = None, {}
    for source in package["sourceArchives"]:
        file = collector.evidence_path(root, source["path"])
        if collector.digest(file) != source["sha256"] or file.stat().st_size != source["size"]:
            raise ValueError("AppImage corresponding source input changed")
        by_name[file.name] = source
        if file.suffix == ".dsc":
            dsc = next(record for record in collector.paragraphs(file.read_text()) if "Checksums-Sha256" in record)
    if not dsc or dsc["Source"] != package["sourcePackage"] or dsc["Version"] != package["sourceVersion"]:
        raise ValueError("AppImage source .dsc no longer identifies the exact binary source package")
    for line in dsc["Checksums-Sha256"].splitlines():
        if line.strip():
            sha256, size, name = line.split()
            if name not in by_name or by_name[name]["sha256"] != sha256 or by_name[name]["size"] != int(size):
                raise ValueError("AppImage source .dsc requires a missing or changed input")
    history = root / "history" / hashlib.sha256((package["binaryPackage"] + "=" + package["binaryVersion"]).encode()).hexdigest()[:16]
    published = json.loads((history / "binary-publication.json").read_text())
    if published["binary_package_name"] != package["binaryPackage"] or published["binary_package_version"] != package["binaryVersion"] or published["source_package_name"] != package["sourcePackage"] or published["source_package_version"] != package["sourceVersion"]:
        raise ValueError("AppImage binary/source identity disagrees with its official publication")
    if not published["distro_arch_series_link"].endswith("/" + library_series + "/" + collector.ubuntu_architecture()):
        raise ValueError("AppImage library publication is for another Ubuntu series or architecture")


def check(args):
    root = Path(args.output).resolve()
    manifest = json.loads((root / "manifest.json").read_text())
    if manifest["blockers"]:
        raise ValueError("AppImage source collection has blockers")
    project_toolset()
    archive = collector.evidence_path(root, manifest["toolset"]["path"])
    if manifest["toolset"]["name"] != toolset_name or collector.digest(archive) != toolset_sha:
        raise ValueError("AppImage supplier archive changed")
    runtime_bytes, injected = check_toolset_members(toolset_members(archive))
    runtime = collector.evidence_path(root, manifest["runtime"]["path"])
    if collector.digest(runtime) != manifest["runtime"]["sha256"] or runtime.read_bytes() != runtime_bytes or manifest["runtime"]["version"] != runtime_version:
        raise ValueError("AppImage runtime differs from the official supplier archive")
    check_runtime_bytes(runtime_bytes)
    if sorted(package["file"]["path"] for package in manifest["packages"]) != sorted("usr/lib/" + name for name in libraries):
        raise ValueError("AppImage source evidence misses an injected library")
    for package in manifest["packages"]:
        validate_package(root, package)
        filename = PurePosixPath(package["file"]["path"]).name
        if (package["binaryPackage"], package["binaryVersion"]) != libraries[filename][:2]:
            raise ValueError("AppImage source package version differs from the pinned toolset's actual inputs")
        if hashlib.sha256(injected[filename]).hexdigest() != package["file"]["sha256"] or len(injected[filename]) != package["file"]["size"]:
            raise ValueError("AppImage injected library differs from exact toolset bytes")
    captured = {source["repository"]: source for source in manifest["sources"] if "repository" in source}
    for name, (repository, commit) in pins.items():
        if repository not in captured or captured[repository]["commit"] != commit:
            raise ValueError("AppImage runtime source does not cover its declared commit")
        verify_git_archive(collector.evidence_path(root, captured[repository]["path"]), root / "build" / (name + "-tree.json"), root / "build" / (name + "-commit.raw"), commit)
    for record in manifest["sources"] + manifest["licenseFiles"] + manifest["buildInstructions"]:
        file = collector.evidence_path(root, record["path"])
        if collector.digest(file) != record["sha256"] or file.stat().st_size != record["size"]:
            raise ValueError("AppImage source, build recipe or full notice changed")
    listed = {record["path"] for record in manifest["sources"] + manifest["buildInstructions"]}
    type2 = collector.evidence_path(root, captured[pins["type2-runtime"][0]]["path"])
    recipe = tar_file(type2, "scripts/common/install-dependencies.sh").decode()
    for name, (url, filename, sha256) in recipe_sources.items():
        source = next((item for item in manifest["sources"] if item.get("url") == url), None)
        if not source or "wget " + ("\"" + url + "\"" if name == "squashfuse" else url) not in recipe or sha256 + "  " not in recipe or collector.digest(collector.evidence_path(root, source["path"])) != sha256:
            raise ValueError("AppImage runtime source differs from the archive its recipe pins: " + filename)
    if b"patches/libfuse/mount.c.diff" not in tar_file(type2, "scripts/common/install-dependencies.sh"):
        raise ValueError("AppImage runtime recipe no longer patches its libfuse")
    dockerfile = tar_file(type2, "scripts/docker/Dockerfile").decode()
    makefile = tar_file(type2, "src/runtime/Makefile").decode()
    if not dockerfile.startswith("FROM alpine:3.21\n") or not all(name in dockerfile.split() for name in ["zstd-static", "zlib-static", "musl-dev", "mimalloc-dev"]):
        raise ValueError("AppImage runtime builds on another base or with other static libraries")
    if "LIBS          = -lsquashfuse -lsquashfuse_ll -lzstd -lz -lfuse3 -lmimalloc\n" not in makefile or "-static-pie" not in makefile:
        raise ValueError("AppImage runtime links a different set of libraries")
    alpine = verify_git_paths(root, manifest["gitPaths"]["aports"], *aports)
    for package, (_, _, url) in alpine_packages.items():
        inputs = apkbuild_inputs(alpine[package + "/APKBUILD"].read_text(), package)
        tarball = next((item for item in manifest["sources"] if item.get("recipe") == package), None)
        if not tarball or tarball["url"] != url or PurePosixPath(tarball["path"]).name != inputs[0][1] or sha512(collector.evidence_path(root, tarball["path"])) != inputs[0][0]:
            raise ValueError("Alpine source archive differs from its recipe digest: " + package)
        for digest, name in inputs[1:]:
            file = alpine.get(package + "/" + name)
            if not file or sha512(file) != digest:
                raise ValueError("Alpine recipe input is missing or changed: " + package + "/" + name)
    builder = verify_git_paths(root, manifest["gitPaths"]["electron-builder-binaries"], *packaging[:2])
    if set(builder) != set(packaging[2]) or runtimes[architecture][1] + "  runtime-" + architecture not in builder["packages/appimage/assets/download-runtime.sh"].read_text():
        raise ValueError("Toolset packaging recipe does not pin the recorded runtime")
    for proof in manifest["gitPaths"].values():
        if any(item["path"] not in listed for item in proof["objects"] + proof["files"]):
            raise ValueError("AppImage Git proof file is not part of the source packet")
    print(json.dumps({"packages": len(manifest["packages"]), "sources": len(manifest["sources"]), "notices": len(manifest["licenseFiles"]), "blockers": []}))
    return 0


def verify_git_archive(archive_file, tree_file, commit_file, expected_commit):
    tree = json.loads(tree_file.read_text())
    commit = commit_file.read_bytes()
    commit_digest = hashlib.sha1(b"commit " + str(len(commit)).encode() + b"\0" + commit).hexdigest()
    if tree.get("truncated") or commit_digest != expected_commit:
        raise ValueError("Captured immutable Git commit/tree identity disagrees")
    root_tree = commit.splitlines()[0].decode().removeprefix("tree ")
    directories = {"": root_tree, **{item["path"]: item["sha"] for item in tree["tree"] if item["type"] == "tree"}}
    for directory, expected in directories.items():
        children = [item for item in tree["tree"] if ("" if PurePosixPath(item["path"]).parent == PurePosixPath(".") else str(PurePosixPath(item["path"]).parent)) == directory]
        children.sort(key=lambda item: (PurePosixPath(item["path"]).name + ("/" if item["type"] == "tree" else "")).encode())
        raw_tree = b"".join(item["mode"].lstrip("0").encode() + b" " + PurePosixPath(item["path"]).name.encode() + b"\0" + bytes.fromhex(item["sha"]) for item in children)
        actual = hashlib.sha1(b"tree " + str(len(raw_tree)).encode() + b"\0" + raw_tree).hexdigest()
        if actual != expected:
            raise ValueError("Captured Git tree contents differ from the immutable commit")
    expected = {item["path"]: item["sha"] for item in tree["tree"] if item["type"] == "blob"}
    actual = {}
    with tarfile.open(archive_file) as archive:
        for member in archive:
            if member.isdir():
                continue
            parts = member.name.split("/", 1)
            if len(parts) != 2:
                raise ValueError("Unexpected source archive prefix")
            name = parts[1]
            if member.isfile():
                data = archive.extractfile(member).read()
            elif member.issym():
                data = member.linkname.encode()
            else:
                raise ValueError("Unsupported linked Git archive member")
            if name in actual:
                raise ValueError("Duplicate Git source archive member")
            actual[name] = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
    if actual != expected:
        raise ValueError("Source archive bytes do not match the exact immutable Git tree")


def extract_notices(root, manifest):
    destination = root / "notices"
    destination.mkdir(exist_ok=True)
    archives = manifest["sources"] + [file for package in manifest["packages"] for file in package["sourceArchives"]]
    for source in archives:
        file = collector.evidence_path(root, source["path"])
        if not tarfile.is_tarfile(file):
            continue
        with tarfile.open(file) as archive:
            for member in archive:
                name = PurePosixPath(member.name).name
                # libfuse keeps its LGPL and GPL texts outside the usual names.
                special = any(member.name.endswith("/" + suffix) for suffix in ["src/runtime/runtime.c", "LGPL2.txt", "GPL2.txt"])
                if member.isfile() and (re.fullmatch(r"(?:COPYING|LICEN[CS]E|NOTICE|COPYRIGHT)(?:[._-].*)?", name, re.I) or member.name.removeprefix("./") == "debian/copyright" or special):
                    data = archive.extractfile(member).read()
                    target = destination / (hashlib.sha256(data).hexdigest() + ".txt")
                    target.write_bytes(data)
                    manifest["licenseFiles"].append({**record(root, target), "origin": source["path"], "member": member.name})
    for package in manifest["packages"]:
        manifest["licenseFiles"].append(package["copyright"])
    for name in common_licenses:
        target = destination / (name + ".txt")
        shutil.copyfile("/usr/share/common-licenses/" + name, target)
        manifest["licenseFiles"].append(record(root, target))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True)
    parser.add_argument("--archive", help="A local copy of the pinned toolset archive. Downloaded when omitted.")
    parser.add_argument("--check", action="store_true")
    arguments = parser.parse_args()
    raise SystemExit(check(arguments) if arguments.check else collect(arguments))
