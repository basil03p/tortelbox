// ============================================================
// Handlers: Newznab / NZBHydra2 (Owner Only)
// - /setnzb <url> <api_key>   Configure NZBHydra2 / Newznab API
// - /delnzb                   Remove saved Newznab config
// - /nzbsearch <query>        Search NZBHydra2, get NZB backup & send to TorBox
// ============================================================
import {
  getUserNewznab,
  setUserNewznab,
  removeUserNewznab,
  getCachedPlan,
  checkPlanFeature,
  sessions,
} from '../session.js';
import { cleanApiKey } from '../db.js';
import {
  normalizeNewznabUrl,
  verifyNewznab,
  searchNewznab,
  downloadNzb,
} from '../newznab.js';
import { handleAddNzbFile } from './usenet.js';
import { truncate, escapeHtml, formatBytes, formatDate } from '../utils.js';

const PAGE_SIZE = 5;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 min
const searchCache = new Map();
let searchSeq = 1;

const CATEGORY_TABS = [
  { key: 'search',   label: 'All' },
  { key: 'movie',    label: '🎬' },
  { key: 'tvsearch', label: '📺' },
  { key: 'music',    label: '🎵' },
  { key: 'book',     label: '📚' },
];

const CATEGORY_LABEL = {
  search: 'All',
  movie: 'Movies',
  tvsearch: 'TV',
  music: 'Audio',
  book: 'Books',
};

function cleanupSearchCache() {
  const now = Date.now();
  for (const [id, entry] of searchCache.entries()) {
    if (now > entry.expiresAt) searchCache.delete(id);
  }
}

setInterval(cleanupSearchCache, 5 * 60 * 1000).unref?.();

function createSearchId() {
  searchSeq = (searchSeq + 1) % 1_000_000;
  return `${Date.now().toString(36).slice(-4)}${searchSeq.toString(36)}`;
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return `${key.slice(0, 2)}****`;
  return `${key.slice(0, 4)}${'*'.repeat(Math.min(10, Math.max(4, key.length - 8)))}${key.slice(-4)}`;
}

function formatAge(pubDate) {
  if (!pubDate) return '';
  const ts = Date.parse(pubDate);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  if (diffSec < 86400 * 365) return `${Math.floor(diffSec / 86400)}d`;
  return formatDate(pubDate);
}

function getSourceHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return 'NZBHydra2';
  }
}

async function sendNzbBackup(bot, chatId, item, dl) {
  const via = item.indexer ? `via ${item.indexer}` : 'via NZBHydra2';
  const caption =
    `📄 <b>NZB Backup</b>\n` +
    `<b>${escapeHtml(truncate(item.title, 180))}</b>\n` +
    `📦 ${escapeHtml(formatBytes(item.size))} • ${escapeHtml(via)}`;
  try {
    await bot.sendDocument(
      chatId,
      dl.buffer,
      { caption, parse_mode: 'HTML' },
      { filename: dl.fileName, contentType: 'application/x-nzb' }
    );
    return true;
  } catch (err) {
    console.warn('⚠️ Failed to send NZB backup document:', err.message);
    return false;
  }
}

