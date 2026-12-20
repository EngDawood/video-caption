import { foreignCharacters, sanitize, unexpectedCharacters } from './text';
import { FONTS, captionsRtl, type CaptionSettings } from './settings';
import {
  COLOR,
  POSITIONS,
  TEXT_COLORS,
  type BackgroundId,
  type CaptionPosition,
  type CaptionPreset,
  type CaptionSize,
  type TextColorId,
} from './options';
import type { Segment, VideoMeta } from '../types';
import {
  besideBand,
  defaultAutoPosition,
  findCaptionBand,
  matchedFontSize,
  placeOf,
  quietestPosition,
  type Layout,
  type RowProfile,
} from './placement';

/**
 * A video's frame as the caption code sees it: its size, plus — once the
 * container has looked at it — the per-video answer for 🔠/📍 'auto'.
 */
export type Frame = Pick<VideoMeta, 'width' | 'height'> & { layout?: Layout };

/**
 * ASS subtitle generation for hard-burn via libass.
 *
 * The style presets are ported from ffmpeg-webCLI's ffmpeg-caption-styles.js.
 * That project's browser build had to fake this with canvas PNGs because the
 * @ffmpeg/core WASM build ships no fonts for libass — here ffmpeg is real and
 * the fonts are installed in the image, so the ASS goes straight through the
 * `ass` filter.
 */

/** Right-to-left embedding marks: keep digits and Latin words correctly placed
 *  inside an Arabic line. Shaping and bidi themselves are libass + HarfBuzz. */
const RLE = '‫';
const PDF = '‬';

/** Floor for a cue's on-screen time, so a zero-length segment still reads. */
const MIN_CUE_SECONDS = 0.8;

type OutlineWeight = 'none' | 'thin' | 'med' | 'heavy';

interface PresetStyle {
  primary: string;
  /** With BorderStyle 3 this is the box fill, with BorderStyle 1 the outline. */
  outlineColour: string;
  /** Shadow colour under BorderStyle 1. */
  backColour: string;
  /** 1 = outline + shadow, 3 = opaque box behind the text. */
  borderStyle: 1 | 3;
  outline: OutlineWeight;
  shadow: number;
  bold: boolean;
}

const PRESETS: Record<CaptionPreset, PresetStyle> = {
  /** White text, thick black outline, no box. The safe default over any footage. */
  clean: {
    primary: COLOR.white,
    outlineColour: COLOR.black,
    backColour: COLOR.shadow75Black,
    borderStyle: 1,
    outline: 'med',
    shadow: 0,
    bold: false,
  },

  /** Yellow on a solid black box — the short-form/viral look. */
  hormozi: {
    primary: COLOR.hormoziYellow,
    outlineColour: COLOR.black,
    backColour: COLOR.black,
    borderStyle: 3,
    outline: 'none',
    shadow: 0,
    bold: true,
  },

  /** No box, heavy outline and a soft shadow. Least intrusive over video. */
  cinematic: {
    primary: COLOR.white,
    outlineColour: COLOR.black,
    backColour: COLOR.shadow75Black,
    borderStyle: 1,
    outline: 'heavy',
    shadow: 0.75,
    bold: true,
  },

  /** White on a 75%-opaque black box. Maximum readability, busiest look. */
  youtube: {
    primary: COLOR.white,
    outlineColour: COLOR.box75Black,
    backColour: COLOR.black,
    borderStyle: 3,
    outline: 'none',
    shadow: 0,
    bold: false,
  },

  /** Classical Naskh treatment: thin outline plus a drop shadow, no box.
   *  Suits lectures, religious and literary content. */
  naskh: {
    primary: COLOR.white,
    outlineColour: COLOR.black,
    backColour: COLOR.shadow75Black,
    borderStyle: 1,
    outline: 'thin',
    shadow: 0.75,
    bold: false,
  },
};

