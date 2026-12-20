import { POSITIONS, type CaptionPosition } from './options';

/**
 * 📍 Position 'auto' and 🔠 Size 'auto': where the captions go and how big
 * they are, decided per video from a few sampled frames.
 *
 * The container does the cheap part (`GET /job/layout`): it pulls a handful of
 * frames, shrinks them to grey and reports, for every row of each frame, how
 * much of the row's centre is edges. Everything that interprets those numbers
 * lives here, in plain functions, so it can be unit-tested without a container.
 *
 * Two questions are answered from one profile:
 *
 * 1. **Does the video already carry captions?** A band of rows that holds a
 *    text-sized run of edges in a good share of the frames is someone else's
 *    burned-in caption. Ours then goes directly above or below it, never over
 *    it, at the same text height (the owner's ask: "اعلى او اسفل منها وليس
 *    فيها، ويكون حجم الخط نفسه").
 * 2. **Otherwise, where is the frame quietest?** A few candidate bands are
 *    scored by how busy the footage is where the caption block would sit, with
 *    a small preference for the usual places so a blank frame still lands on
 *    the bottom.
 */

/** What `GET /job/layout` returns. */
export interface RowProfile {
  /** Rows per frame, after the container's downscale. */
  rows: number;
  /**
   * One array per sampled frame, one number per row: the share of the row's
   * central 80% whose horizontal gradient is past the edge threshold (0..1).
   */
  frames: number[][];
}

/** A caption band found in the source, in fractions of the frame height. */
export interface CaptionBand {
  top: number;
  bottom: number;
  /** Ink height of one line of that text. */
  lineHeight: number;
  /** Share of sampled frames the band carried text in. */
  presence: number;
}

/**
 * The per-video answer. `align` and `marginV` are ASS values in frame pixels
 * and replace the 📍 table's only when the setting is 'auto'; `fontSize`
 * replaces the 🔠 scale's only when that setting is 'auto'.
 */
export interface Layout {
  align: 2 | 8;
  marginV: number;
  fontSize?: number;
  /** For the log: which rule picked it. */
  reason: string;
}

/**
 * A row counts as part of a text line at this edge density over the frame's
 * own background level (its median row)...
 *
 * Measured on a 1080x1920 test video with 64px captions over heavy film
 * grain: the grain alone sits at 0.10–0.15 in every row, the caption's rows
 * at 0.5–0.7. Raw thresholds read the whole grainy frame as text; subtracting
 * the frame's median is what leaves only the caption standing.
 */
const TEXT_ROW_DENSITY = 0.08;
/** ...and the line only counts if its densest row reaches this, over the same level. */
const TEXT_PEAK_DENSITY = 0.18;
/** A text line's ink is between these shares of the frame height. */
const LINE_MIN = 0.012;
const LINE_MAX = 0.08;
/** A row is the source's caption if it is inside a line in this share of frames. */
const PRESENCE_MIN = 0.3;
/** Rows this close to the frame's edge are ignored (letterbox, encoder junk). */
const EDGE_GUARD = 0.02;

/**
 * Visible ink of a line (top of the tallest letter to the bottom of the
 * deepest) as a fraction of the ASS font size that draws it. The measured
 * height is divided by this to get a font size that matches. Measured through
 * the container's own profile on two test videos: a 64px outlined caption
 * read as 12 rows of 456 (ratio 0.79), an 80px one as 14 (0.74). 0.77 lands
 * both within a few percent.
 */
export const INK_TO_FONT = 0.77;

/** Space between the source's captions and ours, as a fraction of our font size. */
const BAND_GAP = 0.6;
/** Line height of our block, as a multiple of the font size. */
const LINE_SPACING = 1.25;
/** Lines our block is planned for: `charLimitFor` keeps most cues to one, some wrap. */
const PLANNED_LINES = 2;
/** Nothing of ours goes closer to the frame edge than this share of its height. */
const SAFE_EDGE = 0.03;

/** Runs of text-like rows in one frame: [startRow, endRow] inclusive. */
function textRuns(densities: number[], rows: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  const guard = Math.ceil(rows * EDGE_GUARD);
  const minLen = Math.max(2, Math.round(rows * LINE_MIN));
  const maxLen = Math.max(minLen + 1, Math.round(rows * LINE_MAX));

  let start = -1;
  let peak = 0;
  const close = (end: number) => {
    const len = end - start + 1;
    if (len >= minLen && len <= maxLen && peak >= TEXT_PEAK_DENSITY) runs.push([start, end]);
    start = -1;
    peak = 0;
  };

  for (let y = guard; y < rows - guard; y++) {
    const d = densities[y] ?? 0;
    if (d >= TEXT_ROW_DENSITY) {
      if (start < 0) start = y;
      peak = Math.max(peak, d);
    } else if (start >= 0) {
      close(y - 1);
    }
  }
  if (start >= 0) close(rows - guard - 1);
  return runs;
}

