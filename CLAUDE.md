# CLAUDE.md

Telegram bot on Cloudflare Workers: takes a video (upload or social link), transcribes the
speech, translates it, and burns the translated captions back into the video.

## Commands

```bash
npm run typecheck      # tsc --noEmit — the only verification that runs on this machine
npm run dev            # wrangler dev
npm run deploy         # wrangler deploy (needs Docker for the container image)
npm run types          # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run set-webhook    # point Telegram at the deployed worker; also publishes the ☰ menu
npm run usage          # container usage + projected cost
npm run r2-lifecycle   # one-time: expire jobs/ objects after 7 days
```

Endpoints (all secret-gated with `TELEGRAM_WEBHOOK_SECRET`):
`/health` · `/debug/fonts?secret=…` (what libass can actually see) · `/telegram/commands?secret=…`
(republish the ☰ menu after changing `COMMANDS`) · `POST /telegram/webhook`.

## Architecture

Three layers, each with a different billing model:

1. **Worker** (`src/index.ts`) — webhook handler. Answers Telegram in milliseconds and does the
   real work in `ctx.waitUntil`, because anything but a fast 200 makes Telegram retry and queue
   duplicates.
2. **Workflow** (`src/pipeline/workflow.ts`) — the durable pipeline. Each stage is a `step.do`,
   so a failure retries that slice instead of the whole job.
3. **Container** (`src/media/container.ts`, `container/server.js`) — ffmpeg, one instance per job
   via `getByName(jobId)`, so files persist on its disk between calls.

Pipeline: fetch → extract audio → transcribe (chunked) → translate → burn → deliver → offer edit.

With 🧾 **Confirm settings** on — the default — nothing starts until the user approves. Every
video, uploaded or linked, opens on a card listing what it is about to be captioned with; the
draft rides on the buttons as an `encodeSettings` code and is handed to the Workflow in
`params.settings`, so a change there applies to that video and is never written back to KV. A
link's preview and its approval are the *same* card — `sendOffer` posts the settings card with
the platform/quality line above it rather than making the user confirm twice. Turning the field
off restores the old behaviour: an upload starts on arrival, a link gets the plain ✅ Caption it
offer.

When the video has a thumbnail, the settings card is a **picture**: sample captions in the
draft's settings drawn onto that thumbnail by `renderMockup` in `src/captions/mockup.ts`, in the
Worker, with no container. Picking a setting in `MOCKUP_FIELDS` redraws it with
`editMessageMedia`. It is a sketch, and the caption says so: sizes, colours, margins and the
fitted line come from the same `resolveStyle` / `fitSegments` the burn uses, but the rasteriser
is resvg (rustybuzz shaping, SVG strokes), not libass. A link's thumbnail goes out first as a
plain photo so Telegram hands it back as a JPEG by file id (resvg-wasm cannot decode WebP), then
the drawn one is swapped in. The picture's source lives under `startpic:<token>`, written once.

A linked post's own text (`captionOf(media.caption)`, capped at 200 chars) sits above the card as its title, so the user can tell which video it is. The ✏️ **Edit card** is a picture too: `deliver` keeps the delivered video's Telegram thumbnail in R2 (`assetKeys.thumb`, pointer and frame size in D1 via `migrations/0002_thumbnail.sql`, run `npm run db:migrate`), and `sendEditCard` draws the burned settings on it with the same `renderMockup`, redrawing on a `MOCKUP_FIELDS` pick. `editMessageText` falls back to `editMessageCaption`, which is what lets every existing edit-card status line work on a photo. Typechecked only; not run against live Telegram.

With 📝 **Check script** on, the run *ends* after translate and posts the script as an `.srt` with
a ✅ Burn it card. The burn is then the same `restyle` re-run the ♻️ Apply button has always
queued, over the cues already in R2 — no Workflow instance is held open waiting for a tap, and
the container had already been released before the translation anyway.

