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

## Native — P2: SGR 2 dim/faint support (z-term)

**Why:** Upstream libvterm 0.5.1 has no SGR case 2 (dim/faint) in
`vterm_state_setpen()` (pen.c) — SGR 2 falls through to `default` and is
silently dropped. The `VTermPen`/`VTermScreenCellAttrs`/`ScreenPen` bitfields
have no `dim` member, and **neither** native cell-packing path writes a dim
bit:

- `Terminal.cpp` `packCellStyle()` (fixed-record path, used by
  `nativeGetCells(compact=false)` and scrollback restore), and
- `libvterm/src/screen.c` `pack_screen_row()` (compact path, used by
  `vterm_screen_pack_row`/`pack_scrollback` — i.e. the **live screen and
  scrollback** that the renderer actually reads).

Consequence: the packed `flags` word never carries dim, so the Kotlin renderer
always saw non-dim cells and painted everything full-bright — the "codex dim
text is all white on Android" report. Verified by disassembling the prebuilt
0.5.1 `.so`: `vterm_screen_get_cell` masks attributes with `& 0xFDF`, which
clears the would-be dim bit.

**Important:** an earlier attempt (commit 4056319) only added the dim bit to
`packCellStyle()` and verified it via disassembly, but the live screen goes
through `pack_screen_row()` (compact), which was missed — so pure-SGR2 dim
still rendered white on device. The fix below covers **both** packing paths.

**Fix:** vendored `lib/src/main/cpp` at tag 0.5.1 and added a dim attribute
threaded through the whole native stack. The module now builds the native
library from source via `externalNativeBuild` (CMake) instead of shipping the
prebuilt `.so`.

Files & changes (all under `src/main/cpp/`):

1. `libvterm/include/vterm.h`
   - `VTERM_ATTR_DIM` added to the `VTermAttr` enum (after `VTERM_ATTR_BASELINE`).
   - `VTermScreenCellAttrs` gains `unsigned int dim : 1`.
   - `VTermAttrMask` gains `VTERM_ATTR_DIM_MASK = 1 << 12`; `VTERM_ALL_ATTRS_MASK`
     widened to `(1 << 13) - 1`.
2. `libvterm/src/vterm_internal.h` — `struct VTermPen` gains `unsigned int dim:1`.
3. `libvterm/src/screen.c`
   - Internal `ScreenPen` bitfield gains `dim : 1`.
   - `setpenattr()` handles `VTERM_ATTR_DIM`.
   - Scrollback restore (`dst->pen.dim = src->attrs.dim`) and `vterm_screen_get_cell`
     (`cell->attrs` initializer) propagate dim.
   - `attrs_differ()` compares dim so damage tracking catches dim changes.
   - **`pack_screen_row()` (compact path) writes `pen->dim << 19` into
     `header[3]`** — this is the live-screen/scrollback path the renderer reads.
4. `libvterm/src/pen.c`
   - `vterm_state_setpen()`: new `case 2` sets `pen.dim` + fires
     `VTERM_ATTR_DIM`; `case 22` (bold off) also clears dim (ECMA-48: SGR 22
     clears both bold and faint).
   - `vterm_state_resetpen()` / `vterm_state_savepen()` reset/restore dim.
   - `vterm_state_getpen()` emits SGR 2 when dim is set.
   - `vterm_state_get_penattr()` returns `pen.dim` for `VTERM_ATTR_DIM`.
5. `libvterm/src/vterm.c` — `vterm_get_attr_type()` maps `VTERM_ATTR_DIM` to BOOL.
6. `Terminal.cpp`
   - `packCellStyle()` (fixed path) writes dim at **bit 19**
     (`(uint32_t)cell.attrs.dim << 19`).
   - `unpackCell()` reads dim back from bit 19 (round-trip for scrollback restore).

**Wire-format note:** dim lives at **bit 19** of the packed flags word, chosen
to avoid colliding with the existing 2-bit underline field (bits 1-2). The
Kotlin side mirrors this with `CellData.FLAG_DIM = 1 shl 19`. Full flags layout:
bold=bit 0, underline=bits 1-2 (2-bit), italic=bit 3, blink=bit 4, reverse=bit 5,
conceal=bit 6, strike=bit 7, font=bits 8-11, dwl=bit 12, dhl=bits 13-14,
small=bit 15, baseline=bits 16-17, default-bg=bit 18, **dim=bit 19**.

Kotlin decode/encode points updated to match: `PackedCells.get()` and
`Builder.from()` use `CellData.FLAG_DIM`; `Terminal.kt` `isDim` reads
`flags and CellData.FLAG_DIM`; the ASCII fast-path guard
(`drawAscii`) excludes `CellData.FLAG_DIM` so dim cells take the normal
colored-text path instead of the glyph-cache path (which would ignore dim).

**Verification (device, Redmi Note 12 Pro):** self-owned session `d132-i3129`
printed a reference ladder. Pure-SGR2 dim with the **default foreground**
(`ESC[2m`) now renders dark gray on both the normal screen and the alternate
screen with cursor addressing (`ESC[?1049h` + `ESC[H`/`ESC[<row>;<col>H`) —
matching codex's actual write pattern. Truecolor dim and bold/normal references
behave correctly. Shot: `docs/m2-shots/dim_fix_verified_v2.png`.

## Native (historical)

Before P2, `jniLibs/*/libjni_cb_term.so` were the unmodified upstream 0.5.1
prebuilt binaries (see README-VENDOR.md). They have been removed; the library
is now built from the vendored `src/main/cpp` sources above.
