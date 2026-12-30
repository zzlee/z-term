# termlib local patches (z-term)

Baseline: upstream tag `0.5.1`. Every change below is intentional and minimal;
anything not listed here is byte-identical to upstream.

## P1 — Standard keyboard mode (IME single switch)

**Why:** M1 requires the IME's own CN/EN language switch to be the only gate for
Chinese input. Upstream normal mode advertises
`TYPE_NULL | TYPE_TEXT_VARIATION_PASSWORD | TYPE_TEXT_VARIATION_VISIBLE_PASSWORD |
TYPE_TEXT_FLAG_NO_SUGGESTIONS`, which IMEs (Gboard) lock to an ASCII-only
password-style keyboard; upstream full editor (compose mode) projects composing
text and commits segments with Enter. Neither lets a CJK IME convert text and
commit it verbatim with Enter-as-newline.

**Files & changes:**

1. `src/main/java/org/connectbot/terminal/ImeInputView.kt`
   - New public property `standardKeyboardMode: Boolean` (setter restarts the
     input connection, same as `isComposeModeActive`).
   - `onCreateInputConnection`: new branch when `!isComposeModeActive &&
     standardKeyboardMode`: `inputType = TYPE_CLASS_TEXT | TYPE_TEXT_FLAG_NO_SUGGESTIONS`
     (normal text keyboard, no suggestions/autocorrect). The connection stays
     `fullEditor = false`, so the existing non-full-editor paths apply:
     `commitText` → text straight to terminal, `sendKeyEvent` → keyboard handler
     (Enter = newline), composing stays inside the IME.
2. `src/main/java/org/connectbot/terminal/Terminal.kt`
   - New parameter `standardKeyboardMode: Boolean = false` on the public
     `Terminal` composable and on internal `TerminalWithAccessibility`, threaded
     through the public call site.
   - New `LaunchedEffect(standardKeyboardMode, imeInputView)` syncing the flag to
     `ImeInputView.standardKeyboardMode` (mirrors the existing compose-mode sync).

**Behavior matrix:**

| Mode | inputType | Composing | Enter |
|---|---|---|---|
| upstream normal | NULL+PASSWORD+VISIBLE_PASSWORD+NO_SUGGESTIONS (ASCII-locked) | n/a (locked) | newline |
| **standard (z-term)** | TEXT+NO_SUGGESTIONS | stays in IME, commit verbatim | newline |
| compose (fallback) | TEXT (suggestions on) | projected buffer | commits segment |

Compose mode remains available as a fallback switch (app-side: long-press the
terminal top bar title; setting persistence arrives with M1 item 6).

## Native

No native patches. `jniLibs/*/libjni_cb_term.so` are the unmodified upstream 0.5.1
prebuilt binaries (see README-VENDOR.md).
