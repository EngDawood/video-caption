import { GENRES, loadSettings, type GenreId } from '../../captions/settings';
import { findShow, loadShows, showId, type Shows } from '../../captions/shows';
import { loadCues, loadJobSettings, loadPostCaption, loadPostOrigin } from '../../media/assets';
import {
  originalCaptionOf,
  postSourceOf,
  postTextLanguages,
  translateCaption,
  writeHashtags,
  writePostText,
} from '../../pipeline/describe';
import { publishTargets, type Target } from '../../social/composio';
import { telegram, type InlineKeyboard } from '../telegram';
import type { Env } from '../../types';
import type { EditSession } from './session';
import { CAPTION_LIMIT, canShare, sendPostCard, titleOf } from './share';

/**
 * 📣 Post: one button for the text that goes under the video, and for posting
 * it where 📤 Share is set up.
 *
 * Two steps. The tap asks what kind of post to write; picking one writes it and
 * posts a card with the whole text in one copyable box. A reply to that card
 * with new wording posts a fresh card carrying it (`handleShareReply`), and in
 * a chat that may post, the card carries one button per connected account.
 *
 * The picker stays up after a pick, so another kind — or the same one again,
 * for a fresh version — is one tap away; each pick is a card of its own.
 *
 * Kinds, as they ride on `ek:<token>:<kind>`:
 *   v              a post written from the video, leaning the way its 🎭 type does
 *   <genre id>     the same, leaning as that 🎭 type instead
 *   t              🌐 the video's own description, translated, with the original under it
 *   x              close the picker
 */

export type PostKind = 'v' | 't' | Exclude<GenreId, 'auto'>;

/** Most shows offered as buttons; the rest are still matched automatically. */
const MAX_SHOW_BUTTONS = 12;

const PICKED_GENRES = (Object.keys(GENRES) as GenreId[]).filter(
  (id): id is Exclude<GenreId, 'auto'> => id !== 'auto',
);

/** The kind a button carries; 'v' for anything unknown, such as a card minted before kinds existed. */
export function readKind(raw: string | undefined): PostKind | 'x' {
  if (raw === 't' || raw === 'x') return raw;
  return PICKED_GENRES.find((id) => id === raw) ?? 'v';
}

const kindLabel = (kind: PostKind): string =>
  kind === 't' ? '🌐 Translation' : kind === 'v' ? '📣 Post' : `📣 Post · ${GENRES[kind].label}`;

/**
 * `eo:<token>:<code>` (and `ei:<token>` from cards posted before the two
 * buttons were one): ask what kind of post to write. The 🌐 option is offered
 * only when the video arrived with a description to translate.
 */
export async function offerPost(
  env: Env,
  chatId: number,
  callbackId: string,
  token: string,
  session: EditSession,
): Promise<void> {
  const tg = telegram(env.TELEGRAM_BOT_TOKEN);
  const [caption, ran] = await Promise.all([
    loadPostCaption(env, session.assetJobId),
    loadJobSettings(env, session.assetJobId),
  ]);
  await tg.answerCallbackQuery(callbackId);

  const translatable = originalCaptionOf(caption) !== null;
  const genre = ran?.genre ?? session.settings?.genre ?? 'auto';
  const genres = PICKED_GENRES.map((id) => ({ text: GENRES[id].label, callback_data: `ek:${token}:${id}` }));
  const keyboard: InlineKeyboard = [
    ...(translatable ? [[{ text: '🌐 Translate the description', callback_data: `ek:${token}:t` }]] : []),
    [{ text: genre === 'auto' ? '✨ Auto' : `✨ Auto (${GENRES[genre].label})`, callback_data: `ek:${token}:v` }],
  ];
  for (let i = 0; i < genres.length; i += 2) keyboard.push(genres.slice(i, i + 2));
  keyboard.push([{ text: '✖️ Close', callback_data: `ek:${token}:x` }]);

  const text = [
    '📣 What kind of post?',
    '',
    '✨ Auto writes it from the video; a 🎭 type changes how it leans.',
    ...(translatable ? ["🌐 Translate keeps the video's own description and puts its translation above it."] : []),
  ].join('\n');
  await tg.sendMessage(chatId, text, session.messageId, keyboard);
}

/**
 * One button per saved show, two to a row, with ✅ on the one the text was
 * written from and a 🔄 Auto row once a show has been picked by hand. Each tap
 * writes a fresh card. Empty when no show is saved.
 */
function showKeyboard(token: string, kind: PostKind, shows: Shows, used: string | null, manual: boolean): InlineKeyboard {
  const names = Object.keys(shows).slice(0, MAX_SHOW_BUTTONS);
  if (names.length === 0) return [];
  const buttons = names.map((name) => ({
    text: `${name === used ? '✅ ' : '🎬 '}${name.length > 28 ? `${name.slice(0, 27)}…` : name}`,
    callback_data: `ew:${token}:${showId(name)}:${kind}`,
  }));
  const rows: InlineKeyboard = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (manual) rows.push([{ text: '🔄 Auto', callback_data: `ew:${token}:a:${kind}` }]);
  return rows;
}

/** The written post, or what to tell the user instead. */
type Written = { caption: string; show: string | null; shows: Shows } | { problem: string };