🖼 **Check preview** stops at the same point on the same card, with one burned frame in place of
the `.srt`; both on posts both above one card. The frame is rendered by `renderPreview` in
`src/bot/edit/preview.ts`, in a container of its own (`preview-<jobId>`), which is why `offer-review` is a
long step — the workflow's own container stays stopped through it. Off by default: it costs an
extra container wake and video upload per approved video.

**Preview-only auto-burns after 10s of silence** — a frame is a glance, not something to read, so
`workflow.ts` follows the offer with `step.sleep('preview-timeout', '10 seconds')` and then queues
the same `restyle` re-run ✅ Burn it would, over the exact jobId (`restyle-${token}-${code}`) that
button uses. Whichever fires first, the tap or the timeout, wins; `queueRestyle` in `bot/edit/rerun.ts`
reads the collision back with `CAPTION_WORKFLOW.get` instead of matching on the create error, so
the loser is a silent no-op rather than a second burn. 📝 **Check script** does *not* get this
timer — reading a script and pasting back a correction takes real time, so that path still waits
for the tap with no timeout. Turning both on together also skips the timer, for the same reason.

A finished run leaves the input video, the burned `output.mp4` (for 📤 Share) and `segments.json`
(transcript **and** translation) in R2 for a week, which is what lets the ✏️ Edit card re-run at four depths — `full`, `retranscribe`,
`retranslate`, `restyle`. `pickMode` in `src/bot/edit/rerun.ts` picks the shallowest one that can serve
the change, so a font change costs one encode and a translator change costs no transcription.

## Key files

| File | Role |
|------|------|
| `src/pipeline/stt.ts` | STT provider chain, provider-payload normalisation |
| `src/pipeline/translate.ts` | Sentence grouping, translation, target-script checks and leak repair |
| `src/pipeline/translators.ts` | One transport per translator `kind` (Workers AI chat/mt, NVIDIA) |
| `src/pipeline/fit.ts` | Fitting stored cues to a line length at burn time (`fitSegments`) |
| `src/pipeline/workflow.ts` | Stage orchestration and what gets stored in R2 |
| `src/captions/settings.ts` | Every user-facing setting; menus and validation derive from `MENUS` |
| `src/captions/options.ts` | Colour, background and position tables — a leaf `settings.ts` and `subtitles.ts` both import, so neither imports the other for them |
| `src/captions/subtitles.ts` | ASS generation, presets, RTL shaping; `resolveStyle` is the numbers both it and the mockup draw from |
| `src/captions/placement.ts` | 🔠/📍 'auto': finds the video's own captions in sampled frames, matches their size and steps around them, else the quietest band |
| `src/captions/mockup.ts` | The 🧾 card's picture: sample captions on the thumbnail, rendered in the Worker with resvg-wasm |
| `src/bot/edit.ts` | Per-video card callback router; the pieces live in `src/bot/edit/` |
| `src/bot/menu.ts` | `/settings` keyboards, shared with the edit card via `MenuScope` |
| `src/captions/text.ts` | Strips what no caption font can draw — see the tofu gotcha below |
| `src/social/composio.ts` | Composio REST: which accounts are connected, running a tool as one |
| `src/social/publish.ts` | `PublishWorkflow` — posting one video to one Instagram / Facebook Page / LinkedIn target |
| `src/bot/edit/post.ts` | 📣 Post: the kind picker, and writing each kind (from the video, or 🌐 translating its description) |
| `src/bot/edit/share.ts` | The 📣 post card: text in one copyable box, reply-to-edit, one button per target where `canShare` allows |

## Gotchas

- **Container time is the cost driver.** It bills for provisioned memory the whole time it is
  awake, so idle minutes cost the same as working ones. The workflow deliberately stops it before
  translating and restarts it to burn. Never leave it running across a phase that does not use it.
- **`SUBTITLE_FONT` must be the font's internal family name**, not its filename. On a mismatch
  libass fails *silently* to a Latin font, which renders Arabic as tofu. Check with `/debug/fonts`.