/**
 * Caption height as a multiple of the medium default.
 *
 * The original five steps keep the numbers they always had, so a stored
 * setting still means what it meant. `smedium` and `mlarge` fill the gaps
 * either side of medium; `lxlarge` fills the gap between large and xlarge;
 * `huge` extends the range past xlarge rather than re-spacing it.
 */
const SIZE_SCALE: Record<Exclude<CaptionSize, 'auto'>, number> = {
  xsmall: 0.55,
  small: 0.7,
  smedium: 0.85,
  medium: 1,
  mlarge: 1.25,
  large: 1.5,
  lxlarge: 1.75,
  xlarge: 2,
  huge: 2.5,
};

/**
 * Absolute bounds on the computed font size, in frame pixels.
 *
 * Wide, because a tight clamp silently collapses the steps into each other:
 * the old floor of 18 made small and medium identical on anything under about
 * 500px tall, and the old ceiling of 120 cut large down to a fifth over medium
 * on a 1080x1920 portrait video — the shape most videos arrive as. The bounds
 * are still here to keep an unusual frame from producing an absurd size, not
 * to shape the scale.
 */
const MIN_FONT_PX = 14;
const MAX_FONT_PX = 240;

/** Outline thickness as a fraction of the font size. */
const OUTLINE_RATIO: Record<OutlineWeight, number> = { none: 0, thin: 0.04, med: 0.08, heavy: 0.13 };

/** Arabic glyphs read smaller than Latin at the same point size. */
const RTL_SIZE_BUMP = 1.15;

/** Side margin as a fraction of frame width, one per edge. */
const MARGIN_H_RATIO = 0.07;

/**
 * 🔠 'auto' with no captions in the video to match: a share of the frame's
 * SHORT side, larger the taller the frame is.
 *
 * Every fixed step scales from the height, which is right for 16:9 and too big
 * for 9:16: a 1080x1920 portrait got an 86px medium (99px in Arabic), so about
 * twenty characters fit across and most cues wrapped. Sizing from the short
 * side keeps landscape exactly where medium always was (1080 * 0.045 = 49px)
 * and brings portrait down to 65px, still a step up from landscape because a
 * portrait video fills a phone held upright and nothing else.
 */
const AUTO_SHORT_SIDE_RATIO = { landscape: 0.045, portrait: 0.06 };

/** 16:9 and 9:16, the two ends `autoFontSize` interpolates between. */
const WIDE = 9 / 16;
const TALL = 16 / 9;

function autoFontSize(frame: Pick<VideoMeta, 'width' | 'height'>, rtl: boolean): number {
  const width = frame.width || 1280;
  const height = frame.height || 720;
  const tallness = clamp((height / width - WIDE) / (TALL - WIDE), 0, 1);
  const ratio =
    AUTO_SHORT_SIDE_RATIO.landscape +
    (AUTO_SHORT_SIDE_RATIO.portrait - AUTO_SHORT_SIDE_RATIO.landscape) * tallness;
  return Math.round(Math.min(width, height) * ratio * (rtl ? RTL_SIZE_BUMP : 1));
}

/**
 * Caption height in frame pixels, for one size step.
 *
 * Pulled out of `buildAss` because 📏 Line length 'auto' has to know it: the
 * number of characters that fit on a line is the usable width divided by the
 * width of a glyph, and a glyph's width comes from here.
 *
 * 🔠 'auto' takes the size measured off the video's own captions when the
 * container found some (`frame.layout.fontSize`) — already in true pixels, so
 * no RTL bump — and the short-side rule otherwise.
 */
export function fontSizeFor(frame: Frame, size: CaptionSize | undefined, rtl: boolean): number {
  if (size === 'auto') {
    return clamp(frame.layout?.fontSize ?? autoFontSize(frame, rtl), MIN_FONT_PX, MAX_FONT_PX);
  }
  const height = frame.height || 720;
  const scale = SIZE_SCALE[size ?? 'medium'] ?? 1;
  return clamp(
    Math.round(height * 0.045 * scale * (rtl ? RTL_SIZE_BUMP : 1)),
    MIN_FONT_PX,
    MAX_FONT_PX,
  );
}