/** Join the parts under Instagram's cap, cutting the body rather than the tail. */
function compose(parts: string[], tail: string): string {
  const body = parts.join('\n\n');
  if (!tail) return body.slice(0, CAPTION_LIMIT);
  if (!body) return tail.slice(0, CAPTION_LIMIT);
  return `${body.slice(0, CAPTION_LIMIT - tail.length - 2).trimEnd()}\n\n${tail}`;
}

async function writeByKind(
  env: Env,
  chatId: number,
  session: EditSession,
  kind: PostKind,
  showPick: string | undefined,
): Promise<Written> {
  const [stored, caption, origin, ran, settings] = await Promise.all([
    loadCues(env, session.assetJobId),
    loadPostCaption(env, session.assetJobId),
    loadPostOrigin(env, session.assetJobId),
    loadJobSettings(env, session.assetJobId),
    loadSettings(env, chatId),
  ]);
  // The chat's current writer, not the one the video was burned under: the
  // writer changes nothing about the video.
  const { writer } = settings;
  const languages = postTextLanguages(env);

  if (kind === 't') {
    const original = originalCaptionOf(caption);
    if (!original) return { problem: 'This video came with no description to translate.' };
    const translations = await Promise.all(languages.map((lang) => translateCaption(env, writer, original, lang)));
    // '' is a language the description is already in; null is one that failed.
    if (translations.every((t) => t === null)) return { problem: 'Could not translate it. Tap 🌐 again to retry.' };
    return { caption: compose(translations.filter((t): t is string => !!t), original), show: null, shows: {} };
  }

  if (!stored) return { problem: 'That video is no longer stored.' };

  // The 🎬 show: the one tapped, or else the one the post's caption names.
  const shows = await loadShows(env, chatId);
  const show =
    showPick && showPick !== 'a'
      ? (Object.keys(shows).find((name) => showId(name) === showPick) ?? null)
      : findShow(shows, [caption, origin?.author]);

  // 'v' leans the way the latest run's 🎭 type did: a re-run rewrites
  // settings.json, the session keeps the first run's.
  const genre: GenreId = kind === 'v' ? (ran?.genre ?? session.settings?.genre ?? 'auto') : kind;

  // What was said, in the language it was said in; the translation stands in
  // only for a video stored before transcripts were kept.
  const source = postSourceOf(
    stored.source?.length ? stored.source : stored.segments,
    caption,
    origin,
    genre,
    show === null ? null : shows[show],
  );
  if (!source) return { problem: 'There is too little speech or text in this video to describe.' };

  const [texts, tags] = await Promise.all([
    Promise.all(languages.map((lang) => writePostText(env, writer, source, lang))),
    writeHashtags(env, writer, source, languages),
  ]);
  if (!texts.some(Boolean)) return { problem: 'Could not write the post. Tap the type again to retry.' };
  return { caption: compose(texts.filter((t): t is string => !!t), tags.join(' ')), show, shows };
}

/**
 * `ek:<token>:<kind>` from the picker, or `ew:<token>:<show>:<kind>` from a
 * card's 🎬 row: write that kind of post and post it on a card of its own,
 * under the message that was tapped.
 *
 * Answered once, before the writing, so the button does not sit spinning; a
 * failure is reported as a message, since the toast is already spent.
 */
export async function writePost(
  env: Env,
  chatId: number,
  messageId: number,
  callbackId: string,
  token: string,
  session: EditSession,
  kind: PostKind | 'x',
  showPick?: string,
): Promise<void> {
  const tg = telegram(env.TELEGRAM_BOT_TOKEN);
  if (kind === 'x') {
    await tg.answerCallbackQuery(callbackId, 'Closed');
    await tg.editMessageText(chatId, messageId, '📣 Closed.');
    return;
  }

  await tg.answerCallbackQuery(callbackId, 'Writing…');

  try {
    const sharing = canShare(env, chatId);
    // The accounts are listed alongside the writing, so they add no wait. A
    // Composio failure costs the post buttons, never the text.
    let composioDown = false;
    const [written, targets] = await Promise.all([
      writeByKind(env, chatId, session, kind, showPick),
      sharing
        ? publishTargets(env).catch((err): Target[] => {
            console.error('[post] could not list accounts:', err);
            composioDown = true;
            return [];
          })
        : Promise.resolve<Target[]>([]),
    ]);

    if ('problem' in written) {
      await tg.sendMessage(chatId, `⚠️ ${written.problem}`, messageId);
      return;
    }

    const notes = composioDown
      ? ['⚠️ Could not reach Composio, so there are no post buttons. Pick the type again to retry.']
      : sharing && targets.length === 0
        ? ['No Instagram, Facebook or LinkedIn account is connected in Composio.']
        : [];
    await sendPostCard(
      env,
      chatId,
      messageId,
      token,
      { caption: written.caption, title: titleOf(written.caption), targets, kind },
      {
        heading: written.show ? `${kindLabel(kind)} · 🎬 ${written.show}` : kindLabel(kind),
        extraRows: showKeyboard(token, kind, written.shows, written.show, showPick !== undefined && showPick !== 'a'),
        notes,
      },
    );
  } catch (err) {
    console.error('[post] could not write the post:', err);
    await tg.sendMessage(chatId, '⚠️ Could not write the post. Tap the type again to retry.', messageId).catch(() => {});
  }
}
