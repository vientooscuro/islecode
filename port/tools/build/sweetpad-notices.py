#!/usr/bin/env python3
"""Regenerate the checked-in SweetPad CLI NOTICE with Python 3.11+, outside normal builds.

After verifying the release attestation, update the commit and hashes below and the pin in port/product.json.
Run this script, review new license files and update the notice hash in fetch-builtin-extensions.
Use --cache DIR on the first run to allow a subsequent --cache DIR --offline --check.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tomllib

HERE = Path(__file__).resolve().parent
NOTICE = HERE / "sweetpad-cli-NOTICE.txt"
VERSION = "0.1.36"
ARCHIVE = "9b07a06a13639ec1367d7f58c2ad1a5abfd04d0630bf673dc2d13535a58ba5c8"
REVISION = "0e0ea1ffa1c3a526dcc48bb8ca980b34e366b3ad"
LOCK = "6877f620828f900141076844a74d62e3ef21ae09d62bd9764990edf7bd9bec52"
GITHUB = "https://raw.githubusercontent.com"
SOURCE = f"{GITHUB}/sweetpad-dev/sweetpad/{REVISION}"
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"

# These .crate archives lack separate license files. The first two carry their source commit in .cargo_vcs_info.
# The Android archive has no git metadata. Its original manifest matches the one at the parent crate's commit.
EXTERNAL = {
    "flatbuffers-25.12.19": ("google/flatbuffers", "7e163021e59cca4f8e1e35a7c828b5c6b7915953", {
        "LICENSE": "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
    }),
    "jni-sys-macros-0.4.1": ("jni-rs/jni-sys", "64d77b7a5f119d7b55b4e2c169a4668067ff59e6", {
        "LICENSE-APACHE": "c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08",
        "LICENSE-MIT": "1d85bd754b04ceec93e98e890edd1fa3c6a22e81bcb32135806beeccefa51cd1",
    }),
    "rustls-platform-verifier-android-0.1.1": ("rustls/rustls-platform-verifier", "1099f161bfc5e3ac7f90aad88b1bf788e72906cb", {
        "LICENSE-APACHE": "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
        "LICENSE-MIT": "1c7cf76689c837a68ed8d704994e52a0f2940c087958f860d17f3186afbdcc0c",
    }),
}
LICENSE = re.compile(r"(?:UNLICENSE|LICEN[CS]E(?:[-_](?:[A-Za-z0-9_-]+|apache-2\.0|Apache-2\.0_WITH_LLVM-exception))?|COPYING|COPYRIGHT(?:-RUST)?|NOTICES?)(?:\.md|\.txt)?", re.I)


def fetch(options, filename, url, digest):
    path = options.cache and options.cache / filename
    cached = path and path.is_file()
    if cached:
        data = path.read_bytes()
    elif options.offline:
        raise SystemExit(f"Missing {filename} in the offline cache")
    else:
        data = subprocess.check_output(["curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https",
                                        "--max-filesize", "64000000", "--max-time", "60", "--retry", "2", url])
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"SHA-256 mismatch for {filename}")
    if path and not cached:
        path.write_bytes(data)
    return data


def dependencies(packages):
    # Cargo uses bare names when unambiguous and "name version" for multiple versions.
    by_id = {f"{p['name']} {p['version']}": p for p in packages}
    for p in packages:
        by_id[p["name"]] = None if p["name"] in by_id else p
    seen = {}
    pending = [f"sweetpad-cli {VERSION}"]
    while pending:
        key = pending.pop()
        p = by_id.get(key)
        if not p:
            raise SystemExit(f"Unknown or ambiguous dependency: {key}")
        label = f"{p['name']}-{p['version']}"
        if label in seen:
            continue
        seen[label] = p
        pending.extend(p.get("dependencies", []))
        if p.get("source") == REGISTRY:
            continue
        if p.get("source") or p["name"] not in {"sweetpad-core", "sweetpad-lib", "sweetpad-cli"} or p["version"] != VERSION:
            raise SystemExit(f"Review non-registry source for {label}")
    return [p for _, p in sorted(seen.items()) if p.get("source")]


def crate(options, package):
    name, version = package["name"], package["version"]
    label = f"{name}-{version}"
    data = fetch(options, label + ".crate", f"https://static.crates.io/crates/{name}/{label}.crate", package["checksum"])
    with tarfile.open(fileobj=BytesIO(data), mode="r:gz") as archive:
        def read(file):
            entry = archive.getmember(f"{label}/{file}")
            if not entry.isfile() or entry.size > 1024 * 1024:
                raise SystemExit(f"Unexpected entry {entry.name}")
            return archive.extractfile(entry).read()

        manifest = tomllib.loads(read("Cargo.toml").decode())["package"]
        if (manifest["name"], manifest["version"]) != (name, version):
            raise SystemExit(f"Wrong package in {label}")
        texts = {}
        for member in archive:
            if not member.isfile():
                continue
            file = member.name.removeprefix(label + "/")
            if LICENSE.fullmatch(Path(file).name) or file in {"assets/CGATS_LICENSE.txt", "LICENSES/Apache-2.0.txt", "LICENSES/MIT.txt"}:
                texts[file] = read(file)
        if label == "r-efi-6.0.0":
            terms, separator, _ = read("AUTHORS").partition(b"\nAUTHORS: (ordered alphabetically)")
            if not separator or b"COPYRIGHT:" not in terms:
                raise SystemExit("Review r-efi notices")
            texts["AUTHORS (license and copyright)"] = terms
        if label in EXTERNAL:
            repo, rev, files = EXTERNAL[label]
            base = f"{GITHUB}/{repo}/{rev}"
            if name == "rustls-platform-verifier-android":
                original = read("Cargo.toml.orig")
                fetch(options, name + "-Cargo.toml", base + "/android-release-support/Cargo.toml", hashlib.sha256(original).hexdigest())
            elif json.loads(read(".cargo_vcs_info.json"))["git"]["sha1"] != rev:
                raise SystemExit(f"Review source commit for {label}")
            for file, digest in files.items():
                texts[file] = fetch(options, name + "-" + file, base + "/" + file, digest)
        if not texts or not manifest.get("license"):
            raise SystemExit(f"Review missing licenses for {label}")
        return f"{name} {version} | {manifest['license']}", texts


def generate(options):
    product = json.loads((HERE.parent.parent / "product.json").read_text(encoding="utf8"))
    pin = next(p["download"] for p in product["portBuiltInExtensions"] if p["name"] == "sweetpad.sweetpad")
    if (pin["version"], pin["sha256"]) != (VERSION, ARCHIVE):
        raise SystemExit("Verify the new SweetPad release and update the source pin before regenerating")
    lock = fetch(options, "sweetpad-Cargo.lock", SOURCE + "/Cargo.lock", LOCK)
    packages = dependencies(tomllib.loads(lock.decode())["package"])
    manifest = fetch(options, "sweetpad-Cargo.toml", SOURCE + "/Cargo.toml",
                     "424cf07dad1022d886ffa022289075687a924c4f2be29684d90b037fddafabfd")
    workspace = tomllib.loads(manifest.decode())["workspace"]["package"]
    if workspace["version"] != VERSION or workspace["license"] != "MIT OR Apache-2.0":
        raise SystemExit("Review SweetPad workspace license")
    project = fetch(options, "sweetpad-LICENSE.md", SOURCE + "/LICENSE.md",
                    "8919f7f8704dac175de27853170b5d9148d01f362836dc4a7ed6045e3dc7d787")
    lines = [
        f"SweetPad CLI {VERSION}", f"Archive SHA-256 {ARCHIVE}", "",
        "Rust dependency notices", "",
        f"Source https://github.com/sweetpad-dev/sweetpad/tree/{REVISION}",
        f"Cargo.lock SHA-256 {LOCK}", "",
        f"The inventory covers all {len(packages)} crates.io packages reachable from sweetpad-cli in this Cargo.lock.",
        "It includes build dependencies and dependencies for other platforms. It does not identify which",
        "code was linked into the distributed executable. Each package lists its Cargo license declaration",
        "and references the texts reproduced below. Identical texts share a number.", "",
        "Archive source https://static.crates.io/crates/{name}/{name}-{version}.crate",
        "The SHA-256 hashes in Cargo.lock identify the archives. Three crates omit license files.",
        "The following repository revisions supply those texts. The Android crate has no commit metadata.",
        "Its original manifest matches android-release-support/Cargo.toml at the revision shown.", "",
        *(f"{label}  https://github.com/{repo}/tree/{rev}" for label, (repo, rev, _) in EXTERNAL.items()), "",
        "Package and version | Cargo license | License and notice files", "",
    ]
    unique = {}

    def reference(data):
        text = "\n".join(s.expandtabs().rstrip() for s in data.decode("utf-8-sig").splitlines()).strip("\n")
        if not text or "\0" in text:
            raise SystemExit("Review unexpected license contents")
        return f"[{unique.setdefault(text, len(unique) + 1):03d}]"

    lines.append(f"sweetpad-cli, sweetpad-core, sweetpad-lib {VERSION} | {workspace['license']} | {reference(project)} LICENSE.md (MIT)")
    with ThreadPoolExecutor(max_workers=4) as workers:
        for label, texts in workers.map(lambda p: crate(options, p), packages):
            lines.append(label + " | " + ", ".join(f"{reference(value)} {file}" for file, value in sorted(texts.items())))
    for text, number in unique.items():
        lines.extend(["", "-" * 72, f"[{number:03d}]", "", text])
    return ("\n".join(lines) + "\n").encode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--check", action="store_true")
    options = parser.parse_args()
    if options.cache:
        options.cache.mkdir(exist_ok=True, parents=True)
    data = generate(options)
    if options.check:
        if NOTICE.read_bytes() != data:
            raise SystemExit(f"Outdated {NOTICE.name}")
    else:
        NOTICE.write_bytes(data)
    print(hashlib.sha256(data).hexdigest(), NOTICE.name)


if __name__ == "__main__":
    main()
