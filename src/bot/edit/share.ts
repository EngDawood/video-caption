import { targetLabel, type Target } from '../../social/composio';
import type { PublishJob } from '../../social/publish';
import { escapeHtml, telegram, type InlineKeyboard } from '../telegram';
import type { Env } from '../../types';
import { EDIT_TTL_SECONDS, type EditSession } from './session';

/**
 * The 📣 post card, and 📤 posting the delivered video from it to a social
 * account connected in Composio — an Instagram account (as a Reel), a Facebook
 * Page, a LinkedIn profile. Whatever is connected there gets a button on the
 * card, in a chat that may post (`canShare`); anywhere else the card is the
 * text alone, to copy.
 *
 * Writing the text is `post.ts`; this is the card it lands on. Posting takes a
 * tap on a card the user has just read, never the tap that wrote it:
 * publishing is public and cannot be taken back from here. The card stays up
 * after a post, so one caption can go to several accounts without being
 * written again.
 *
 * The text is the user's to change: a reply to the card with new wording posts
 * a fresh card carrying it, and takes the buttons off the old one so the old
 * wording cannot go out by a stray tap.
 */

/** Instagram's cap on a caption, the tightest of the three. */
export const CAPTION_LIMIT = 2200;

const draftKey = (id: string) => `share:${id}`;

/** Which card a reply is rewriting the text of. Written once per card. */
const cardKey = (chatId: number, messageId: number) => `sharecard:${chatId}:${messageId}`;

interface ShareCard {
  token: string;
  draftId: string;
}

/** What a tap on the card posts. Written once per card, never rewritten. */
export interface ShareDraft {
  caption: string;
  /** Facebook's and LinkedIn's video title. Absent on drafts written before titles were. */
  title?: string;
  /** Empty in a chat that may not post: the card is then the text alone. */
  targets: Target[];
  /** Which 📣 kind wrote it (see `PostKind`); absent on a reply's text and on older drafts. */
  kind?: string;
}

/** How the card reads, beyond the draft itself. */
export interface CardView {
  /** What the box holds, e.g. "🌐 Translation". */
  heading: string;
  /** Rows above the account buttons, such as the 🎬 show row. */
  extraRows?: InlineKeyboard;
  /** Lines under the instructions, such as why there are no account buttons. */
  notes?: string[];
}

/** LinkedIn allows 400; a title longer than a line stops reading as one. */
const TITLE_LIMIT = 100;

/**
 * The title: the caption's first line, which the writer is already told to
 * make the hook. Derived rather than written separately, so a reply that
 * rewrites the text rewrites the title with it and the two cannot drift.
 */
export function titleOf(caption: string): string {
  const line = caption.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '';
  return line.length <= TITLE_LIMIT ? line : `${line.slice(0, TITLE_LIMIT - 1).trimEnd()}…`;
}

/**
 * Whether this chat may post at all. Fails CLOSED, unlike the bot itself: an
 * unset ADMIN_CHAT_ID opens the bot to anyone, and anyone must not be able to
 * post to these accounts. API_KEY signs the link the platforms download from.
 */
export function canShare(env: Env, chatId: number): boolean {
  if (!env.COMPOSIO_API_KEY || !env.API_KEY) return false;
  return (env.ADMIN_CHAT_ID ?? '').split(',').map((id) => id.trim()).includes(String(chatId));
}

/**
 * Park the draft and post the card that offers it: the whole text in one
 * copyable box, and a button per account where posting is allowed. Both
 * records are written once and never rewritten — a changed text is a new draft
 * on a new card.
 */
export async function sendPostCard(
  env: Env,
  chatId: number,
  replyTo: number,
  token: string,
  draft: ShareDraft,
  view: CardView,
): Promise<void> {
  const tg = telegram(env.TELEGRAM_BOT_TOKEN);
  const draftId = crypto.randomUUID().slice(0, 8);
  await env.CAPTION_SETTINGS.put(draftKey(draftId), JSON.stringify(draft), { expirationTtl: EDIT_TTL_SECONDS });

  // Facebook alone can hold an unpublished post, so it alone gets a draft
  // button — Instagram's container just expires unposted, and LinkedIn's API
  // has no draft state at all.
  const keyboard: InlineKeyboard = [
    ...(view.extraRows ?? []),
    ...draft.targets.flatMap((t, i) =>
      t.platform === 'facebook'
        ? [
            [{ text: `${targetLabel(t)} · 🚀 Publish`, callback_data: `eu:${token}:${draftId}:${i}` }],
            [{ text: `${targetLabel(t)} · 📝 Draft`, callback_data: `eu:${token}:${draftId}:${i}d` }],
          ]
        : [[{ text: targetLabel(t), callback_data: `eu:${token}:${draftId}:${i}` }]],
    ),
    [{ text: '✖️ Close', callback_data: `eu:${token}:${draftId}:x` }],
  ];
  const title =
    draft.title && draft.targets.some((t) => t.platform !== 'instagram')
      ? [`Title on Facebook and LinkedIn: <i>${escapeHtml(draft.title)}</i>`, '']
      : [];
  const text = [
    `${escapeHtml(view.heading)} — tap the box to copy it.`,
    '',
    `<pre>${escapeHtml(draft.caption)}</pre>`,
    '',
    ...title,
    draft.targets.length > 0
      ? '✏️ Reply to this message with new text to change it, or tap an account to post it.'
      : '✏️ Reply to this message with new text to change it.',
    ...(view.notes ?? []).map(escapeHtml),
  ].join('\n');
  const card = await tg.sendMessage(chatId, text, replyTo, keyboard, 'HTML');

  await env.CAPTION_SETTINGS.put(cardKey(chatId, card.message_id), JSON.stringify({ token, draftId } satisfies ShareCard), {
    expirationTtl: EDIT_TTL_SECONDS,
  });
}