/** Whether a burn should have the container look at frames first. */
export function needsLayout(settings: Pick<CaptionSettings, 'size' | 'position'>): boolean {
  return settings.size === 'auto' || settings.position === 'auto';
}

/**
 * The per-video answer for 🔠/📍 'auto', from the container's row profile.
 *
 * With captions already in the video, size matches theirs and position goes
 * directly above or below them (`besideBand`) — never over. Without, size
 * comes from the frame's shape and position is the quietest candidate band.
 * Either setting left on a fixed value is honoured as it stands: a fixed size
 * is still placed beside the source's captions, at its own height.
 *
 * `profile` null (the container could not look, or was not asked) falls back
 * to the shape-only answer, which is what the 🧾 mockup draws too.
 */
export function layoutFor(
  settings: CaptionSettings,
  meta: Pick<VideoMeta, 'width' | 'height'>,
  segments: { text: string }[],
  profile: RowProfile | null | undefined,
): Frame {
  if (!needsLayout(settings)) return meta;
  const width = meta.width || 1280;
  const height = meta.height || 720;
  const frame = { width, height };
  const rtl = captionsRtl(settings, segments);

  const band = findCaptionBand(profile);
  const matched =
    settings.size === 'auto' && band
      ? clamp(matchedFontSize(band, height), MIN_FONT_PX, MAX_FONT_PX)
      : undefined;
  // What `fontSizeFor` will return for this frame once the layout is attached.
  const fontSize = matched ?? fontSizeFor(meta, settings.size, rtl);

  if (settings.position !== 'auto') {
    // Only the size is ours to decide; the place stays the user's pick.
    const reason = matched ? 'size matched to source captions' : 'size from frame shape';
    return { ...meta, layout: { ...placeOf(settings.position, height), fontSize: matched, reason } };
  }

  if (band) {
    return { ...meta, layout: { ...besideBand(band, frame, fontSize), fontSize: matched } };
  }

  const quiet = quietestPosition(profile, frame, fontSize);
  return { ...meta, layout: { ...placeOf(quiet.position, height), fontSize: matched, reason: quiet.reason } };
}

/**
 * Average glyph advance as a fraction of the font size.
 *
 * An estimate, and deliberately so: the exact answer needs the font's own
 * metrics per character, which only libass inside the container can see. These
 * two numbers are the mean advance over ordinary caption text — Arabic naskh
 * sits narrower than Latin at the same point size, which is also why it gets
 * `RTL_SIZE_BUMP` to begin with.
 */
const ADVANCE_RATIO = { ltr: 0.5, rtl: 0.46 };

/**
 * Bounds on the computed limit.
 *
 * The ceiling is the broadcast norm, not the widest line the frame can hold:
 * a 1920x1080 frame at medium fits about 64 characters across, and a
 * 64-character caption is past what anyone reads comfortably however well it
 * fits. So 'auto' only ever shortens — a landscape video lands on the same 42
 * a person would have picked, and a portrait one drops to what its width can
 * actually carry.
 *
 * The floor is there because the alternative is worse: at 🔠 Extra large on a
 * portrait frame only about eleven characters fit, and a limit that low cuts
 * captions to one word each. Below the floor the line wraps, which is the
 * lesser fault.
 */
const AUTO_CHARS_MIN = 16;
const AUTO_CHARS_MAX = 42;

/**
 * The longest line that stays on ONE line in this frame, at these settings.
 *
 * This is what 📏 Line length 'auto' resolves to. libass wraps a line too wide
 * for the frame rather than clipping it, so the failure a fixed limit produces
 * is silent: 42 characters is the broadcast norm for a 16:9 frame and roughly
 * double what fits across a 9:16 phone video at the same size — which is the
 * shape most videos arrive as, and where every cue quietly became two or three
 * stacked lines. Sizing the limit from the frame instead means one cue is one
 * line, whatever the video and whatever 🔠 Size is set to.
 *
 * What it works out to, for reference: 16:9 at 🔠 Medium stays on 42, 9:16 at
 * Medium drops to 20, and 9:16 at Large to the 16-character floor.
 */