// ── /setnzb [url] [api_key] (Owner Only) ──────────────────────
export async function handleSetNewznab(bot, msg, rawArgs = '') {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const trimmed = String(rawArgs || '').trim();

  if (!trimmed) {
    const existing = getUserNewznab(userId);
    sessions.set(userId, { awaitingInput: 'setnzb' });

    let text = `📰 <b>Configure Newznab / NZBHydra2 (Owner Only)</b>\n\n`;
    if (existing?.source === 'personal') {
      text += `Current: <code>${escapeHtml(existing.url)}</code>\n`;
      text += `API Key: <code>${escapeHtml(maskKey(existing.api_key))}</code>\n\n`;
    } else if (existing?.source === 'env') {
      text += `Current: <i>Using env default (${escapeHtml(getSourceHost(existing.url))})</i>\n\n`;
    } else {
      text += `Current: <i>Not configured</i>\n\n`;
    }

    text +=
      `Send your NZBHydra2/Newznab URL and API key separated by a space:\n` +
      `<code>/setnzb https://hydra.example.com YOUR_API_KEY</code>\n\n` +
      `<i>In NZBHydra2: Config → Main → API key.</i>\n` +
      `<i>To remove personal config: <code>/delnzb</code></i>`;

    await bot.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: { force_reply: true },
    });
    return;
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    await bot.sendMessage(
      chatId,
      `❌ Please provide both URL and API key:\n<code>/setnzb https://hydra.example.com YOUR_API_KEY</code>`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  const rawUrl = parts[0];
  const rawKey = parts.slice(1).join(' ');
  const baseUrl = normalizeNewznabUrl(rawUrl);
  const apiKey = cleanApiKey(rawKey);

  if (!baseUrl) {
    await bot.sendMessage(
      chatId,
      `❌ Invalid URL. Must start with <code>http://</code> or <code>https://</code>.\nExample: <code>/setnzb https://hydra.example.com YOUR_API_KEY</code>`,
      { parse_mode: 'HTML' }
    );
    return;
  }
  if (!apiKey) {
    await bot.sendMessage(chatId, '❌ Invalid API key.', { parse_mode: 'HTML' });
    return;
  }

  const loading = await bot.sendMessage(chatId, `🔍 Testing connection to <code>${escapeHtml(baseUrl)}/api</code>…`, { parse_mode: 'HTML' });
  const check = await verifyNewznab(baseUrl, apiKey);

  if (!check.ok && check.invalid) {
    await bot.editMessageText(
      `❌ <b>Connection Failed</b>\n\n${escapeHtml(check.detail)}\n\nPlease check your URL and NZBHydra2 API key.`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' }
    );
    return;
  }

  setUserNewznab(userId, baseUrl, apiKey);
  if (msg.chat?.type === 'private' && msg.message_id) {
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});
  }

  let text = `✅ <b>Newznab / NZBHydra2 Saved!</b>\n\n`;
  text += `🌐 URL: <code>${escapeHtml(baseUrl)}</code>\n`;
  text += `🔑 API Key: <code>${escapeHtml(maskKey(apiKey))}</code>\n`;
  if (check.ok) {
    if (check.serverTitle) text += `🏷 Server: <b>${escapeHtml(check.serverTitle)}</b>\n`;
    text += `🟢 Verified via <code>/api?t=caps</code>\n`;
  } else {
    text += `⚠️ <i>Could not verify caps (${escapeHtml(check.detail)}). Saved anyway — make sure the bot can reach this URL.</i>\n`;
  }
  text += `\nTry: <code>/nzbsearch anora</code>`;

  await bot.editMessageText(text, {
    chat_id: chatId,
    message_id: loading.message_id,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

// ── /delnzb (Owner Only) ──────────────────────────────────────
export async function handleDelNewznab(bot, msg) {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const existing = getUserNewznab(userId);
  removeUserNewznab(userId);

  if (existing?.source === 'personal') {
    await bot.sendMessage(chatId, '🗑 <b>Personal Newznab / NZBHydra2 config removed.</b>', { parse_mode: 'HTML' });
  } else {
    await bot.sendMessage(chatId, 'ℹ️ You do not have a personal Newznab / NZBHydra2 config saved.', { parse_mode: 'HTML' });
  }
}

// ── Render paginated search results (compact tree style) ──────
function renderSearchPage(searchId, entry, page = 0) {
  const { query, type, items, sourceLabel } = entry;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const start = p * PAGE_SIZE;
  const slice = items.slice(start, start + PAGE_SIZE);

  let text = `🔍 <b>NZB Search:</b> <code>${escapeHtml(truncate(query, 40))}</code>\n`;
  text += `📄 Results: <b>${total}</b> • Page: <b>${p + 1}/${totalPages}</b> • ${escapeHtml(CATEGORY_LABEL[type] || 'All')}`;
  if (sourceLabel) text += ` • via <code>${escapeHtml(sourceLabel)}</code>`;
  text += `\n\n`;

  const buttons = [];

  if (!items.length) {
    text += `📭 <i>No NZB results found for this query/category.</i>`;
  } else {
    slice.forEach((it, idx) => {
      const globalIdx = start + idx;
      const num = globalIdx + 1;
      const sizeStr = it.size ? formatBytes(it.size) : '—';
      const ageStr = formatAge(it.pubDate);
      const via = it.indexer || sourceLabel || 'NZBHydra2';

      text += `<b>${num}.</b> ${escapeHtml(truncate(it.title, 75))}\n`;
      const meta = [`📦 Size: <code>${escapeHtml(sizeStr)}</code>`];
      if (it.grabs) meta.push(`⬇ ${it.grabs}`);
      if (ageStr) meta.push(`🕒 ${escapeHtml(ageStr)}`);
      text += `├ ${meta.join(' • ')}\n`;
      text += `└ 🏷 via <code>${escapeHtml(truncate(via, 30))}</code>\n\n`;

      buttons.push([
        {
          text: `⬇️ #${num} TorBox`,
          callback_data: `nzb_dl:${searchId}:${globalIdx}`,
        },
        {
          text: `📄 #${num} NZB`,
          callback_data: `nzb_get:${searchId}:${globalIdx}`,
        },
      ]);
    });
  }

  // Category filter row
  buttons.push(
    CATEGORY_TABS.map((c) => ({
      text: c.key === type ? `• ${c.label} •` : c.label,
      callback_data: `nzb_cat:${searchId}:${c.key}`,
    }))
  );

  // Navigation row
  const nav = [];
  if (p > 0) nav.push({ text: '⬅️ Prev', callback_data: `nzb_pg:${searchId}:${p - 1}` });
  if (totalPages > 1 && p < totalPages - 1) nav.push({ text: 'Next ➡️', callback_data: `nzb_pg:${searchId}:${p + 1}` });
  nav.push({ text: '❌ Close', callback_data: `nzb_close:${searchId}` });
  buttons.push(nav);

  return { text, replyMarkup: { inline_keyboard: buttons } };
}

// ── /nzbsearch <query> (Owner Only) ───────────────────────────
export async function handleNzbSearch(bot, chatId, userId, query, { type = 'search', editMessageId = null } = {}) {
  const cfg = getUserNewznab(userId);
  if (!cfg) {
    await bot.sendMessage(
      chatId,
      `⚙️ <b>Newznab / NZBHydra2 Not Configured</b>\n\n` +
      `Set your indexer URL and API key first:\n` +
      `<code>/setnzb https://hydra.example.com YOUR_API_KEY</code>\n\n` +
      `<i>In NZBHydra2: Config → Main → API key.</i>`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    sessions.set(userId, { awaitingInput: 'nzbsearch' });
    await bot.sendMessage(chatId, '📰 Send me what you want to search on NZBHydra2:', {
      reply_markup: { force_reply: true },
    });
    return;
  }

  const statusText = `🔍 Searching NZBHydra2 (${CATEGORY_LABEL[type] || 'All'}) for <b>${escapeHtml(truncate(cleanQuery, 40))}</b>…`;
  let messageId = editMessageId;
  if (messageId) {
    await bot.editMessageText(statusText, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }).catch(() => {});
  } else {
    const sent = await bot.sendMessage(chatId, statusText, { parse_mode: 'HTML' });
    messageId = sent.message_id;
  }

  const res = await searchNewznab({
    url: cfg.url,
    apiKey: cfg.api_key,
    query: cleanQuery,
    type,
    limit: 25,
  });

  if (!res.ok) {
    await bot.editMessageText(
      `❌ <b>NZB Search Failed</b>\n\n${escapeHtml(res.detail || 'Could not query indexer.')}`,
      { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }
    );
    return;
  }

  const searchId = createSearchId();
  const entry = {
    userId: String(userId),
    query: cleanQuery,
    type,
    items: res.items,
    sourceLabel: getSourceHost(cfg.url),
    expiresAt: Date.now() + CACHE_TTL_MS,
  };
  searchCache.set(searchId, entry);

  const { text, replyMarkup } = renderSearchPage(searchId, entry, 0);
  await bot.editMessageText(text, {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  }).catch(() => {});
}

// ── Paginate cached NZB search results ────────────────────────
export async function handleNzbPage(bot, chatId, userId, searchId, page = 0, messageId = null) {
  const entry = searchCache.get(searchId);
  if (!entry || Date.now() > entry.expiresAt) {
    await bot.sendMessage(chatId, '⌛ Search results expired. Run <code>/nzbsearch &lt;query&gt;</code> again.', { parse_mode: 'HTML' });
    return;
  }
  if (entry.userId !== String(userId)) return;

  entry.expiresAt = Date.now() + CACHE_TTL_MS;
  const { text, replyMarkup } = renderSearchPage(searchId, entry, page);
  await bot.editMessageText(text, {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  }).catch(() => {});
}

// ── Re-run search with selected category ──────────────────────
export async function handleNzbCategory(bot, chatId, userId, searchId, newType, messageId = null) {
  const entry = searchCache.get(searchId);
  if (!entry || Date.now() > entry.expiresAt) {
    await bot.sendMessage(chatId, '⌛ Search results expired. Run <code>/nzbsearch &lt;query&gt;</code> again.', { parse_mode: 'HTML' });
    return;
  }
  if (entry.userId !== String(userId)) return;
  await handleNzbSearch(bot, chatId, userId, entry.query, { type: newType, editMessageId: messageId });
}

// ── Close / delete search message ─────────────────────────────
export async function handleNzbClose(bot, chatId, userId, searchId, messageId) {
  const entry = searchCache.get(searchId);
  if (entry && entry.userId !== String(userId)) return;
  searchCache.delete(searchId);
  if (messageId) {
    await bot.deleteMessage(chatId, messageId).catch(() => {});
  }
}

// ── Download NZB (send backup to user + optionally add to TorBox) ─
export async function handleNzbDownload(bot, chatId, userId, searchId, idx, { sendToTorbox = true } = {}) {
  if (sendToTorbox) {
    const plan = getCachedPlan(userId);
    const planErr = checkPlanFeature(plan, 'usenet');
    if (planErr) {
      await bot.sendMessage(chatId, planErr, { parse_mode: 'HTML' });
      return;
    }
  }

  const entry = searchCache.get(searchId);
  if (!entry || Date.now() > entry.expiresAt) {
    await bot.sendMessage(chatId, '⌛ Search results expired. Run <code>/nzbsearch &lt;query&gt;</code> again.', { parse_mode: 'HTML' });
    return;
  }
  if (entry.userId !== String(userId)) return;

  const item = entry.items[Number(idx)];
  if (!item) {
    await bot.sendMessage(chatId, '❌ NZB result not found.');
    return;
  }

  const cfg = getUserNewznab(userId);
  if (!cfg) {
    await bot.sendMessage(chatId, '❌ Newznab / NZBHydra2 is not configured. Use <code>/setnzb</code>.', { parse_mode: 'HTML' });
    return;
  }

  const loading = await bot.sendMessage(
    chatId,
    `📥 Fetching NZB${item.indexer ? ` via <code>${escapeHtml(item.indexer)}</code>` : ''}:\n<b>${escapeHtml(truncate(item.title, 65))}</b>…`,
    { parse_mode: 'HTML' }
  );

  const dl = await downloadNzb({
    url: cfg.url,
    apiKey: cfg.api_key,
    id: item.id,
    link: item.link,
    title: item.title,
  });

  if (!dl.ok || !dl.buffer) {
    await bot.editMessageText(
      `❌ <b>NZB Download Failed</b>\n\n${escapeHtml(dl.detail || 'Could not download NZB file.')}`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' }
    );
    return;
  }

  // Always send the .nzb file to the user as backup
  await sendNzbBackup(bot, chatId, item, dl);

  await bot.deleteMessage(chatId, loading.message_id).catch(() => {});

  if (sendToTorbox) {
    await handleAddNzbFile(bot, chatId, dl.buffer, dl.fileName, userId);
  }
}
