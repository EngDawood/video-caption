import { describe, expect, it } from 'vitest';
import { captionOf, originalCaptionOf } from '../../src/pipeline/describe';

describe('originalCaptionOf', () => {
  it('keeps hashtags, links and line breaks, drops only the HTML', () => {
    const raw = 'Big night in Riyadh &amp; Jeddah<br>See more: https://example.com/x\n\n\n#Riyadh #Football';
    expect(originalCaptionOf(raw)).toBe('Big night in Riyadh & Jeddah\nSee more: https://example.com/x\n\n#Riyadh #Football');
  });

  it('is null when there is no description', () => {
    expect(originalCaptionOf(undefined)).toBeNull();
    expect(originalCaptionOf('  <br> ')).toBeNull();
  });

  it('caps a long description', () => {
    const text = originalCaptionOf('a'.repeat(2000))!;
    expect(text.length).toBeLessThanOrEqual(902);
    expect(text.endsWith(' …')).toBe(true);
  });

  it('leaves the post writer\'s reading of the caption as it was', () => {
    expect(captionOf('Big night in Riyadh &amp; Jeddah today https://x.y #Riyadh #Football')).toBe(
      'Big night in Riyadh & Jeddah today',
    );
  });
});
