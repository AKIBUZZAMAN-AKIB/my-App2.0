#!/usr/bin/env python3
"""Write/merge abi-manifest.json for the shipped Android .so slices.

Provenance: every slice entry records the crate source tree, the commit and
the Cargo.lock hash it was built from, so a manifest can be checked against
the binaries (verify_abis.py --check-manifest) and against the source
(ffi-source-stamp.sh) instead of trusting generatedAt. A partial build
(--abis "arm64-v8a") merges into the existing manifest: slices it did not
rebuild keep their old entry, provenance included, rather than vanishing.
Top-level sourceTree/commit/lockfileSha256 are only set when every slice
agrees; a mixed manifest says null there and the per-ABI entries rule.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import subprocess
import sys

KNOWN_ABIS = ["arm64-v8a", "armeabi-v7a", "armeabi", "x86_64", "x86", "riscv64"]
PROVENANCE_FIELDS = ("sourceTree", "commit", "lockfileSha256")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _git(repo: str, *args: str) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "-C", repo, *args], text=True, stderr=subprocess.DEVNULL
        ).strip()
        return out or None
    except Exception:
        return None


def provenance(repo_root: str, crate_dir: str) -> dict:
    """Which source this build is from. Values are None when unknowable
    (crate outside the repo, no lockfile) — never guessed."""
    commit = _git(repo_root, "rev-parse", "HEAD")
    source_tree = None
    dirty = None
    try:
        rel = os.path.relpath(os.path.abspath(crate_dir), os.path.abspath(repo_root))
    except ValueError:
        rel = ".."
    if not rel.startswith(".."):
        rel_posix = rel.replace(os.sep, "/")
        source_tree = _git(repo_root, "rev-parse", f"HEAD:{rel_posix}")
        try:
            raw = subprocess.check_output(
                ["git", "-C", repo_root, "status", "--porcelain", "--", rel_posix],
                text=True, stderr=subprocess.DEVNULL,
            )
            dirty = bool(raw.strip())
        except Exception:
            dirty = None
    lockfile = os.path.join(crate_dir, "Cargo.lock")
    return {
        "sourceTree": source_tree,
        "commit": commit,
        "lockfileSha256": sha256_file(lockfile) if os.path.isfile(lockfile) else None,
        "sourceDirty": dirty,
    }


def _tool_version(name: str) -> str | None:
    try:
        return subprocess.check_output(
            [name, "--version"], text=True, stderr=subprocess.DEVNULL
        ).strip() or None
    except Exception:
        return None


def update_manifest(
    jni_dir: str,
    built_abis: list[str],
    prov: dict,
    so_name: str = "libnative_agent_ffi.so",
    now: str | None = None,
) -> dict:
    path = os.path.join(jni_dir, "abi-manifest.json")
    manifest: dict = {}
    if os.path.isfile(path):
        try:
            with open(path) as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                manifest = loaded
        except (OSError, ValueError):
            manifest = {}
    abis: dict = manifest.get("abis") if isinstance(manifest.get("abis"), dict) else {}
    stamp = now or datetime.datetime.now(datetime.timezone.utc).replace(
        microsecond=0
    ).isoformat().replace("+00:00", "Z")
    for abi in built_abis:
        so = os.path.join(jni_dir, abi, so_name)
        if not os.path.isfile(so):
            continue
        abis[abi] = {
            "sha256": sha256_file(so),
            "bytes": os.path.getsize(so),
            "sourceTree": prov.get("sourceTree"),
            "commit": prov.get("commit"),
            "lockfileSha256": prov.get("lockfileSha256"),
            "sourceDirty": prov.get("sourceDirty"),
            "builtAt": stamp,
        }
    manifest["generatedAt"] = stamp
    manifest.setdefault(
        "crate",
        "native-agent-ffi (UniFFI, Kotlin bindings in android/src/main/java/uniffi/)",
    )
    manifest["cargo"] = _tool_version("cargo") or manifest.get("cargo")
    manifest["rustc"] = _tool_version("rustc") or manifest.get("rustc")
    manifest["ndk"] = os.environ.get("ANDROID_NDK_HOME") or manifest.get("ndk")
    manifest["abis"] = {
        abi: abis[abi]
        for abi in sorted(abis, key=lambda a: (KNOWN_ABIS.index(a) if a in KNOWN_ABIS else 99, a))
    }
    # Top-level provenance only when every slice was built from the same
    # source; otherwise it would claim more than a partial build knows.
    for field in PROVENANCE_FIELDS:
        values = {entry.get(field) for entry in manifest["abis"].values()}
        manifest[field] = values.pop() if len(values) == 1 else None
    with open(path, "w") as fh:
        json.dump(manifest, fh, indent=2)
        fh.write("\n")
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--jni-dir", required=True)
    ap.add_argument("--crate-dir", required=True)
    ap.add_argument("--repo-root", required=True)
    ap.add_argument("--so-name", default="libnative_agent_ffi.so")
    ap.add_argument("--abis", nargs="+", required=True)
    args = ap.parse_args()
    prov = provenance(args.repo_root, args.crate_dir)
    manifest = update_manifest(args.jni_dir, args.abis, prov, args.so_name)
    print(
        f"  ok  manifest → {os.path.join(args.jni_dir, 'abi-manifest.json')} "
        f"({len(manifest['abis'])} ABI slices, sourceTree={prov['sourceTree']}, "
        f"commit={prov['commit']}, lockfileSha256={prov['lockfileSha256']})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
