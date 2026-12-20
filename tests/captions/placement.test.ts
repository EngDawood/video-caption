import { describe, expect, it } from 'vitest';
import { INK_TO_FONT, findCaptionBand, quietestPosition, type RowProfile } from '../../src/captions/placement';
import { fontSizeFor, layoutFor, resolveStyle, assOptionsFor } from '../../src/captions/subtitles';
import { decodeSettings, defaults, encodeSettings, type CaptionSettings } from '../../src/captions/settings';
import type { Env } from '../../src/types';

/**
 * Synthetic row profiles in the shape `GET /job/layout` returns: one array per
 * frame, one edge density per row. Offline, no container, no Cloudflare.
 */
const PORTRAIT = { width: 1080, height: 1920 };
const LANDSCAPE = { width: 1920, height: 1080 };

function blank(rows: number, frames = 10, noise = 0.01): number[][] {
  return Array.from({ length: frames }, (_, f) =>
    Array.from({ length: rows }, (_, y) => noise * (((y * 7 + f * 13) % 5) / 4)),
  );
}

/** Paint a text line (ink `height` rows tall from `top`) into frame `f`. */
function line(frame: number[], top: number, height: number, density = 0.55) {
  for (let y = top; y < top + height; y++) {
    // Strokes are densest through the middle of a line, thinner at the ascenders.
    const edge = y === top || y === top + height - 1;
    frame[y] = edge ? 0.2 : density;
  }
}

function settings(patch: Partial<CaptionSettings> = {}): CaptionSettings {
  const base = defaults({} as Env);
  return { ...base, targetLang: 'ar', ...patch };
}

const ARABIC = [{ text: 'مرحبا بكم في هذا الفيديو' }];

describe('findCaptionBand', () => {
  it('finds captions the video already carries, and how tall their text is', () => {
    const rows = 455; // 1080x1920 shrunk to 256 wide
    const frames = blank(rows);
    // A caption line 18 rows tall at 72% down, in 8 of the 10 frames.
    for (let f = 0; f < 8; f++) line(frames[f], 328, 18);

    const band = findCaptionBand({ rows, frames })!;
    expect(band).not.toBeNull();
    expect(band.top).toBeCloseTo(328 / rows, 2);
    expect(band.bottom).toBeCloseTo(346 / rows, 2);
    expect(band.lineHeight).toBeCloseTo(18 / rows, 3);
    expect(band.presence).toBeCloseTo(0.8);
  });

  it('joins a two-line caption into one band', () => {
    const rows = 455;
    const frames = blank(rows);
    for (let f = 0; f < 10; f++) {
      line(frames[f], 320, 16);
      if (f % 2 === 0) line(frames[f], 340, 16);
    }
    const band = findCaptionBand({ rows, frames })!;
    expect(band.top).toBeCloseTo(320 / rows, 2);
    expect(band.bottom).toBeCloseTo(356 / rows, 2);
    expect(band.lineHeight).toBeCloseTo(16 / rows, 3);
  });

  it('ignores text seen in too few frames (a sign the camera passes)', () => {
    const rows = 455;
    const frames = blank(rows);
    line(frames[3], 200, 16);
    line(frames[4], 210, 16);
    expect(findCaptionBand({ rows, frames })).toBeNull();
  });

  it('does not take tall busy footage for a caption', () => {
    const rows = 455;
    const frames = blank(rows);
    for (const f of frames) for (let y = 250; y < 400; y++) f[y] = 0.3;
    expect(findCaptionBand({ rows, frames })).toBeNull();
  });

  it('finds nothing in a clean video or with no profile', () => {
    expect(findCaptionBand({ rows: 455, frames: blank(455) })).toBeNull();
    expect(findCaptionBand(null)).toBeNull();
  });
});

describe('🔠 Size auto', () => {
  it('keeps landscape where medium always was and brings portrait down', () => {
    expect(fontSizeFor(LANDSCAPE, 'auto', false)).toBe(49);
    expect(fontSizeFor(LANDSCAPE, 'medium', false)).toBe(49);
    expect(fontSizeFor(PORTRAIT, 'auto', false)).toBe(65);
    expect(fontSizeFor(PORTRAIT, 'medium', false)).toBe(86);
  });

  it('uses the measured size when the video has captions', () => {
    expect(fontSizeFor({ ...PORTRAIT, layout: { align: 2, marginV: 0, fontSize: 90, reason: '' } }, 'auto', true)).toBe(90);
    // A fixed step ignores it.
    expect(fontSizeFor({ ...PORTRAIT, layout: { align: 2, marginV: 0, fontSize: 90, reason: '' } }, 'small', false)).toBe(60);
  });
});