export function charLimitFor(
  settings: CaptionSettings,
  meta: Frame,
  segments: Segment[],
): number {
  if (settings.chars !== 'auto') return Number(settings.chars) || 42;

  const width = meta.width || 1280;
  const rtl = captionsRtl(settings, segments);
  const fontSize = fontSizeFor(meta, settings.size, rtl);
  const usable = width * (1 - 2 * MARGIN_H_RATIO);
  const advance = fontSize * (rtl ? ADVANCE_RATIO.rtl : ADVANCE_RATIO.ltr);

  return clamp(Math.floor(usable / advance), AUTO_CHARS_MIN, AUTO_CHARS_MAX);
}

export interface AssOptions {
  font: string;
  width: number;
  height: number;
  rtl?: boolean;
  preset?: CaptionPreset;
  size?: CaptionSize;
  position?: CaptionPosition;
  /**
   * Only set true for a font with a real bold weight. libass synthesises bold
   * otherwise, which smears Arabic letterforms.
   */
  allowBold?: boolean;
  /** Overrides the preset's text colour. `preset` leaves it as shipped. */
  color?: TextColorId;
  /** Overrides the preset's background treatment. */
  background?: BackgroundId;
  /** The video's answer for 🔠/📍 'auto' — see `layoutFor`. */
  layout?: Layout;
}

/**
 * Which way round a caption's backdrop goes.
 *
 * Every preset ships a black outline, a black box and a black shadow, which is
 * right under the four light text colours and unreadable under the fifth: black
 * text with a black outline is a blob, because the outline fills the counters,
 * and black text on a black box is nothing at all. The text colour is what the
 * user picked, so the backdrop is what flips.
 */
function backdropFor(color: TextColorId | undefined) {
  const dark = color ? !TEXT_COLORS[color]?.light : false;
  return dark
    ? { edge: COLOR.white, box: COLOR.box75White, shade: COLOR.shadow75White }
    : { edge: COLOR.black, box: COLOR.box75Black, shade: COLOR.shadow75Black };
}