- **`CODE_FIELDS` in `settings.ts` is append-only.** It encodes settings into `callback_data` one
  base-36 digit per field; reorder it and buttons minted by the previous deploy decode to the
  wrong settings.
- **The edit card keeps its draft on the buttons, not in KV.** KV is eventually consistent, so a
  read-modify-write per tap can serve a stale draft and silently undo the user's changes.
- **Stored cues are deliberately unfitted** to any line length. Line length is a per-job setting,
  so `refitSegments` applies it at burn time — that is what lets a restyle re-fit the same text.
- **📏 Line length `auto` is not a number.** `charLimitFor` resolves it per video from the frame
  and the font size the captions are drawn at, because libass *wraps* a line too wide for the
  frame instead of clipping it — so a fixed 42 fails silently on the 9:16 videos most uploads are,
  stacking every cue into two or three lines over the picture. It only ever shortens: the ceiling
  is the 42-character broadcast norm, not the widest line that fits. `fitSegments` in
  `src/pipeline/fit.ts` is the single call the burn *and* the 🖼 preview make — a preview rendered
  at a different limit from the burn is worse than no preview — and it is also what adds the
  reading-rate cap, which is `auto`-only. That cap does not buy reading time (splitting a cue
  halves its span too); it splits a line that would flash full-width for half a second into two
  the eye takes at a glance.
- **Translate whole sentences, never caption-sized fragments.** Transcription stays at the
  provider's granularity and `groupForTranslation` merges it into sentences; splitting first is
  what produced wrong translations, because each half was translated with no context.
  `TRANSLATION_UNIT_CHARS` is the trap: a cap reached mid-sentence used to close the unit wherever
  it stood, re-creating the very split the grouping exists to prevent. A forced break now rewinds
  to the last sentence end in the buffer and carries the rest forward. Whisper returns stretches
  with *no* punctuation at all, where there is nothing to rewind to — so every unit is also
  translated with its neighbours as `CONTEXT BEFORE` / `CONTEXT AFTER`, which the model is told to
  read but never translate. Only chat translators get that; `m2m100` has no prompt to put it in.
- **A translation is checked for being in the target script before it is kept.** `isPlausible`
  rejects CJK outright and requires a fifth of the letters to be in the target's script — fp8
  Llama leaks stray tokens from other languages (a Chinese 几乎 landed mid-Arabic), and
  `translateText` used to retry only on a throw or an empty string, so anything else was burned
  in. A rejected answer is still kept over untranslated source text if the retry fails too.