describe('layoutFor', () => {
  const rows = 455;

  function withCaptionAt(top: number, height = 18): RowProfile {
    const frames = blank(rows);
    for (let f = 0; f < 9; f++) line(frames[f], top, height);
    return { rows, frames };
  }

  it('puts ours directly above captions in the lower half, at their size, never over them', () => {
    const profile = withCaptionAt(328);
    const frame = layoutFor(settings({ size: 'auto', position: 'auto' }), PORTRAIT, ARABIC, profile);
    const layout = frame.layout!;

    const bandTop = Math.round((328 / rows) * 1920);
    const expectedFont = Math.round(((18 / rows) * 1920) / INK_TO_FONT);
    expect(layout.fontSize).toBe(expectedFont);
    expect(layout.align).toBe(2);
    // Our block's bottom edge is above the source band's top.
    expect(1920 - layout.marginV).toBeLessThan(bandTop);
    expect(layout.reason).toMatch(/above/);

    const style = resolveStyle(assOptionsFor(settings({ size: 'auto', position: 'auto' }), frame, ARABIC));
    expect(style.fontSize).toBe(expectedFont);
    expect(style.marginV).toBe(layout.marginV);
  });

  it('puts ours below captions in the upper half', () => {
    const profile = withCaptionAt(60);
    const layout = layoutFor(settings({ size: 'auto', position: 'auto' }), PORTRAIT, ARABIC, profile).layout!;
    const bandBottom = Math.round(((60 + 18) / rows) * 1920);
    expect(layout.align).toBe(8);
    expect(layout.marginV).toBeGreaterThan(bandBottom);
  });

  it('goes below when there is no room above', () => {
    const profile = withCaptionAt(14); // right under the top edge, 3% down
    const layout = layoutFor(settings({ size: 'auto', position: 'auto' }), PORTRAIT, ARABIC, profile).layout!;
    expect(layout.align).toBe(8);
  });

  it('keeps a fixed size but still steps around the source captions', () => {
    const profile = withCaptionAt(328);
    const frame = layoutFor(settings({ size: 'large', position: 'auto' }), PORTRAIT, ARABIC, profile);
    expect(frame.layout!.fontSize).toBeUndefined();
    const style = resolveStyle(assOptionsFor(settings({ size: 'large', position: 'auto' }), frame, ARABIC));
    expect(style.fontSize).toBe(fontSizeFor(PORTRAIT, 'large', true));
    expect(1920 - style.marginV).toBeLessThan(Math.round((328 / rows) * 1920));
  });

  it('keeps a fixed position but matches the size', () => {
    const profile = withCaptionAt(328);
    const s = settings({ size: 'auto', position: 'top' });
    const frame = layoutFor(s, PORTRAIT, ARABIC, profile);
    const style = resolveStyle(assOptionsFor(s, frame, ARABIC));
    expect(style.align).toBe(8);
    expect(style.marginV).toBe(Math.round(1920 * 0.045));
    expect(style.fontSize).toBe(frame.layout!.fontSize);
  });

  it('changes nothing when neither setting is auto', () => {
    const s = settings({ size: 'medium', position: 'bottom' });
    expect(layoutFor(s, PORTRAIT, ARABIC, withCaptionAt(328))).toEqual(PORTRAIT);
  });

  it('without captions, picks the quietest band and avoids a busy bottom', () => {
    const lrows = 144; // 1920x1080 shrunk to 256 wide
    const frames = blank(lrows);
    // Busy footage across the bottom fifth of a landscape frame.
    for (const f of frames) for (let y = 115; y < lrows; y++) f[y] = 0.35;
    const pick = quietestPosition({ rows: lrows, frames }, LANDSCAPE, 49);
    expect(pick.position).not.toBe('bottom');
    expect(pick.position).not.toBe('aboveBottom');
  });

  it('lands on the usual place for the shape when the frame is blank or unseen', () => {
    expect(quietestPosition({ rows: 455, frames: blank(455) }, PORTRAIT, 65).position).toBe('lowerThird');
    expect(quietestPosition({ rows: 144, frames: blank(144) }, LANDSCAPE, 49).position).toBe('bottom');
    expect(quietestPosition(null, PORTRAIT, 65).position).toBe('lowerThird');

    // The mockup has no frames: 📍 auto draws at the shape's default.
    const s = settings({ size: 'auto', position: 'auto' });
    const style = resolveStyle(assOptionsFor(s, PORTRAIT, ARABIC));
    expect(style.align).toBe(2);
    expect(style.marginV).toBe(Math.round(1920 * 0.045 * 4));
  });
});

describe('settings codes', () => {
  it('round-trips auto size and position, and older codes still decode', () => {
    const s = settings({ size: 'auto', position: 'auto' });
    const back = decodeSettings(encodeSettings(s), settings({ size: 'medium', position: 'bottom' }));
    expect(back.size).toBe('auto');
    expect(back.position).toBe('auto');

    const old = settings({ size: 'large', position: 'lowerThird' });
    const decoded = decodeSettings(encodeSettings(old), settings());
    expect(decoded.size).toBe('large');
    expect(decoded.position).toBe('lowerThird');
  });

  it('defaults new chats to auto', () => {
    const d = defaults({} as Env);
    expect(d.size).toBe('auto');
    expect(d.position).toBe('auto');
  });
});