/** A frame's densities minus its own median row: grain and texture drop to about zero. */
function overBackground(frame: number[]): number[] {
  const base = median(frame);
  return frame.map((d) => Math.max(0, d - base));
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/**
 * The source's own burned-in captions, if it has any.
 *
 * Scene text (a sign, a shirt) moves between frames and a watermark sits in a
 * corner, which the container's centre-only measure leaves out; a caption sits
 * in the same band frame after frame with different words. So a row is kept
 * when it falls inside a text-sized run in at least `PRESENCE_MIN` of the
 * frames, neighbouring rows join into a band (two-line captions included), and
 * the band seen most often wins.
 */
export function findCaptionBand(profile: RowProfile | null | undefined): CaptionBand | null {
  if (!profile || profile.rows < 20 || profile.frames.length < 3) return null;
  const { rows, frames } = profile;

  const hits = new Array<number>(rows).fill(0);
  const runsPerFrame = frames.map((f) => textRuns(overBackground(f), rows));
  for (const runs of runsPerFrame) {
    for (const [a, b] of runs) for (let y = a; y <= b; y++) hits[y]++;
  }

  const need = Math.max(2, Math.ceil(frames.length * PRESENCE_MIN));
  const lineRows = Math.round(rows * LINE_MAX);

  // Group the rows that pass into bands, bridging the gap between two lines
  // of one caption (up to half a line's height).
  const bands: Array<{ a: number; b: number; weight: number }> = [];
  for (let y = 0; y < rows; y++) {
    if (hits[y] < need) continue;
    const last = bands[bands.length - 1];
    if (last && y - last.b <= Math.max(2, Math.round(lineRows / 2))) {
      last.b = y;
      last.weight += hits[y];
    } else {
      bands.push({ a: y, b: y, weight: hits[y] });
    }
  }
  if (bands.length === 0) return null;

  const best = bands.reduce((x, y) => (y.weight > x.weight ? y : x));
  // A "band" taller than three lines is busy footage, not a caption.
  if (best.b - best.a + 1 > lineRows * 3) return null;

  const heights: number[] = [];
  let present = 0;
  for (const runs of runsPerFrame) {
    const inside = runs.filter(([a, b]) => b >= best.a && a <= best.b);
    if (inside.length > 0) present++;
    for (const [a, b] of inside) heights.push(b - a + 1);
  }
  if (heights.length === 0) return null;

  // Widen the band to the runs that made it, so a frame whose caption reached
  // one row further still counts as covered.
  let top = best.a;
  let bottom = best.b;
  for (const runs of runsPerFrame) {
    for (const [a, b] of runs) {
      if (b >= best.a && a <= best.b) {
        top = Math.min(top, a);
        bottom = Math.max(bottom, b);
      }
    }
  }

  return {
    top: top / rows,
    bottom: (bottom + 1) / rows,
    lineHeight: median(heights) / rows,
    presence: present / frames.length,
  };
}

/** Font size, in frame pixels, that draws text as tall as the source's. */
export function matchedFontSize(band: CaptionBand, height: number): number {
  return Math.round((band.lineHeight * height) / INK_TO_FONT);
}

/** Height of our caption block in pixels, planned for `PLANNED_LINES`. */
function blockHeight(fontSize: number): number {
  return Math.round(fontSize * LINE_SPACING * PLANNED_LINES);
}

/**
 * Directly above or directly below the source's caption band.
 *
 * Above is tried first when the band is in the lower half (below it there is
 * usually only the frame edge and the app's own buttons), below first when it
 * is in the upper half. If neither fits inside the frame the side with more
 * room wins and the block is pushed against that edge, which can touch the
 * band but never covers more of it than the frame forces.
 */
export function besideBand(
  band: CaptionBand,
  frame: { width: number; height: number },
  fontSize: number,
): Pick<Layout, 'align' | 'marginV' | 'reason'> {
  const H = frame.height;
  const gap = Math.round(fontSize * BAND_GAP);
  const block = blockHeight(fontSize);
  const safe = Math.round(H * SAFE_EDGE);
  const bandTop = Math.round(band.top * H);
  const bandBottom = Math.round(band.bottom * H);

  const roomAbove = bandTop - gap - safe;
  const roomBelow = H - safe - (bandBottom + gap);

  const above = { align: 2 as const, marginV: H - (bandTop - gap), reason: 'above source captions' };
  const below = { align: 8 as const, marginV: bandBottom + gap, reason: 'below source captions' };

  const lowerHalf = (band.top + band.bottom) / 2 >= 0.5;
  const [first, firstRoom, second, secondRoom] = lowerHalf
    ? [above, roomAbove, below, roomBelow]
    : [below, roomBelow, above, roomAbove];

  if (firstRoom >= block) return first;
  if (secondRoom >= block) return second;

  // Neither side holds a two-line block: take the roomier one, clamped so
  // the block stays inside the frame.
  return roomAbove >= roomBelow
    ? { ...above, marginV: Math.max(above.marginV, safe + block), reason: 'above source captions (tight)' }
    : { ...below, marginV: Math.min(below.marginV, H - safe - block), reason: 'below source captions (tight)' };
}

/**
 * Where a caption block sits for a 📍 position, as the fraction of rows it
 * covers. Mirrors `resolveStyle`: `marginV` is `height * 0.045 * margin`.
 */
function bandOf(position: CaptionPosition, height: number, fontSize: number): { top: number; bottom: number } {
  const place = POSITIONS[position];
  const marginV = height * 0.045 * place.margin;
  const block = blockHeight(fontSize);
  if (place.align >= 7) return { top: marginV / height, bottom: (marginV + block) / height };
  return { top: (height - marginV - block) / height, bottom: (height - marginV) / height };
}

/**
 * Candidates for a frame with no captions of its own, best-first, with the
 * penalty each one carries. Portrait videos are watched in apps that draw
 * their own buttons and text over the bottom fifth, so the lower third leads
 * there; a landscape video plays in a player with nothing over the picture.
 */
function candidates(frame: { width: number; height: number }): Array<[CaptionPosition, number]> {
  const portrait = frame.height > frame.width * 1.1;
  return portrait
    ? [
        ['lowerThird', 0],
        ['aboveBottom', 0.1],
        ['lowerMiddle', 0.15],
        ['bottom', 0.3],
        ['upperThird', 0.35],
      ]
    : [
        ['bottom', 0],
        ['aboveBottom', 0.1],
        ['lowerThird', 0.2],
        ['top', 0.4],
      ];
}

/** The position 'auto' falls back to with no frames to look at. */
export function defaultAutoPosition(frame: { width: number; height: number }): CaptionPosition {
  return candidates(frame)[0][0];
}

/**
 * The quietest candidate band. Busyness is the mean edge density over the
 * rows the block would cover, averaged with the busiest frame so a burst of
 * on-screen text in part of the video still counts against a band.
 */
export function quietestPosition(
  profile: RowProfile | null | undefined,
  frame: { width: number; height: number },
  fontSize: number,
): { position: CaptionPosition; reason: string } {
  const list = candidates(frame);
  if (!profile || profile.frames.length === 0 || profile.rows < 20) {
    return { position: list[0][0], reason: 'default for this shape (no frames)' };
  }

  const { rows, frames } = profile;
  let best = list[0][0];
  let bestScore = Infinity;
  for (const [position, penalty] of list) {
    const band = bandOf(position, frame.height, fontSize);
    const a = Math.max(0, Math.floor(band.top * rows));
    const b = Math.min(rows - 1, Math.ceil(band.bottom * rows));
    if (b <= a) continue;

    const perFrame = frames.map((f) => {
      let sum = 0;
      for (let y = a; y <= b; y++) sum += f[y] ?? 0;
      return sum / (b - a + 1);
    });
    const mean = perFrame.reduce((s, x) => s + x, 0) / perFrame.length;
    const busy = (mean + Math.max(...perFrame)) / 2;
    // The additive term decides between equally blank bands.
    const score = busy * (1 + penalty) + penalty * 0.01;
    if (score < bestScore) {
      bestScore = score;
      best = position;
    }
  }
  return { position: best, reason: `quietest band (${best})` };
}

/** Pixel values for a 📍 table position, the same arithmetic as `resolveStyle`. */
export function placeOf(position: CaptionPosition, height: number): Pick<Layout, 'align' | 'marginV'> {
  const place = POSITIONS[position];
  return { align: place.align >= 7 ? 8 : 2, marginV: Math.round(height * 0.045 * place.margin) };
}