/**
 * A reply to a 📣 card: its text replaces the draft's. Returns false when the
 * message was not a reply to one, so the caller treats it as ordinary chat.
 * Costs a KV read only for a reply, which ordinary messages are not. Open to
 * every chat — the card is only text where posting is not allowed — and the
 * new card keeps the old one's account buttons, which `canShare` gated when
 * they were listed and `startShare` gates again on the tap.
 */
export async function handleShareReply(
  env: Env,
  chatId: number,
  messageId: number,
  repliedTo: number,
  text: string,
): Promise<boolean> {
  const card = await env.CAPTION_SETTINGS.get<ShareCard>(cardKey(chatId, repliedTo), 'json').catch(() => null);
  if (!card) return false;

  const tg = telegram(env.TELEGRAM_BOT_TOKEN);
  const draft = await env.CAPTION_SETTINGS.get<ShareDraft>(draftKey(card.draftId), 'json').catch(() => null);
  if (!draft) {
    await tg.sendMessage(chatId, '⌛ That card has expired — tap 📣 Post again.', messageId);
    return true;
  }

  // Refused rather than cut: a trimmed text would go out ending mid-sentence.
  const caption = text.trim();
  if (!caption) return false;
  if (caption.length > CAPTION_LIMIT) {
    await tg.sendMessage(
      chatId,
      `⚠️ That is ${caption.length} characters; Instagram allows ${CAPTION_LIMIT}. Shorten it and reply again.`,
      messageId,
    );
    return true;
  }

  await tg.editMessageText(chatId, repliedTo, '✏️ Text changed — use the card below.');
  await sendPostCard(
    env,
    chatId,
    messageId,
    card.token,
    { targets: draft.targets, caption, title: titleOf(caption) },
    { heading: '✏️ Your text' },
  );
  return true;
}

/**
 * `eu:<token>:<draftId>:<n|x|nd>` — post to the n-th target, cancel, or (Facebook
 * only, the trailing 'd') save it there as an unpublished draft instead.
 */
export async function startShare(
  env: Env,
  chatId: number,
  messageId: number,
  callbackId: string,
  draftId: string,
  choice: string,
  session: EditSession,
): Promise<void> {
  const tg = telegram(env.TELEGRAM_BOT_TOKEN);
  // Closing is every chat's; posting is only a chat `canShare` allows.
  if (choice === 'x') {
    await tg.answerCallbackQuery(callbackId, 'Closed');
    await tg.editMessageText(chatId, messageId, '📣 Closed.');
    return;
  }
  if (!canShare(env, chatId)) return void (await tg.answerCallbackQuery(callbackId));

  // A trailing 'd' on the index means the Facebook draft button — see
  // sendPostCard, the only place that suffix is minted.
  const asDraft = choice.endsWith('d');
  const index = Number(asDraft ? choice.slice(0, -1) : choice);

  const draft = await env.CAPTION_SETTINGS.get<ShareDraft>(draftKey(draftId), 'json');
  const target = draft?.targets[index];
  if (!draft || !target) {
    await tg.answerCallbackQuery(callbackId, 'That post has expired — tap 📣 Post again.');
    await tg.editMessageText(chatId, messageId, '⌛ Expired.');
    return;
  }

  // The card stays up, so the same caption can go to one account after
  // another; each post reports on a status line of its own under it.
  await tg.answerCallbackQuery(callbackId, asDraft ? 'Saving…' : 'Posting…');
  const status = await tg.sendMessage(
    chatId,
    asDraft
      ? `⏳ Saving a draft on ${targetLabel(target)}…`
      : `⏳ Posting to ${targetLabel(target)}… this can take a couple of minutes.`,
    messageId,
  );

  // Deterministic per card and account, so a second tap on the same button
  // collides into the same instance instead of posting the video twice. As in
  // `queueRestyle`, the collision is read back rather than matched on the error.
  const id = `share-${draftId}-${choice}`;
  const params: PublishJob = {
    assetJobId: session.assetJobId,
    target,
    caption: draft.caption,
    title: draft.title ?? titleOf(draft.caption),
    chatId,
    statusMessageId: status.message_id,
    // Only Facebook's button carries the 'd' suffix, so this is always false
    // for the other platforms regardless of what a hand-crafted callback claims.
    draft: asDraft && target.platform === 'facebook',
  };
  try {
    await env.PUBLISH_WORKFLOW.create({ id, params });
  } catch (err) {
    const existing = await env.PUBLISH_WORKFLOW.get(id).catch(() => null);
    if (!existing) console.error('[share] could not queue the post:', err);
    await tg.editMessageText(
      chatId,
      status.message_id,
      existing
        ? `↩️ Already sent to ${targetLabel(target)} from this card.`
        : '⚠️ Could not start the post. Tap the button again to retry.',
    );
  }
}