- **Boxes inside Arabic words are usually the shaper, not the text — fixed, don't re-diagnose from
  scratch.** libass has two shapers and
  only the complex one is correct for Arabic: it hands the run to HarfBuzz, which applies the
  font's own GSUB to the canonical letters. The simple one calls FriBidi's `fribidi_shape` with
  the Arabic flags, which rewrites every letter into its **Arabic Presentation Form** before the
  glyph lookup and writes U+FEFF (`FRIBIDI_CHAR_FILL`) into the slot the lam-alef ligature
  consumed. Almost no Arabic font ships that deprecated block whole — Al Jazeera and Neo Sans have
  125 of the 144 Pres-B codepoints, Thmanyah 89, Cairo 89, Almarai 91 — and of everything bundled
  only Noto Naskh and Dubai carry U+FEFF at all. So under simple shaping the missing forms draw as
  `.notdef`: a box before every لا on Al Jazeera, and on Cairo also at the isolated forms ﻱ ﺃ ﺭ ﺍ ﺓ,
  from cues that are clean canonical Arabic the whole way down. Nothing in `sanitize` can help,
  because the presentation forms are created *after* the text leaves the Worker. `SUBTITLES_FILTER`
  in `container/server.js` therefore burns through the **`ass` filter, not `subtitles`** — ffmpeg
  declares `shaping` only in `ass_options`, so passing it to `subtitles=` fails the whole
  filtergraph — and says `shaping=complex` rather than trusting libass's default. Whether libass
  can honour it is a build question, so the boot log and `/health` both report whether it is linked
  against HarfBuzz, and a rejected filtergraph falls back to `subtitles=` rather than failing the
  burn (`ffmpegWithSubtitles`). `container/patch-fonts.py`
  gives every TrueType font a zero-width U+FEFF glyph so the ligature filler is invisible even if
  the renderer ever falls back. Noto Naskh Arabic is the only bundled font that renders correctly
  under *either* shaper, which is what makes it the safe answer to a box report.
  **Status: shipped**, merged 2026-09-20 (PR #13). Diagnosed from a real broken burn — the
  reported box always sat immediately before لا, which is exactly where FriBidi's filler lands,
  and the user's own `.srt` export ruled out the text as the cause before any of this was written.
  Not yet confirmed against a real container burn, since this machine has no Docker; the open
  check is a Cairo burn against the deployed image and a read of `/debug/fonts` for
  `shaping.harfbuzz` — if that comes back `false`, the isolated-form gap on Cairo/Almarai/Dubai
  (see above) is still live and needs the GSUB walk that was deliberately left unwritten.
- **A box can also be a character the font cannot draw, and that is not a bidi bug either.** libass
  hands the string to HarfBuzz as it stands, so anything with no glyph is drawn as `.notdef` — a box on
  Al Jazeera (its `.notdef` is a rectangle), a blank gap on Thmanyah (CFF, empty `.notdef`). Four
  sources, all handled by `sanitize` in `src/captions/text.ts`:
  **U+FFFD**, which is what a UTF-8 decoder leaves where bytes were malformed. It looks like
  nothing in a paste, so it survives every eyeball check.
  **A lone surrogate**, which is the same box arriving by a route stripping U+FFFD cannot close.
  It is not a formatting character and not a presentation form, so every sanitising pass waves it
  through; then `putSubtitles` hands the finished ASS to the container as a `fetch` body, and
  encoding a string to UTF-8 rewrites each unpaired surrogate as U+FFFD. The replacement character
  is therefore *born after* the last stage that touches text, in a step that has no text handling
  in it at all. `\p{Cs}` at the source is the only place to stop it — which is why the class is now
  the whole of `\p{C}` rather than `Cf` alone, with U+200C and the whitespace controls exempted so
  ZWNJ spelling and `refitSegments`' line breaks survive.
  **Arabic presentation forms** (U+FB50–U+FDFF, U+FE70–U+FEFF), the deprecated legacy block. Only
  a font shipping it can draw them and no font ships it whole — Al Jazeera has 125/144 of Pres-B,
  Thmanyah 89/144 and none of the isolated forms. NFKC on just those characters restores the
  canonical letters, which every Arabic font shapes through its own GSUB.
  **Invisible formatting characters** — all of `Cf`, since `buildAss` already wraps each RTL line
  in its own RLE/PDF pair and anything else is pure risk, and with them `Co` and `Cn`, which no
  font carries by definition. U+200C is the exception: Persian and Urdu spell words with it.
  Applied where text is produced *and* inside `escapeAss` as the backstop for cues stored in R2
  before it existed. `buildAss` then logs two censuses: `foreignCharacters` names what was
  stripped, and `unexpectedCharacters` names what survived and is still not ordinary caption text
  — that second one is the half that matters, because a character nobody anticipated would
  otherwise leave the log empty and the video full of boxes.
- **A new font goes in two places now.** The container reads `public/`; the 🧾 card's picture
  imports its face in `FACES` in `mockup.ts`. A `.woff2` has to be decompressed into
  `src/captions/fonts/` first (`fonttools ttLib.woff2 decompress`), because resvg reads sfnt only.
  A font missing from `FACES` is a type error, not a silent fallback.
- **Font coverage is a per-language decision, not a style one.** Al Jazeera and Thmanyah are
  Arabic-only: both miss ٹ ڈ ڑ ں ے, so Urdu breaks on either, and Thmanyah also misses گ ک ی ژ ہ
  and the Persian digits. Noto Naskh Arabic carries the whole Arabic block plus both supplements.
  `FONTS` in `settings.ts` is append-only for the same reason as `CODE_FIELDS` — `MENUS.font`
  indexes it onto the buttons.
- **🔠 Size and 📍 Position 'auto' are decided per video, from frames, inside the burn.** Both are
  the default for new chats (and in `wrangler.jsonc`); a chat with settings already saved in KV
  keeps its stored size and place until someone picks ✨ Auto. When either is 'auto', the burn
  (and the 🖼 preview, so they agree) calls the container's `GET /job/layout` after the video is
  loaded: ten keyframes (`-noaccurate_seek`), shrunk to 256 px grey, and per row the share of the
  central 80% that is an edge. `src/captions/placement.ts` reads that, all of it pure and covered by
  `tests/captions/placement.test.ts`. **Source captions:** rows inside a text-sized run (1.2–8% of
  the height) in at least 30% of frames, measured over each frame's own median so film grain does
  not read as text, are someone's burned-in caption; ours then goes directly above it (band in the
  lower half) or below it (upper half), never over, and 🔠 'auto' matches its size
  (`ink height / INK_TO_FONT`). A fixed 🔠 is still placed beside it at its own size; a fixed 📍
  still gets the matched size. **No source captions:** 🔠 'auto' is a share of the frame's short
  side (landscape lands on the old medium, 1080x1920 portrait on 65 px instead of 86) and
  📍 'auto' is the least busy of a few candidate bands, lower third first on portrait, bottom first
  on landscape. A failed look falls back to that shape-only answer, never fails the burn; the 🧾
  mockup has no frames and always draws the shape-only answer. The result is a `Layout` riding on
  the frame object (`Frame` in `subtitles.ts`) through `fitSegments` and `assOptionsFor`, because
  📏 'auto' line length depends on the font size. **Verified locally only:** the container's
  `handleLayout` and the placement were run against two synthetic 1080x1920 videos with captions
  burned at 64 px and 80 px (detected as 66 and 77, placed above and below them), not against real
  footage or the deployed image.
