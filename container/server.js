'use strict';

/**
 * Minimal ffmpeg job service.
 *
 * One container instance handles one job at a time — the Worker routes with
 * getByName(jobId), so every request for a given job lands on this instance and
 * can rely on files left on local disk by the previous call.
 *
 *   POST   /job/video?audio=skip  raw video bytes -> { duration, width, height, hasAudio }
 *   GET    /job/audio?start=&dur=&lead=   -> mp3 slice of the extracted audio
 *   PUT    /job/subs    ASS text          -> { ok: true }
 *   POST   /job/burn                      -> burned-in mp4 bytes
 *   GET    /job/preview?at=              -> one burned-in jpeg frame near `at` seconds
 *   GET    /job/layout?n=                -> per-row edge density of n sampled frames
 *   DELETE /job                           -> { ok: true }
 *   GET    /health                        -> { ok, ffmpeg, subtitlesFilter }
 *   GET    /fonts                         -> font families libass can resolve
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const PORT = Number(process.env.PORT || 8080);
const JOBS_DIR = process.env.JOBS_DIR || '/tmp/jobs';
const FONTS_DIR = process.env.FONTS_DIR || '/usr/share/fonts/custom';

/**
 * `shaping=complex` is not cosmetic. It is what keeps Arabic legible.
 *
 * libass ships two shapers. The complex one hands the run to HarfBuzz, which
 * applies the font's own GSUB rules to the canonical letters. The simple one
 * calls FriBidi's `fribidi_shape` with the Arabic flags, which rewrites every
 * letter into its Arabic Presentation Form *before* the glyph lookup, and
 * writes U+FEFF (FriBidi's FRIBIDI_CHAR_FILL) into the slot the lam-alef
 * ligature consumes. Almost no Arabic font ships that deprecated block whole:
 * Al Jazeera has 125 of the 144 Presentation Forms-B codepoints, Cairo 89, and
 * of everything bundled here only Noto Naskh and Dubai have U+FEFF at all. So
 * under simple shaping each missing form is drawn as .notdef, which is a box
 * inside the word and one before every لا, from text that is clean canonical
 * Arabic all the way to the filter.
 *
 * Hence the `ass` filter rather than `subtitles`: same libass renderer over the
 * same file, but ffmpeg declares `shaping` only in `ass_options`, never in
 * `subtitles_options` (libavfilter/vf_subtitles.c), so `ass` is the only place
 * the engine can be named instead of assumed. `fontsdir` is shared by both.
 * Whether libass can honour it is a build question — see `shaping` in /health.
 */
const SUBTITLES_FILTER = `ass=subs.ass:fontsdir=${FONTS_DIR}:shaping=complex`;

/**
 * `subtitles` is always compiled in; `ass` is a separate build flag. If an
 * image ever turns up without it, a shaping bug beats a dead bot, so a burn
 * falls back instead of failing.
 */
const SUBTITLES_FILTER_FALLBACK = `subtitles=subs.ass:fontsdir=${FONTS_DIR}`;

/** How ffmpeg rejects a filtergraph. A real encode failure says none of this. */
const FILTER_UNAVAILABLE =
  /No such filter|Error initializing filter|Option '[^']+' not found|Unable to parse option|Error applying options to the filter/i;

/**
 * Run an ffmpeg command whose filtergraph burns the subtitles, retrying once
 * with the fallback filter if — and only if — ffmpeg rejected the filtergraph
 * itself. That happens before a frame is decoded, so the retry costs no
 * encoding time, and any other failure is rethrown untouched.
 */
async function ffmpegWithSubtitles(build) {
  try {
    return await ffmpeg(build(SUBTITLES_FILTER));
  } catch (err) {
    if (!FILTER_UNAVAILABLE.test(err.detail || '')) throw err;
    console.warn(`[ffmpeg] "${SUBTITLES_FILTER}" rejected, falling back to "${SUBTITLES_FILTER_FALLBACK}"`);
    console.warn(err.detail);
    return ffmpeg(build(SUBTITLES_FILTER_FALLBACK));
  }
}

