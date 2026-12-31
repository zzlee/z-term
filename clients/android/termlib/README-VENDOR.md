# termlib vendor notes

## Provenance

- Upstream: https://github.com/connectbot/termlib (Apache-2.0, see `LICENSE`)
- Source baseline: upstream tag `0.5.1` (`lib/src/main/java/**`, copied verbatim except
  patches listed in `PATCHES.md`).
- Resources: copied from the `org.connectbot:termlib:0.5.1` AAR (`res/**`, a11y ids +
  localized strings).
- Native library: **built from vendored C++ sources** (`src/main/cpp/**`, upstream tag
  `0.5.1` plus the z-term SGR 2 dim/faint patch — see `PATCHES.md` P2). ABIs
  `arm64-v8a` and `x86_64` via Gradle `externalNativeBuild` (CMake + NDK r27).
  The previous prebuilt `libjni_cb_term.so` from the 0.5.1 AAR has been removed;
  `armeabi-v7a`/`x86` are not built (test device is arm64, x86_64 for emulators).
- C++ sources ARE vendored now (was: not vendored). The dim/faint attribute required
  a native change (upstream libvterm 0.5.1 drops SGR 2 entirely), so the module
  switched to `externalNativeBuild`. Rebuild requires NDK r27 + CMake 3.22.1.

## Why vendored

M1 requires an IME behavior change (standard keyboard mode: normal-text inputType with
no suggestions so the IME's own language switch is the only CN/EN gate). That lives in
`ImeInputView.kt` / `Terminal.kt`, which are internal to the library, hence the fork is
vendor-side rather than a Maven dependency.

## Consumed by

`clients/android/app` via `implementation(project(":termlib"))`.