- **`MENUS.position` is a picture of the frame, not a list.** Its `rows` are the frame's bands top
  to bottom, with one button per band between the bottom edge and the centre — the raised variants
  used to be a fourth row under the nine-cell grid, which put 'Upper third' below 'Bottom left'.
  `rows` is the only thing that re-orders it: `POSITIONS` itself is append-only like every other
  option list, so a new step goes on the end of that object and into the right band here. ✨ Auto
  is its own row above the picture, because it is not a place in the frame.
- **A settings field that cannot change an existing video belongs in `CHAT_ONLY`.** `MENUS` drives
  both menus, and `MenuScope.fields` is what narrows the per-video card to `EDIT_FIELDS` —
  reviewing a script is meaningless on a card posted after the burn.
- **Adding a settings field surfaces it in both menus** — `/settings` and the per-video edit card
  share `MENUS`. If a new field cannot actually change a delivered video, `pickMode` must know
  which re-run depth it needs.
- **Never wrap the container's start in `blockConcurrencyWhile`.** The runtime cancels a gate held
  past ~30 s and resets the Durable Object, and a cold boot can take that long — every job failed
  with "blockConcurrencyWhile() … waited for too long" until `FfmpegContainer` stopped overriding
  `fetch`. The base class's `containerFetch` already starts the container on demand.
- **An API re-run's id is `<assetJobId>__<tag>`.** `restyle_job`/`fix_script` create their own
  Workflow instance (so `job_status` tracks them) but work under the original job's R2 prefix;
  `assetJobIdOf` recovers it, and `get_output` and `GET /api/jobs/{id}/output` both go through it.
  The re-run overwrites `output.mp4` in place, which is why `get_output`'s `ready` also checks the
  instance's own status. `settings.json` is written on delivery and is the `pickMode` baseline.