const WORK = path.join(JOBS_DIR, 'current');
const INPUT = path.join(WORK, 'input.bin');
const AUDIO = path.join(WORK, 'audio.mp3');
const SUBS = path.join(WORK, 'subs.ass');
const OUTPUT = path.join(WORK, 'output.mp4');

// --- process helpers -------------------------------------------------------

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd || WORK });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > 1_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      // ffmpeg is chatty; only the tail is useful for diagnosing a failure.
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function ffmpeg(args) {
  const res = await run('ffmpeg', ['-hide_banner', '-loglevel', 'warning', '-y', ...args]);
  if (res.code !== 0) {
    const err = new Error(`ffmpeg exited ${res.code}`);
    err.detail = res.stderr.split('\n').slice(-25).join('\n');
    throw err;
  }
  return res;
}

async function probe(file) {
  const res = await run('ffprobe', [
    '-hide_banner',
    '-loglevel', 'error',
    '-show_format',
    '-show_streams',
    '-print_format', 'json',
    file,
  ]);
  if (res.code !== 0) {
    const err = new Error('ffprobe failed');
    err.detail = res.stderr.split('\n').slice(-15).join('\n');
    throw err;
  }
  return JSON.parse(res.stdout);
}

// --- http helpers ----------------------------------------------------------

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function receiveToFile(req, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await pipeline(req, fs.createWriteStream(dest));
  const { size } = await fsp.stat(dest);
  return size;
}