/** Apply the per-axis overrides on top of a preset, mirroring the web UI. */
function applyOverrides(base: PresetStyle, opts: AssOptions): PresetStyle {
  const style = { ...base };
  const backdrop = backdropFor(opts.color);

  // 🖍 'Preset default' is the sentinel meaning no colour was chosen, so the
  // preset's own text colour and its backdrop colours stand as shipped —
  // Hormozi's yellow included.
  const chosen = opts.color && opts.color !== 'preset' ? TEXT_COLORS[opts.color] : undefined;
  if (chosen) {
    style.primary = chosen.value;

    // The preset's own treatment needs flipping too: 🎞 Background 'preset'
    // keeps it verbatim, and clean's black outline under black text is as
    // unreadable as the box is.
    if (!chosen.light) {
      style.outlineColour = style.borderStyle === 3 ? backdrop.box : backdrop.edge;
      style.backColour = backdrop.shade;
    }
  }

  switch (opts.background) {
    case 'plain':
      // The one treatment with nothing on the text at all: no box, no
      // outline, no shadow. Readability is the footage's problem, which is
      // exactly what picking it means.
      style.borderStyle = 1;
      style.outline = 'none';
      style.shadow = 0;
      break;
    case 'shadow':
      // Bare text lifted off the footage by a drop shadow alone.
      style.borderStyle = 1;
      style.outline = 'none';
      style.backColour = backdrop.shade;
      style.shadow = 0.75;
      break;
    case 'none':
      style.borderStyle = 1;
      style.outlineColour = backdrop.edge;
      // The preset's outline kept — but a box preset (Hormozi, YouTube)
      // shipped without one, and bare on the footage its text needs one.
      if (style.outline === 'none') style.outline = 'med';
      break;
    case 'thin':
      style.borderStyle = 1;
      style.outlineColour = backdrop.edge;
      style.outline = 'thin';
      break;
    case 'heavy':
      style.borderStyle = 1;
      style.outlineColour = backdrop.edge;
      style.outline = 'heavy';
      break;
    case 'outlineShadow':
      style.borderStyle = 1;
      style.outlineColour = backdrop.edge;
      style.outline = 'med';
      style.backColour = backdrop.shade;
      style.shadow = 0.75;
      break;
    case 'box':
      style.borderStyle = 3;
      style.outlineColour = backdrop.box;
      // A shadow under BorderStyle 3 is a second, offset copy of the box, and
      // two 75% blacks stacked are 94% — which is not a translucent box.
      style.shadow = 0;
      break;
    case 'solid':
      style.borderStyle = 3;
      style.outlineColour = backdrop.edge;
      style.shadow = 0;
      break;
    case 'solidShadow':
      // The shadow the translucent box cannot take: an opaque box stacks
      // over a 75% shadow instead of multiplying into it.
      style.borderStyle = 3;
      style.outlineColour = backdrop.edge;
      style.backColour = backdrop.shade;
      style.shadow = 0.75;
      break;
    default:
      break;
  }

  // libass sizes a BorderStyle-3 box from the Outline value, so a box style
  // with no outline draws no box at all — which is what made 🎨 Hormozi render
  // as bare yellow text and 🎨 YouTube as bare white text, with 🎞 Background
  // powerless to put the box back. Guarded once here rather than in each
  // preset and each branch above.
  if (style.borderStyle === 3 && style.outline === 'none') style.outline = 'med';

  return style;
}

/**
 * Every number the Style line is built from, in frame pixels.
 *
 * Split out of `buildAss` so the 🧾 card's picture (`mockup.ts`) draws from
 * the same sizes, colours and margins the burn does rather than a copy of
 * them that could drift.
 */
export interface ResolvedStyle {
  width: number;
  height: number;
  rtl: boolean;
  fontSize: number;
  /** ASS colours, &HAABBGGRR. */
  primary: string;
  outlineColour: string;
  backColour: string;
  borderStyle: 1 | 3;
  outline: number;
  shadow: number;
  /** ASS numpad alignment. */
  align: number;
  marginH: number;
  marginV: number;
  bold: boolean;
}

export function resolveStyle(opts: AssOptions): ResolvedStyle {
  const width = opts.width || 1280;
  const height = opts.height || 720;
  const rtl = opts.rtl !== false;
  const style = applyOverrides(PRESETS[opts.preset ?? 'clean'] ?? PRESETS.clean, opts);
  const fontSize = fontSizeFor({ width, height, layout: opts.layout }, opts.size, rtl);
  // 📍 'auto' is the video's own answer when the container gave one, and the
  // best guess for the frame's shape when it did not (the 🧾 mockup, or a
  // container that could not look).
  const auto = opts.position === 'auto';
  const placed = auto
    ? (opts.layout ?? { ...placeOf(defaultAutoPosition({ width, height }), height) })
    : undefined;
  const place = POSITIONS[opts.position ?? 'bottom'] ?? POSITIONS.bottom;

  return {
    width,
    height,
    rtl,
    fontSize,
    primary: style.primary,
    outlineColour: style.outlineColour,
    backColour: style.backColour,
    borderStyle: style.borderStyle,
    outline: round2(fontSize * OUTLINE_RATIO[style.outline]),
    shadow: round2(fontSize * 0.035 * style.shadow),
    align: placed ? placed.align : place.align,
    marginH: Math.round(width * MARGIN_H_RATIO),
    marginV: placed ? placed.marginV : Math.round(height * 0.045 * place.margin),
    bold: style.bold && !!opts.allowBold,
  };
}

/**
 * Build an ASS file. Font, size, outline and margins are baked into the Style
 * line, so the `ass` filter needs nothing but `fontsdir`.
 */