- **`abandon(..., purge)` must be false for re-runs.** Purging on a failed re-transcribe would
  delete the assets behind a video the user already has.
- **Hand-corrected text lives in `segments.json`, so a re-translate discards it.** ✍️ Fix text
  (`src/bot/edit/script.ts`) writes corrections straight into the stored cues and re-burns with a plain
  `restyle` — there is no fifth mode, because `restyle` already burns whatever that object holds.
  `retranslate` and `retranscribe` rewrite it from the transcript, which is why the confirmation
  says so before offering that button. Deleting a cue drops its transcript run too, so a
  re-translate cannot resurrect a line the user removed.
- **Arabic follows the Netflix Arabic Timed Text Style Guide.** `src/pipeline/arabic.ts` splits it:
  `ARABIC_RULES` goes into the chat prompt (MSA only, names and acronyms transliterated, insults
  at full strength, numbers one to ten in words), `tidyArabic` enforces punctuation and month
  names on every translator's output. Names are therefore *not* kept in Latin for Arabic, unlike
  every other target, and `leakedWords` counts any Latin word there as one for `repairLeaks`.
  A phrase repeated back to back is one unit (`collapseRepeats`), translated once.
- **🎭 Video type is the user's call, not a model's.** `GENRES` in `settings.ts` (append-only) adds
  a paragraph to the translation prompt (`GENRE_RULES`) and to the 📣 post text
  (`POST_GENRE_HINTS`); changing it re-translates. `buildGlossary` makes one call per video for
  names and field terms only: a glossary that pinned phrases or dialogue made translations
  *worse*, so `isGlossaryEntry` drops anything longer than four words or with punctuation.
- **Translation quality has a test harness.** `npm test` is offline and free.
  `tests/translation/eval.ts` runs the real translation path over `tests/translation/samples/`
  with any model and checks the known meaning errors in `samples.ts`, but every run is **paid**
  (Workers AI neurons, plus NVIDIA/Mistral/Groq), so it is deliberately not an npm script: run it
  by hand with `node --import tsx` and name the models and samples (see its header). One
  five-model comparison over all eight samples cost ~2,400 calls and 270k neurons.
- **Translated text is whitespace-normalised where it is produced, not at the burn.** `clean` only
  ever ran on STT output, so a translator that doubled a space had it burned in — a cue short
  enough to skip `resegment` never has its words rejoined. `translateSegments` normalises now, and
  `refitSegments` repeats it as the backstop for cues already stored in R2.
- **📣 Post text reads the text the video arrived with, not just the speech.** The caption typed
  or forwarded with an upload rides in `params.postCaption`; a link's caption comes from the
  download API's `caption` field when the workflow re-resolves the post. Both land in
  `jobs/<id>/caption.txt` during `fetch-video`, which is what lets the ✏️ card's 📣 button read it
  later. `captionOf` in `describe.ts` strips the Telegram HTML, links and a trailing hashtag run.
  A link's caption is a stranger's text, so the prompt frames it as reference, never instructions.
  Not every platform returns one.
  Who posted a link is kept too, in `jobs/<id>/origin.json`: the download API's `author` if it
  ever sends one (not in its documented contract), else the handle in the URL (`authorFromUrl`),
  with share links like `vm.tiktok.com` followed once to find it. Instagram's `/reel/<id>` and
  YouTube's `watch?v=` name nobody, so those go uncredited. The prompt credits the poster only
  when it is clearly an official body (outlet, organisation, institution), never a person.
- **A correction is addressed by its timestamp, not its index.** The cue list is posted as `<pre>`
  blocks so Telegram gives each one a copy button, and a pasted-back block is matched on start
  time within 0.6 s. `BLOCK` in `bot/edit/corrections.ts` is also the predicate deciding whether a plain message
  is a correction at all, so loosening it makes ordinary chat start hitting KV.