async function readText(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function sendFile(res, file, contentType) {
  const { size } = await fsp.stat(file);
  res.writeHead(200, { 'content-type': contentType, 'content-length': size });
  await pipeline(fs.createReadStream(file), res);
}

async function resetWorkdir() {
  await fsp.rm(WORK, { recursive: true, force: true });
  await fsp.mkdir(WORK, { recursive: true });
}

// --- handlers --------------------------------------------------------------

/** Accept the source video, extract a whisper-friendly audio track, report metadata. */
async function handleVideo(req, res, url) {
  await resetWorkdir();
  const size = await receiveToFile(req, INPUT);
  if (size === 0) return json(res, 400, { error: 'empty body' });

  const meta = await probe(INPUT);
  const video = (meta.streams || []).find((s) => s.codec_type === 'video');
  const audio = (meta.streams || []).find((s) => s.codec_type === 'audio');
  const duration = Number(meta.format?.duration || video?.duration || 0);

  // A re-burn already has its transcript, so the audio pass would be pure
  // waste — and an audio-less source that got this far must not be rejected
  // on a second visit for a track nothing is going to read.
  if (url.searchParams.get('audio') === 'skip') {
    return json(res, 200, {
      bytes: size,
      duration,
      width: video ? Number(video.width) : null,
      height: video ? Number(video.height) : null,
      hasAudio: Boolean(audio),
      audioBytes: 0,
    });
  }

  if (!audio) {
    return json(res, 422, { error: 'no_audio_track', duration, bytes: size });
  }

  // 16 kHz mono mp3 — small enough to ship to a speech model, plenty for speech.
  await ffmpeg([
    '-i', INPUT,
    '-vn',
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'libmp3lame',
    '-b:a', '64k',
    AUDIO,
  ]);

  const audioSize = (await fsp.stat(AUDIO)).size;
  json(res, 200, {
    bytes: size,
    duration,
    width: video ? Number(video.width) : null,
    height: video ? Number(video.height) : null,
    hasAudio: true,
    audioBytes: audioSize,
  });
}

/**
 * Return a slice of the extracted audio so long videos can be transcribed in
 * chunks.
 *
 * `lead` prepends that many seconds of silence. Whisper reliably swallows the
 * opening words when speech starts on the very first sample — "learn to speak
 * in cadence" came back as "to speak in cadence" — and it does the same at the
 * head of every chunk. Silence, not the audio before `start`, because real
 * lead-in would transcribe words the previous chunk already returned and there
 * is nothing downstream to de-duplicate them. The worker subtracts `lead` from
 * the timestamps it gets back.
 */
async function handleAudio(res, url) {
  if (!fs.existsSync(AUDIO)) return json(res, 409, { error: 'no_audio_extracted' });

  const start = Number(url.searchParams.get('start') || 0);
  const dur = Number(url.searchParams.get('dur') || 0);
  const lead = Math.max(0, Number(url.searchParams.get('lead') || 0));

  if (!start && !dur && !lead) return sendFile(res, AUDIO, 'audio/mpeg');

  const chunk = path.join(WORK, `chunk-${start}-${dur}-${lead}.mp3`);
  await ffmpeg([
    '-ss', String(start),
    ...(dur > 0 ? ['-t', String(dur)] : []),
    '-i', AUDIO,
    // Padding is a filter, so this leg has to re-encode; matched to the
    // settings handleVideo extracted with so the chunk stays whisper-shaped.
    ...(lead > 0
      ? ['-af', `adelay=${Math.round(lead * 1000)}:all=1`, '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k']
      : ['-c', 'copy']),
    chunk,
  ]);
  await sendFile(res, chunk, 'audio/mpeg');
  await fsp.rm(chunk, { force: true });
}

/** Store the ASS subtitle file next to the video (relative path keeps filter escaping simple). */
async function handleSubs(req, res) {
  const text = await readText(req);
  if (!text.trim()) return json(res, 400, { error: 'empty subtitles' });
  await fsp.mkdir(WORK, { recursive: true });
  await fsp.writeFile(SUBS, text, 'utf8');
  json(res, 200, { ok: true, bytes: Buffer.byteLength(text) });
}

/** Hardsub the stored ASS onto the stored video. */
async function handleBurn(res, url) {
  if (!fs.existsSync(INPUT)) return json(res, 409, { error: 'no_video' });
  if (!fs.existsSync(SUBS)) return json(res, 409, { error: 'no_subtitles' });

  const crf = url.searchParams.get('crf') || '23';
  const preset = url.searchParams.get('preset') || 'veryfast';

  // cwd is WORK, so the filter can reference `subs.ass` by bare name — no
  // Windows-style colon/backslash escaping headaches inside the filtergraph.
  await ffmpegWithSubtitles((filter) => [
    '-i', 'input.bin',
    '-vf', filter,
    '-c:v', 'libx264',
    '-preset', preset,
    '-crf', crf,
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    'output.mp4',
  ]);

  await sendFile(res, OUTPUT, 'video/mp4');
}

/**
 * One frame, with the stored subtitles burned onto it — a cheap way to see
 * how a caption will actually look before paying for a full encode.
 *
 * `-ss` goes after `-i` (output seeking) rather than before it: decoding from
 * the start keeps the frame's real presentation timestamp, which is what the
 * `subtitles` filter uses to pick which cue is active. Input-side seeking can
 * shift that timestamp, and the wrong cue — or none — would render. Slower,
 * but a single frame near the start of a video is not where that cost shows.
 */
async function handlePreview(res, url) {
  if (!fs.existsSync(INPUT)) return json(res, 409, { error: 'no_video' });
  if (!fs.existsSync(SUBS)) return json(res, 409, { error: 'no_subtitles' });

  const at = Math.max(0, Number(url.searchParams.get('at') || 0));
  const preview = path.join(WORK, 'preview.jpg');

  await ffmpegWithSubtitles((filter) => [
    '-i', 'input.bin',
    '-ss', String(at),
    '-an',
    '-vf', filter,
    '-frames:v', '1',
    '-q:v', '3',
    preview,
  ]);

  await sendFile(res, preview, 'image/jpeg');
  await fsp.rm(preview, { force: true });
}

/**
 * Width the layout frames are shrunk to. Enough to resolve a caption line on
 * a 1080-wide portrait video (about ten rows at 256x455), small enough that a
 * frame is a few hundred kilobytes of grey and the whole pass takes about a
 * second.
 */
const LAYOUT_WIDTH = 256;
/** A horizontal step in grey level past this is an edge. Text with an outline clears it easily. */
const LAYOUT_EDGE = 28;
const LAYOUT_MAX_FRAMES = 16;

/**
 * Measure where the picture is busy, for 📍/🔠 'auto' (`src/captions/placement.ts`).
 *
 * Pulls `n` frames spread across the video (the first and last 5% skipped:
 * title cards and end screens), shrinks each to `LAYOUT_WIDTH` grey pixels and
 * reports, for every row, the share of its central 80% whose horizontal
 * gradient passes `LAYOUT_EDGE`. Captions — the video's own or anyone's — are
 * rows full of short vertical strokes, which is exactly what this counts;
 * corners are left out so a logo or watermark does not read as a caption.
 *
 * Input-side seeking (`-ss` before `-i`, `-noaccurate_seek`) on purpose,
 * unlike /job/preview: this needs a frame near the time, not the exact one,
 * and taking the keyframe as it is keeps ten samples to about a second
 * instead of a decode from each keyframe up to the sample time.
 * Read-only: it touches nothing a burn uses.
 */
async function handleLayout(res, url) {
  if (!fs.existsSync(INPUT)) return json(res, 409, { error: 'no_video' });

  const n = Math.min(LAYOUT_MAX_FRAMES, Math.max(3, Number(url.searchParams.get('n')) || 10));
  const meta = await probe(INPUT);
  const duration = Number(meta.format?.duration) || 0;

  const frames = [];
  let rows = 0;
  for (let i = 0; i < n; i++) {
    const at = duration > 0 ? duration * (0.05 + (0.9 * (i + 0.5)) / n) : 0;
    const out = path.join(WORK, `layout-${i}.gray`);
    try {
      await ffmpeg([
        // Take the keyframe at or before `at` as it is instead of decoding
        // forward to the exact time: one decoded picture per sample, however
        // far apart the video's keyframes are.
        '-noaccurate_seek',
        '-ss', at.toFixed(2),
        '-i', 'input.bin',
        '-an',
        '-frames:v', '1',
        '-vf', `scale=${LAYOUT_WIDTH}:-2,format=gray`,
        '-f', 'rawvideo',
        out,
      ]);
      const pixels = await fsp.readFile(out);
      const height = Math.floor(pixels.length / LAYOUT_WIDTH);
      if (height < 20) continue;
      if (rows && height !== rows) continue;
      rows = height;
      frames.push(rowDensities(pixels, LAYOUT_WIDTH, height));
    } catch (err) {
      // One unreadable frame (a seek past the last keyframe, say) costs that
      // sample, not the layout.
      console.warn(`[layout] frame ${i} at ${at.toFixed(2)}s failed:`, err.message);
    } finally {
      await fsp.rm(out, { force: true });
    }
  }

  json(res, 200, { width: LAYOUT_WIDTH, rows, frames });
}

/** Share of each row's central 80% that is an edge, three decimals. */
function rowDensities(pixels, width, height) {
  const from = Math.floor(width * 0.1);
  const to = Math.ceil(width * 0.9) - 1;
  const span = to - from;
  const out = new Array(height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let edges = 0;
    for (let x = from; x < to; x++) {
      if (Math.abs(pixels[row + x + 1] - pixels[row + x]) > LAYOUT_EDGE) edges++;
    }
    out[y] = Math.round((edges / span) * 1000) / 1000;
  }
  return out;
}

async function handleFonts(res) {
  const families = await run('fc-list', [':', 'family'], { cwd: '/' });
  const list = [...new Set(families.stdout.split('\n').flatMap((l) => l.split(',')).map((s) => s.trim()).filter(Boolean))].sort();
  json(res, 200, { fontsDir: FONTS_DIR, families: list });
}

async function handleHealth(res) {
  const version = await run('ffmpeg', ['-version'], { cwd: '/' });
  const filters = await run('sh', ['-c', 'ffmpeg -hide_banner -filters 2>/dev/null | grep -c " subtitles "'], { cwd: '/' });
  const assFilter = await run('sh', ['-c', 'ffmpeg -hide_banner -filters 2>/dev/null | grep -c " ass "'], { cwd: '/' });
  // Can libass honour `shaping=complex`? HarfBuzz is a link-time dependency:
  // without it libass accepts the setting and shapes with FriBidi anyway, so
  // the filter string alone proves nothing. `ldd` is the only honest answer,
  // and `shapingOption` says the filter will accept the option at all.
  const shaper = await run('sh', ['-c',
    'lib=$(ls /usr/lib/libass.so.* 2>/dev/null | head -n1); '
    + 'printf "%s\\n%s\\n%s" "${lib:-none}" '
    + '"$(ldd "$lib" 2>/dev/null | grep -c harfbuzz)" '
    + '"$(ffmpeg -hide_banner -h filter=ass 2>/dev/null | grep -c shaping)"',
  ], { cwd: '/' });
  const [libass = 'none', harfbuzz = '0', shapingOption = '0'] = shaper.stdout.split('\n');
  json(res, 200, {
    ok: true,
    ffmpeg: version.stdout.split('\n')[0] || null,
    subtitlesFilter: Number(filters.stdout.trim()) > 0,
    shaping: {
      filter: SUBTITLES_FILTER,
      assFilter: Number(assFilter.stdout.trim()) > 0,
      libass: libass.trim(),
      harfbuzz: Number(harfbuzz.trim()) > 0,
      shapingOption: Number(shapingOption.trim()) > 0,
    },
  });
}

// --- server ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://container');
  const route = `${req.method} ${url.pathname}`;

  try {
    switch (route) {
      case 'GET /health':
        return await handleHealth(res);
      case 'GET /fonts':
        return await handleFonts(res);
      case 'POST /job/video':
        return await handleVideo(req, res, url);
      case 'GET /job/audio':
        return await handleAudio(res, url);
      case 'PUT /job/subs':
        return await handleSubs(req, res);
      case 'POST /job/burn':
        return await handleBurn(res, url);
      case 'GET /job/preview':
        return await handlePreview(res, url);
      case 'GET /job/layout':
        return await handleLayout(res, url);
      case 'DELETE /job':
        await resetWorkdir();
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: 'not_found', route });
    }
  } catch (err) {
    console.error(`[ffmpeg] ${route} failed:`, err.message, err.detail || '');
    if (res.headersSent) return res.destroy();
    json(res, 500, { error: err.message, detail: err.detail || null });
  }
});

