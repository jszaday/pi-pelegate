// Terminal-cell text measuring for the status widgets.
//
// The ui/ layer may import pi types only, so pi-tui's `visibleWidth` and `truncateToWidth` (which
// herdsman's presentation code calls) are re-implemented here for the characters the widgets show.
// Simplified against pi-tui: tabs, regional-indicator pairs and Indic/Thai spacing marks are not
// special-cased. Escape sequences (CSI, OSC) are zero-width, combining marks are zero-width, and
// East Asian wide characters and emoji presentation characters take two cells.

/* oxlint-disable no-control-regex -- terminal escape and control-character handling is the point of this file */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Terminal escape sequences: CSI (ESC [ ... final) and OSC (ESC ] ... BEL or ESC \).
const ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gy;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]+$/u;
const WIDE = /^[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯！-｠￠-￦\u{20000}-\u{3fffd}]|^\p{Emoji_Presentation}/u;
const WIDE_CELLS = 2; // pelegate-protocol: terminal cells taken by a wide character

function clusterWidth(segment: string): number {
  if (ZERO_WIDTH.test(segment)) return 0;
  return WIDE.test(segment) ? WIDE_CELLS : 1;
}

/** Splits a string into escape sequences (zero width) and printable grapheme clusters. */
function* pieces(text: string): Generator<{ text: string; width: number }> {
  let index = 0;
  let plainStart = 0;
  const flush = function* (end: number) {
    if (end <= plainStart) return;
    for (const { segment } of graphemes.segment(text.slice(plainStart, end)))
      yield { text: segment, width: clusterWidth(segment) };
  };
  while (index < text.length) {
    if (text[index] === "\x1b") {
      ESCAPE.lastIndex = index;
      const match = ESCAPE.exec(text);
      if (match) {
        yield* flush(index);
        yield { text: match[0], width: 0 };
        index += match[0].length;
        plainStart = index;
        continue;
      }
    }
    index++;
  }
  yield* flush(text.length);
}

/**
 * Code units that take exactly one cell, join no neighbour and start no escape sequence: printable
 * ASCII, Latin-1 without the soft hyphen, general punctuation up to the line separator, arrows, box
 * drawing, geometric shapes below the emoji-presentation squares, and braille (the spinner).
 * A test checks every one against the grapheme path.
 */
const ONE_CELL_TEXT =
  /^[ -~\u00a0-\u00ac\u00ae-\u00ff\u2010-\u2027\u2190-\u21ff\u2500-\u257f\u25a0-\u25fc\u2800-\u28ff]*$/;

/** Terminal columns the text occupies; escape sequences count as zero. */
export function visibleWidth(text: string): number {
  // Almost every string the widgets measure is plain text: its width is its length, with no segmenter.
  return ONE_CELL_TEXT.test(text) ? text.length : graphemeWidth(text);
}

/** The general path: walks every grapheme cluster, `visibleWidth`'s reference for the fast path. */
export function graphemeWidth(text: string): number {
  let width = 0;
  for (const piece of pieces(text)) width += piece.width;
  return width;
}

const RESET = "\x1b[0m";

/** The longest prefix of `text` within `target` columns; escape sequences count only if text follows them. */
function clip(text: string, target: number): string {
  let kept = 0;
  let result = "";
  let pending = "";
  for (const piece of pieces(text)) {
    if (piece.width === 0 && piece.text.startsWith("\x1b")) {
      pending += piece.text;
      continue;
    }
    if (kept + piece.width > target) break;
    result += pending + piece.text;
    pending = "";
    kept += piece.width;
  }
  return result;
}

/** Closes any open styling with a reset, as pi-tui does, then adds the ellipsis and a reset. */
const finish = (prefix: string, ellipsis: string) =>
  `${prefix}${RESET}${ellipsis}${ellipsis ? RESET : ""}`;

/**
 * Cuts the text to at most `maxWidth` columns, appending `ellipsis` when it was cut. A cut is never
 * inside a cluster. Like pi-tui, a cut line is closed with a style reset before the ellipsis (OSC 8
 * hyperlink closing is not handled: the widgets emit none).
 */
export function truncateToWidth(text: string, maxWidth: number, ellipsis = "..."): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    const clipped = clip(ellipsis, maxWidth);
    return clipped ? finish("", clipped) : "";
  }
  return finish(clip(text, maxWidth - ellipsisWidth), ellipsis);
}