- **🎬 Show notes are the user's knowledge, not the model's.** `/shows Name: note` saves a note per chat
  (`shows:<chatId>` in `CAPTION_SETTINGS`, `src/captions/shows.ts`); `matchShow` attaches it when the
  post's caption or the poster's handle names the show, and `messagesFor` passes it as `SHOW NOTE`. Post
  text and hashtags only, Telegram only (an API job has no chat). The 📣 message carries one 🎬 button per
  saved show (`ew:<token>:<showId>`, a name hash, not an index, so adding a show under an open card cannot
  shift the buttons); a tap rewrites that message in place, 🔄 Auto returns to the caption match. 📤 Share
  still uses the automatic match only. Measured on one Impractical Jokers
  video: Kimi K3 already knew the show from its caption; Llama 3.3 70B did not and wrote "A comedy sketch".
  The post writer's fallback is DeepSeek V4 Flash (`FALLBACK` in `describe.ts`), not Llama; the chosen
  writer gets `BUDGET_MS − MIN_FALLBACK_MS`, so a fallback that takes 8–11 s only finishes when the first
  writer *errors* rather than times out. Kimi K2.6 and GLM 5.3 Flash on Workers AI returned empty
  content in the same test, so they are not offered.
- **📣 Post is one button for the post text and for 📤 Share.** The tap posts a picker (`eo`, and
  `ei` from cards minted before the merge): ✨ Auto writes from the video with its own 🎭 type, a
  🎭 button leans the text as that type instead, and 🌐 Translate (offered only when the video came
  with a description) returns the description translated into each `POST_TEXT_LANGUAGES` language
  with the original under it, hashtags and links kept (`translateCaption`, `originalCaptionOf`; a
  language it is already in answers `SAME` and is left out). Each pick (`ek:<token>:<kind>`) writes a
  fresh card and leaves the picker up. The card holds the whole text in one `<pre>` box; a reply to
  it posts a new card (every chat now, not only `canShare` ones); account buttons appear only where
  `canShare` allows, and a Composio failure costs the buttons, never the text. The post prompt asks
  for a hook line under 90 characters and one or two sentences under 200, with an extra Arabic style
  rule (`ARABIC_STYLE`). Typechecked and unit-tested only; not run against live Telegram or a model.
- **📤 Share posts to whatever is connected in Composio, and nothing is configured here.**
  `publishTargets` lists the project's active Instagram, Facebook and LinkedIn connections on
  each tap (a Facebook login expands to one target per Page it can post on — the API cannot
  post to a personal profile) and caches each login's targets in KV for a day. Every platform
  *downloads* the video, so it gets a `signedOutputUrl` link — which is why a Telegram job's
  `output.mp4` is no longer deleted on delivery, and why sharing needs `API_KEY` as well as
  `COMPOSIO_API_KEY`. `canShare` fails **closed** on `ADMIN_CHAT_ID`, unlike the bot itself.
  The post runs in its own Workflow because Instagram processes a Reel for a minute or two.
  Publishing steps are never retried where a repeat could double-post (Facebook's single call,
  LinkedIn's post); preparing steps (IG container, LinkedIn upload) are. A reply to the card
  replaces the text by posting a new card and stripping the old one's buttons — drafts are
  written once, like the edit session. Share posts the *latest* burn of that video, so a
  restyle after the card was posted changes what goes out. Unverified against the live
  Composio API from this machine: the REST calls follow the v3.1 docs, not a real run.
  The card's text ends in a line of hashtags from `writeHashtags` — a separate call run beside
  the post text, so the text's prompt can keep forbidding them — and its first line is the
  Facebook/LinkedIn `title` (`titleOf`), re-derived on every reply so the two cannot drift.
  Instagram gets its caption with `#` sent as `%23` because Composio's schema says so; that is
  unverified, as is whether LinkedIn's Little Text Format wants `#` escaped.

- **AI calls go through AI Gateway when `AI_GATEWAY_ID` is set** (`src/pipeline/gateway.ts`). Every
  `env.AI.run` passes `aiOptions(env)`; the binding is pre-authenticated, so Workers AI needs only the
  id. Groq and Mistral are `fetch`es to the gateway URL (`getUrl`, so no account id in code) and
  need the `AI_GATEWAY_TOKEN` secret (`Run` permission), because the auto-created `default` gateway
  has Authentication on; without the token they call the provider directly instead of failing.
  NVIDIA is not routed: it is not a native gateway provider and would need a Custom Provider.
  Unverified against a live gateway from this machine.

## Environment

Vars live in `wrangler.jsonc`; secrets go in `.dev.vars` locally (`npx wrangler secret put` in
production). See `.dev.vars.example`. `ADMIN_CHAT_ID` fails **open** when unset — the bot is
public until you set it.

Language, transcriber and translation model are per-chat settings; the vars only seed the
defaults, and a value not on the menu falls back rather than being used verbatim.

## Verification

Docker is not installed on this machine, so the container cannot be built, deployed or dry-run
here. Anything touching ffmpeg, burning or fonts is **unverified by definition** — say so rather
than implying it was tested. `npm run typecheck` is the real check.

## Paid API calls: ask first

**Never write or run a test that uses real tokens from the owner's Cloudflare account** (Workers
AI, the Cloudflare REST API, `wrangler` against remote resources, or any secret from `.dev.vars` or
`wrangler secret`). Tests must stay offline, with bindings and API calls mocked, as `npm test` is
today. This is the owner's standing rule, not a per-run approval: if a check would need real
Cloudflare tokens, say so and leave it to the owner.

