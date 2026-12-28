# termlib vendor notes

## Provenance

- Upstream: https://github.com/connectbot/termlib (Apache-2.0, see `LICENSE`)
- Source baseline: upstream tag `0.5.1` (`lib/src/main/java/**`, copied verbatim except
  patches listed in `PATCHES.md`).
- Resources: copied from the `org.connectbot:termlib:0.5.1` AAR (`res/**`, a11y ids +
  localized strings).
- Native library: **upstream prebuilt** `libjni_cb_term.so` from the same 0.5.1 AAR,
  ABIs `arm64-v8a` and `x86_64` (test device is arm64; x86_64 kept for emulators).
  `armeabi-v7a`/`x86` dropped to keep the repo lean; add them back from the AAR if a
  32-bit device is ever targeted.
- C++ sources are NOT vendored: the native side is byte-identical to upstream 0.5.1,
  so no native patches are needed. If a native change is ever required, vendor
  `lib/src/main/cpp` at the same tag and switch this module to `externalNativeBuild`.

## Why vendored

M1 requires an IME behavior change (standard keyboard mode: normal-text inputType with
no suggestions so the IME's own language switch is the only CN/EN gate). That lives in
`ImeInputView.kt` / `Terminal.kt`, which are internal to the library, hence the fork is
vendor-side rather than a Maven dependency.

## Consumed by

`clients/android/app` via `implementation(project(":termlib"))`.
