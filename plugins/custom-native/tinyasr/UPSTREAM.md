# Vendored TinyASR engine

- Upstream: https://github.com/dkaraush/tinyasr (Apache License 2.0, see LICENSE)
- Pinned commit: `82df8aaa266baacd80f54f80459028dd24e55b31` (2027-01-01)
- Vendored: `src/`, `include/`, `Cargo.toml`, `LICENSE` — unmodified.
  Models, benchmark page and web build are not vendored; language packs are
  downloaded on demand from the official Hugging Face repository
  (TelegramMessenger/TinyASR, pinned revision in bridge/voice-packs.ts).
- Build: `.github/workflows/tinyasr-engine.yml` compiles this crate with
  `--features c-api` for every Android ABI and iOS, links the JNI bridge
  (`../android/src/main/cpp/tinyasr_jni.c`) into `libtinyasr.so` slices
  under `../android/src/main/jniLibs/`, builds `TinyASR.xcframework` under
  `../ios/Frameworks/`, and commits the slices with a source stamp
  (`ENGINE_STAMP`). Until those slices exist, `engineAvailable` is honestly
  false and voice uses the phone recognizer.
- Host proof (2027-01-02): built this crate on Linux, loaded the Bengali
  pack, streamed a real 5.04 s Bengali recording
  ("বরানগর রামকৃষ্ণ মিশন আশ্রম উচ্চ বিদ্যালয়", Wikimedia Commons) in 100 ms
  chunks; partials streamed and the final commit matched the phrase.
- Updating: re-vendor from a newer pinned commit, update this file, re-run
  the workflow. Model pack compatibility follows `tinyasr_version()`.