**Never make a paid API call without the owner's explicit approval for that specific run.** That
covers Workers AI (including through the Cloudflare REST API), NVIDIA, Mistral, Groq, Composio, and
anything else billed per call or per token, whether from a script, `curl`, the translation eval,
or a one-off probe. Before asking, say which models or services, roughly how many calls, and the
estimated cost; then wait for a yes. Approval for one run does not carry over to the next.

This is not hypothetical: one unrequested model comparison (five Workers AI models over the eight
eval samples, reasoning models included) made ~2,400 calls and burned ~270k neurons in a day, at
the owner's expense. Free work needs no approval: editing code, `npm test`, `npm run typecheck`.

## Commits

Never put a `claude.ai/code/session_...` link in a commit message, PR title or body, code
comment, or anything else pushed to this repository. Session URLs are private to whoever opened
the session; a repository is not the place for them. `Co-Authored-By:` is fine.

## Request log (D1)

`requests` in D1 (database `video-caption`, binding `DB`, schema in `migrations/0001_requests.sql`)
holds one row per job, written by `src/db/requests.ts`:

- **Source:** `source_type` is `url` (the link is kept in `source_url`) or `upload` (only the
  Telegram file id, never the bytes).
- **Script:** `source_srt` (what was said), `target_srt` (the translation), `script_srt` (both, as the
  bot's script.srt) and `segments` (JSON `StoredCues`), with `source_lang` / `target_lang`. Written at
  `store-cues`, and re-synced by ✍️ Fix text through `recordCorrection`.
- **Also:** settings of the latest burn, status (`running`/`done`/`failed`), error, duration.
- **Best-effort:** a D1 failure is logged and never fails a job; `DB` is optional in `Env`.
- **Retention:** rows are kept indefinitely. R2 files, the ✏️/📤 KV records and signed output links
  live 7 days (`r2-lifecycle`, `EDIT_TTL_SECONDS`, `SIGNED_LINK_SECONDS`).
- **Setup:** database created and schema applied 2026-09-28 (by direct query, so wrangler's
  migration table does not list 0001; `npm run db:migrate` is a safe no-op thanks to `IF NOT EXISTS`).
  A new column needs a new numbered migration, applied with `npm run db:migrate`.
- Unverified against a live D1 from a running job; only typecheck and the offline tests ran.