export function buildAss(segments: Segment[], opts: AssOptions): string {
  const {
    width,
    height,
    rtl,
    fontSize,
    outline,
    shadow,
    align,
    marginH,
    marginV,
    ...style
  } = resolveStyle(opts);
  const bold = style.bold ? -1 : 0;

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    // Pinning the script resolution to the real frame means every size below
    // is in true pixels rather than ASS's default 384x288 canvas.
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.601',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    [
      `Style: Default,${opts.font},${fontSize}`,
      style.primary,
      COLOR.white,
      style.outlineColour,
      style.backColour,
      `${bold},0,0,0`,
      '100,100,0,0',
      `${style.borderStyle},${outline},${shadow}`,
      `${align},${marginH},${marginH},${marginV}`,
      '1', // Encoding 1 = Unicode; set explicitly so legacy fonts skip ANSI mode.
    ].join(','),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');

  // Logged, not shown: a caption that renders boxes is reported as a
  // screenshot, and this is what turns that into a codepoint in `wrangler
  // tail`. Both halves matter — the first names what was removed, the second
  // what is still not ordinary caption text and may have no glyph either.
  // Both empty means the text is clean and the font is at fault; check it
  // with `/debug/fonts`.
  const raw = segments.map((s) => s.text).join('');
  const stripped = foreignCharacters(raw);
  if (stripped.length > 0) {
    console.warn(`[ass] stripped characters no caption font need draw: ${stripped.join(', ')}`);
  }

  const odd = unexpectedCharacters(sanitize(raw));
  if (odd.length > 0) {
    console.warn(`[ass] unexpected characters left in the caption text: ${odd.join(', ')}`);
  }

  const events = segments
    .filter((s) => s.text.trim())
    .map((s) => {
      const text = escapeAss(s.text);
      const body = rtl ? `${RLE}${text}${PDF}` : text;
      // A cue with no duration never paints — give it a readable minimum.
      const end = Math.max(s.end, s.start + MIN_CUE_SECONDS);
      return `Dialogue: 0,${assTime(s.start)},${assTime(end)},Default,,0,0,0,,${body}`;
    })
    .join('\n');

  return `${header}\n${events}\n`;
}

/**
 * `buildAss` from a chat's or a draft's `CaptionSettings` rather than the raw
 * `AssOptions` it takes — the font-family lookup and the RTL-from-target-lang
 * decision are the same two steps everywhere a burn or a preview needs an ASS
 * file, so both call this instead of repeating them.
 */
export function buildAssForSettings(
  segments: Segment[],
  settings: CaptionSettings,
  meta: Frame,
): string {
  return buildAss(segments, assOptionsFor(settings, meta, segments));
}

/** The `AssOptions` a burn uses for these settings — shared with `mockup.ts`. */
export function assOptionsFor(
  settings: CaptionSettings,
  meta: Frame,
  segments: { text: string }[],
): AssOptions {
  const font = FONTS[settings.font];
  return {
    font: font.family,
    width: meta.width ?? 1280,
    height: meta.height ?? 720,
    rtl: captionsRtl(settings, segments),
    preset: settings.preset,
    size: settings.size,
    position: settings.position,
    color: settings.color,
    background: settings.background,
    allowBold: font.hasBold,
    layout: meta.layout,
  };
}

/** ASS timestamps are H:MM:SS.cc (centiseconds, hours not zero-padded). */
function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const rest = cs % 100;
  return `${h}:${pad(m)}:${pad(s)}.${pad(rest)}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * `{}` open an override block and `\` starts an escape, so strip both before
 * re-introducing our own `\N` line breaks.
 */
function escapeAss(text: string): string {
  // `sanitize` here as well as where the text was produced: this is the one
  // point every burned character passes through, so it also covers cues stored
  // in R2 before that existed and text a user has pasted back by hand.
  return sanitize(text)
    .replace(/\\/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r?\n/g, '\\N')
    .trim();
}