server.listen(PORT, '0.0.0.0', async () => {
  await fsp.mkdir(WORK, { recursive: true });
  const filters = await run('sh', ['-c', 'ffmpeg -hide_banner -filters 2>/dev/null | grep -c " subtitles "'], { cwd: '/' });
  const hasSubtitles = Number(filters.stdout.trim()) > 0;
  console.log(`[ffmpeg] listening on ${PORT}; subtitles filter (libass): ${hasSubtitles ? 'available' : 'MISSING'}`);
  if (!hasSubtitles) {
    console.error('[ffmpeg] this ffmpeg build has no subtitles filter — burn-in will fail');
  }
  // Said at boot as well as in /health, because a libass without HarfBuzz
  // burns Arabic as presentation forms and nothing downstream reports it —
  // the bug arrives as a screenshot of boxes days later. See SUBTITLES_FILTER.
  const shaper = await run('sh', ['-c',
    'lib=$(ls /usr/lib/libass.so.* 2>/dev/null | head -n1); '
    + 'printf "%s %s" "${lib:-none}" "$(ldd "$lib" 2>/dev/null | grep -c harfbuzz)"',
  ], { cwd: '/' });
  const [libass = 'none', harfbuzz = '0'] = shaper.stdout.trim().split(' ');
  console.log(`[ffmpeg] shaping: ${SUBTITLES_FILTER}; ${libass} harfbuzz: ${Number(harfbuzz) > 0 ? 'yes' : 'NO — Arabic will render as presentation forms'}`);
});

// The platform sends SIGTERM before stopping the instance.
process.on('SIGTERM', () => {
  console.log('[ffmpeg] SIGTERM, closing');
  server.close(() => process.exit(0));
});
