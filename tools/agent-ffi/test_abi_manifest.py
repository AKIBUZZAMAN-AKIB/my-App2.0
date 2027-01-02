#!/usr/bin/env python3
"""Tests for abi_manifest.py (merge + provenance) and verify_abis.py
--check-manifest (hashes must match the shipped .so files).

Run: python3 -m unittest discover -s tools/agent-ffi -p 'test_*.py'
"""
import hashlib
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import abi_manifest
import verify_abis

PROV = {
    "sourceTree": "a" * 40,
    "commit": "b" * 40,
    "lockfileSha256": "c" * 64,
    "sourceDirty": False,
}
PROV2 = dict(PROV, sourceTree="d" * 40, commit="e" * 40)


class AbiManifestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.jni = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def write_so(self, abi, body=b"fake-so"):
        d = os.path.join(self.jni, abi)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "libnative_agent_ffi.so"), "wb") as fh:
            fh.write(body)

    def read_manifest(self):
        with open(os.path.join(self.jni, "abi-manifest.json")) as fh:
            return json.load(fh)

    def test_partial_build_merges_and_keeps_other_slices(self):
        self.write_so("arm64-v8a", b"arm64-v1")
        self.write_so("x86_64", b"x86-v1")
        abi_manifest.update_manifest(self.jni, ["arm64-v8a", "x86_64"], PROV)
        # Rebuild only arm64 from a newer source: x86_64 entry survives
        # untouched, top-level provenance stops claiming one source.
        self.write_so("arm64-v8a", b"arm64-v2-longer")
        manifest = abi_manifest.update_manifest(self.jni, ["arm64-v8a"], PROV2)
        self.assertEqual(sorted(manifest["abis"]), ["arm64-v8a", "x86_64"])
        self.assertEqual(manifest["abis"]["x86_64"]["sourceTree"], "a" * 40)
        self.assertEqual(manifest["abis"]["arm64-v8a"]["sourceTree"], "d" * 40)
        self.assertIsNone(manifest["sourceTree"])
        self.assertIsNone(manifest["commit"])
        self.assertEqual(manifest["lockfileSha256"], "c" * 64)
        self.assertEqual(
            manifest["abis"]["arm64-v8a"]["sha256"],
            hashlib.sha256(b"arm64-v2-longer").hexdigest(),
        )

    def test_full_build_sets_top_level_provenance(self):
        self.write_so("arm64-v8a")
        manifest = abi_manifest.update_manifest(self.jni, ["arm64-v8a"], PROV)
        self.assertEqual(manifest["sourceTree"], "a" * 40)
        self.assertEqual(manifest["commit"], "b" * 40)
        self.assertEqual(manifest["lockfileSha256"], "c" * 64)
        self.assertEqual(self.read_manifest(), manifest)

    def test_check_manifest_accepts_truthful_manifest(self):
        self.write_so("arm64-v8a")
        abi_manifest.update_manifest(self.jni, ["arm64-v8a"], PROV)
        errors, warnings = verify_abis.check_manifests(
            [self.jni], ["libnative_agent_ffi.so"], ["arm64-v8a"]
        )
        self.assertEqual(errors, [])
        self.assertEqual(warnings, [])

    def test_check_manifest_catches_hash_and_size_drift(self):
        self.write_so("arm64-v8a", b"original")
        abi_manifest.update_manifest(self.jni, ["arm64-v8a"], PROV)
        self.write_so("arm64-v8a", b"tampered!")
        errors, _ = verify_abis.check_manifests([self.jni], ["libnative_agent_ffi.so"])
        self.assertTrue(any("sha256" in e for e in errors), errors)

    def test_check_manifest_catches_unlisted_and_missing_slices(self):
        self.write_so("arm64-v8a")
        self.write_so("x86_64")
        abi_manifest.update_manifest(self.jni, ["arm64-v8a"], PROV)
        errors, _ = verify_abis.check_manifests([self.jni], ["libnative_agent_ffi.so"])
        self.assertTrue(any("x86_64" in e and "not in the manifest" in e for e in errors), errors)
        os.remove(os.path.join(self.jni, "arm64-v8a", "libnative_agent_ffi.so"))
        errors, _ = verify_abis.check_manifests([self.jni], ["libnative_agent_ffi.so"])
        self.assertTrue(any("arm64-v8a" in e and "missing" in e for e in errors), errors)

    def test_legacy_manifest_warns_but_required_provenance_fails(self):
        self.write_so("arm64-v8a", b"legacy")
        legacy = {
            "generatedAt": "2026-12-19T19:48:05Z",
            "abis": {
                "arm64-v8a": {
                    "sha256": hashlib.sha256(b"legacy").hexdigest(),
                    "bytes": 6,
                }
            },
        }
        with open(os.path.join(self.jni, "abi-manifest.json"), "w") as fh:
            json.dump(legacy, fh)
        errors, warnings = verify_abis.check_manifests(
            [self.jni], ["libnative_agent_ffi.so"]
        )
        self.assertEqual(errors, [])
        self.assertEqual(len(warnings), 1)
        errors, _ = verify_abis.check_manifests(
            [self.jni], ["libnative_agent_ffi.so"], ["arm64-v8a"]
        )
        self.assertTrue(any("provenance incomplete" in e for e in errors), errors)


if __name__ == "__main__":
    unittest.main()
