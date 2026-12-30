// ============================================================
// Handlers: Torrents — with plan gating + private DL links + HTML formatting
// ============================================================
import { createApiClient, extractHashFromMagnet, isInfohash } from '../api.js';
import { getUserApiKey, getCachedPlan, checkPlanFeature, getPrivateChatId, hasPersonalApiKey } from '../session.js';
import { trackDownload, getUserTrackedItemIds, isItemOwnedByUser, updateDownloadStatus, deleteTrackedDownload } from '../db.js';
import { handleGetLink } from '../index.js';
import {
  formatBytes, formatSpeed, formatEta, formatDate, formatRatio,
  statusEmoji, progressBar, truncate, escapeHtml, extractApiError,
  paginate, paginationKeyboard, extractDownloadUrl,
  resolveCleanDownloadName, extractNameFromMagnet, isHashString,
} from '../utils.js';

const PAGE_SIZE = parseInt(process.env.PAGE_SIZE || '5', 10);

// ── List Torrents ─────────────────────────────────────────────
export async function handleTorrentList(bot, msg, page = 0) {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const apiKey = getUserApiKey(userId);
  const loading = await bot.sendMessage(chatId, '⏳ Fetching your torrent list…');

  try {
    const api = createApiClient(apiKey);
    const data = await api.getTorrentList(false, false);
    const userItemIds = await getUserTrackedItemIds(userId, 'torrent');

    const allTorrents = data?.data || [];
    // STRICT: Only show torrents that match this user's MongoDB/SQLite tracked records
    const torrents = allTorrents.filter((t) =>
      userItemIds.has(String(t.id)) || (t.hash && userItemIds.has(String(t.hash).toLowerCase()))
    );

    if (!torrents.length) {
      await bot.editMessageText('📭 No tracked torrents found for your account.\n\nSend a magnet link or .torrent file to add one.', { chat_id: chatId, message_id: loading.message_id });
      return;
    }

    const { items, page: p, totalPages, total } = paginate(torrents, page, PAGE_SIZE);

    let text = `<b>📦 Torrents</b> — Page ${p + 1}/${totalPages} (${total} total)\n\n`;
    const rowBtns = [];

    for (const t of items) {
      const pct = t.progress != null ? t.progress * 100 : 0;
      const status = t.download_state || t.status || 'unknown';
      const cleanName = resolveCleanDownloadName(t, t.name);
      const name = cleanName;
      const size = formatBytes(t.size);
      const isCached = status.toLowerCase().includes('cached') || status.toLowerCase().includes('complete');

      text += `${statusEmoji(status)} <b>${escapeHtml(name)}</b>\n`;
      text += `  🆔 <code>${t.id}</code> | ${escapeHtml(status)} | ${escapeHtml(size)}\n`;
      text += `  <code>${progressBar(pct)}</code>\n`;
      if (t.download_speed) text += `  ⬇ ${escapeHtml(formatSpeed(t.download_speed))}`;
      if (t.eta) text += ` | ⏱ ${escapeHtml(formatEta(t.eta))}`;
      if (t.download_speed || t.eta) text += '\n';
      text += '\n';

      rowBtns.push([
        { text: `${isCached ? '⚡' : statusEmoji(status)} ${truncate(cleanName, 20)}`, callback_data: `torrent_info:${t.id}` },
      ]);
    }

    const keyboard = paginationKeyboard('torrent_list', p, totalPages);
    keyboard.inline_keyboard = [...keyboard.inline_keyboard, ...rowBtns,
      [{ text: '🔄 Refresh', callback_data: `torrent_list:${p}` }]
    ];

    await bot.editMessageText(text, {
      chat_id: chatId, message_id: loading.message_id,
      parse_mode: 'HTML', reply_markup: keyboard,
    });
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Torrent Detail ────────────────────────────────────────────
export async function handleTorrentInfo(bot, chatId, torrentId, userId) {
  const apiKey = getUserApiKey(userId);
  try {
    const api = createApiClient(apiKey);
    const data = await api.getTorrentById(torrentId);
    const items = data?.data;
    const t = Array.isArray(items)
      ? items.find((x) => String(x.id) === String(torrentId))
      : items;

    if (!t) { await bot.sendMessage(chatId, '❌ Torrent not found.'); return; }

    const status = t.download_state || t.status || 'unknown';
    const pct = t.progress != null ? t.progress * 100 : 0;
    const files = Array.isArray(t.files) ? t.files : [];
    const isReady = pct >= 100 || status.toLowerCase().includes('complete') || status.toLowerCase().includes('cached') || status.toLowerCase().includes('seed');
    const cleanName = resolveCleanDownloadName(t, t.name);

    let text = `📋 <b>${escapeHtml(cleanName)}</b>\n\n`;
    text += `🆔 ID: <code>${t.id}</code>\n`;
    text += `${statusEmoji(status)} Status: <code>${escapeHtml(status)}</code>\n`;
    text += `📦 Size: <code>${escapeHtml(formatBytes(t.size))}</code>\n`;
    text += `<code>${progressBar(pct)}</code>\n`;
    if (t.download_speed) text += `⬇ Speed: <code>${escapeHtml(formatSpeed(t.download_speed))}</code>\n`;
    if (t.upload_speed)   text += `⬆ Upload: <code>${escapeHtml(formatSpeed(t.upload_speed))}</code>\n`;
    if (t.eta)            text += `⏱ ETA: <code>${escapeHtml(formatEta(t.eta))}</code>\n`;
    if (t.ratio != null)  text += `⚖ Ratio: <code>${formatRatio(t.ratio)}</code>\n`;
    if (t.seeds != null)  text += `🌱 Seeds: <code>${t.seeds}</code>\n`;
    if (t.peers != null)  text += `👥 Peers: <code>${t.peers}</code>\n`;
    if (t.hash)           text += `🔑 Hash: <code>${escapeHtml(t.hash)}</code>\n`;
    if (t.created_at)     text += `📅 Added: <code>${escapeHtml(formatDate(t.created_at))}</code>\n`;
    if (t.airlocked)      text += `🔒 Airlocked: Yes\n`;
    if (files.length)     text += `\n📁 Files: ${files.length} file${files.length > 1 ? 's' : ''}`;

    const keyboard = {
      inline_keyboard: [
        [
          { text: '⏸ Pause', callback_data: `torrent_ctrl:${t.id}:pause` },
          { text: '▶ Resume', callback_data: `torrent_ctrl:${t.id}:resume` },
          { text: '🔄 Reannounce', callback_data: `torrent_ctrl:${t.id}:reannounce` },
        ],
        ...(isReady ? [
          [{ text: '🔗 Get Download Link (private)', callback_data: `torrent_dl:${t.id}:zip` }],
          [{ text: '📤 Upload to Gofile.io ⚡', callback_data: `gofile:torrent:${t.id}` }],
        ] : []),
        ...(isReady && files.length > 1 ? [[{ text: '📁 List Files', callback_data: `torrent_files:${t.id}` }]] : []),
        [
          { text: '🗑 Delete', callback_data: `torrent_del:${t.id}:confirm` },
          { text: '🔙 Back', callback_data: 'torrent_list:0' },
        ],
      ],
    };

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.sendMessage(chatId, `❌ ${escapeHtml(e)}`, { parse_mode: 'HTML' });
  }
}

// Compute smart unique button label (strips common prefix so episodes stay visible)
function buildSmartFileLabel(name, commonPrefixLen = 0, maxLen = 28) {
  const base = String(name || 'File').split('/').pop() || String(name || 'File');
  // Highlight episode pattern (e.g. S01E01, E05) if present
  const epMatch = base.match(/S\d{1,2}E\d{1,3}(?:[-E]\d{1,3})?/i);
  let trimmed = commonPrefixLen > 6 && base.length > commonPrefixLen + 4
    ? `…${base.slice(commonPrefixLen)}`
    : base;
  if (epMatch && !trimmed.includes(epMatch[0])) {
    const ext = base.includes('.') ? `.${base.split('.').pop()}` : '';
    trimmed = `${epMatch[0]}${ext}`;
  }
  return truncate(trimmed, maxLen);
}

function getCommonPrefixLength(names) {
  if (!Array.isArray(names) || names.length < 2) return 0;
  const bases = names.map((n) => String(n || '').split('/').pop() || '');
  let prefix = bases[0];
  for (let i = 1; i < bases.length; i++) {
    let j = 0;
    while (j < prefix.length && j < bases[i].length && prefix[j] === bases[i][j]) j++;
    prefix = prefix.slice(0, j);
    if (!prefix.length) return 0;
  }
  return prefix.length;
}

// ── List Files for a torrent ──────────────────────────────────
export async function handleTorrentFiles(bot, chatId, torrentId, userId, page = 0, editMessageId = null) {
  const apiKey = getUserApiKey(userId);
  try {
    const api = createApiClient(apiKey);
    const data = await api.getTorrentById(torrentId);
    const items = data?.data;
    const t = Array.isArray(items) ? items.find((x) => String(x.id) === String(torrentId)) : items;
    const files = Array.isArray(t?.files) ? t.files : [];

    if (!files.length) {
      const msg = 'ℹ️ No individual file list available. Use zip link to get everything.';
      if (editMessageId) {
        await bot.editMessageText(msg, { chat_id: chatId, message_id: editMessageId }).catch(() => {});
      } else {
        await bot.sendMessage(chatId, msg);
      }
      return;
    }

    const pageSize = 8;
    const totalPages = Math.ceil(files.length / pageSize);
    const p = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const startIdx = p * pageSize;
    const pageFiles = files.slice(startIdx, startIdx + pageSize);
    const commonPrefixLen = getCommonPrefixLength(pageFiles.map((f) => f.short_name || f.name || ''));

    const cleanFilesName = resolveCleanDownloadName(t, t?.name || 'Torrent');
    let text = `📁 <b>${escapeHtml(cleanFilesName)}</b>\n`;
    text += `📄 Files: <b>${files.length}</b> • Page: <b>${p + 1}/${totalPages}</b>\n\n`;
    const btns = [];

    pageFiles.forEach((f, i) => {
      const globalIdx = startIdx + i + 1;
      const fullFname = f.name || f.short_name || `File ${globalIdx}`;
      const shortLabel = buildSmartFileLabel(f.short_name || fullFname, commonPrefixLen, 24);
      const size = formatBytes(f.size);

      text += `<b>${globalIdx}.</b> <code>${escapeHtml(fullFname)}</code>\n`;
      text += `└ 📦 Size: <code>${escapeHtml(size)}</code>\n\n`;
      btns.push([
        {
          text: `🔗 #${globalIdx} ${shortLabel} (${size})`,
          callback_data: `torrent_dl:${torrentId}:${f.id}`,
        },
      ]);
    });

    const navRow = [];
    if (p > 0) navRow.push({ text: '⬅️ Prev', callback_data: `torrent_files:${torrentId}:${p - 1}` });
    if (totalPages > 1) navRow.push({ text: `Page ${p + 1}/${totalPages}`, callback_data: `torrent_files:${torrentId}:${p}` });
    if (p < totalPages - 1) navRow.push({ text: 'Next ➡️', callback_data: `torrent_files:${torrentId}:${p + 1}` });
    if (navRow.length) btns.push(navRow);

    btns.push([
      { text: '📦 All (ZIP)', callback_data: `torrent_dl:${torrentId}:zip` },
      { text: '📤 Gofile', callback_data: `gofile:torrent:${torrentId}` },
    ]);
    btns.push([{ text: '🔙 Back', callback_data: `torrent_info:${torrentId}` }]);

    const opts = { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: btns } };
    if (editMessageId) {
      await bot.editMessageText(text, { chat_id: chatId, message_id: editMessageId, ...opts }).catch(async (err) => {
        const desc = err?.response?.body?.description || err?.message || '';
        if (!/message is not modified/i.test(desc)) {
          await bot.sendMessage(chatId, text, opts);
        }
      });
    } else {
      await bot.sendMessage(chatId, text, opts);
    }
  } catch (err) {
    const e = extractApiError(err);
    await bot.sendMessage(chatId, `❌ ${escapeHtml(e)}`, { parse_mode: 'HTML' });
  }
}

// ── Get Download Link — ALWAYS sent as private DM ─────────────
export async function handleTorrentDl(bot, chatId, torrentId, fileIdOrZip, userId) {
  const apiKey = getUserApiKey(userId);
  const privateChatId = getPrivateChatId(userId);
  const isZip = fileIdOrZip === 'zip';
  const fileId = isZip ? null : fileIdOrZip;

  const notifyPublic = chatId !== userId && privateChatId && privateChatId !== chatId;
  if (notifyPublic) {
    await bot.sendMessage(chatId, `🔐 Sending your download link privately — check your DMs with me!`);
  }

  const targetChat = privateChatId || chatId;
  const loading = await bot.sendMessage(targetChat, '🔗 Generating your private download link…');

  try {
    const api = createApiClient(apiKey);
    const result = await api.requestTorrentDl(Number(torrentId), fileId ? Number(fileId) : null, isZip);
    const link = extractDownloadUrl(result);

    if (link && typeof link === 'string') {
      const gofileBtn = { text: '📤 Upload to Gofile.io ⚡', callback_data: `gofile:torrent:${torrentId}` };
      await bot.editMessageText(
        `🔗 <b>Your Download Link</b>\n\n` +
        `⚠️ <i>This link is for YOU only. Do not share it.</i>\n\n` +
        `${escapeHtml(link)}\n\n` +
        `🕐 <i>Link expires after use or in ~1 hour</i>`,
        {
          chat_id: targetChat,
          message_id: loading.message_id,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[gofileBtn]] },
        }
      );
    } else {
      const reason = result?.detail || result?.error || 'Could not generate link';
      await bot.editMessageText(`❌ ${escapeHtml(reason)}`, { chat_id: targetChat, message_id: loading.message_id, parse_mode: 'HTML' });
    }
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: targetChat, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Control Torrent ───────────────────────────────────────────
export async function handleTorrentControl(bot, chatId, torrentId, operation, userId) {
  const apiKey = getUserApiKey(userId);
  const opEmoji = { pause: '⏸', resume: '▶️', reannounce: '🔄', delete: '🗑' };
  const loading = await bot.sendMessage(chatId, `${opEmoji[operation] || '⚙️'} Sending <code>${operation}</code>…`, { parse_mode: 'HTML' });

  try {
    const api = createApiClient(apiKey);
    const result = await api.controlTorrent(Number(torrentId), operation);
    const ok = result?.success;
    const msg = result?.detail || result?.data || (ok ? 'Done!' : 'Failed.');
    await bot.editMessageText(`${ok ? '✅' : '❌'} ${escapeHtml(String(msg))}`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Delete Torrent ────────────────────────────────────────────
export async function handleTorrentDelete(bot, chatId, torrentId, userId) {
  const apiKey = getUserApiKey(userId);
  const loading = await bot.sendMessage(chatId, `🗑 Deleting torrent <code>${torrentId}</code>…`, { parse_mode: 'HTML' });
  try {
    const api = createApiClient(apiKey);
    const result = await api.controlTorrent(Number(torrentId), 'delete');
    const ok = result?.success;
    if (ok) {
      await deleteTrackedDownload(userId, torrentId, 'torrent').catch(() => {});
    }
    await bot.editMessageText(`${ok ? '✅ Deleted.' : `❌ ${escapeHtml(result?.detail || 'Failed.')}`}`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Add Magnet ────────────────────────────────────────────────
export async function handleAddMagnet(bot, chatId, magnet, userId) {
  const apiKey = getUserApiKey(userId);
  const plan = getCachedPlan(userId);

  if (plan === 0) {
    const hash = extractHashFromMagnet(magnet);
    if (hash) {
      const loading = await bot.sendMessage(chatId, '🆓 Free plan: Checking if torrent is cached…');
      try {
        const api = createApiClient(apiKey);
        const cacheResult = await api.checkCachedTorrent(hash);
        const cached = cacheResult?.data;
        const isCached = (Array.isArray(cached) && cached.length > 0) ||
          (cached && typeof cached === 'object' && Object.keys(cached).length > 0);

        if (!isCached) {
          await bot.editMessageText(
            `🚫 <b>Free Plan Restriction</b>\n\nThis torrent is <b>not cached</b> on TorBox.\n\n` +
            `Free users can only add ⚡ cached torrents.\n` +
            `Upgrade to Essential or higher: https://torbox.app/subscription`,
            { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' }
          );
          return;
        }
        await bot.editMessageText('⚡ Cached! Adding torrent…', { chat_id: chatId, message_id: loading.message_id });
      } catch (_) {}
    }
  }

  const loading2 = await bot.sendMessage(chatId, '🧲 Adding magnet link…');
  try {
    const api = createApiClient(apiKey);
    const dnName = extractNameFromMagnet(magnet);
    const result = await api.createTorrent({ magnet, name: dnName || '' });
    const ok = result?.success;
    const torrentId = result?.data?.torrent_id || result?.data?.id || result?.torrent_id || result?.id;
    let tItem = null;
    if (torrentId) {
      const tInfo = await api.getTorrentById(torrentId).catch(() => null);
      tItem = Array.isArray(tInfo?.data) ? tInfo.data.find(x => String(x.id) === String(torrentId)) : tInfo?.data || result?.data;
    }
    const finalName = resolveCleanDownloadName(tItem, dnName || result?.data?.name, magnet);
    if (ok && torrentId) trackDownload(userId, torrentId, 'torrent', finalName);
    
    if (ok && torrentId) {
      const isReady = tItem?.download_finished || tItem?.cached || tItem?.progress >= 1 || (tItem?.download_state && String(tItem.download_state).toLowerCase().includes('complete'));

      if (isReady) {
        await updateDownloadStatus(userId, torrentId, 'torrent', 'completed', true, finalName).catch(() => {});
        const replyMarkup = {
          inline_keyboard: [
            [
              { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` },
              { text: '📁 List Files', callback_data: `torrent_files:${torrentId}` }
            ],
            [{ text: '📋 View Details', callback_data: `torrent_info:${torrentId}` }]
          ]
        };
        await bot.editMessageText(
          `⚡ <b>Instant Download Ready! (Cached)</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId}</code>\n\n` +
          `🎉 <i>Content is cached on TorBox! Sending your link…</i>`,
          { chat_id: chatId, message_id: loading2.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
        );
        await handleGetLink(bot, chatId, userId, 'torrent', torrentId);
        return;
      }
    }

    const replyMarkup = (ok && torrentId) ? {
      inline_keyboard: [[
        { text: '📋 View Details', callback_data: `torrent_info:${torrentId}` },
        { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` }
      ]]
    } : undefined;

    await bot.editMessageText(
      ok
        ? `✅ <b>Torrent Added!</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId || 'N/A'}</code>\n\n` +
          `🔄 <i>I will monitor this and auto-notify you when it's ready.</i>`
        : `❌ ${escapeHtml(result?.detail || result?.error || 'Failed to add torrent')}`,
      { chat_id: chatId, message_id: loading2.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
    );
  } catch (err) {
    const e = extractApiError(err);
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading2.message_id, parse_mode: 'HTML' });
  }
}

// ── Add Cached Only (/addcached) ──────────────────────────────
export async function handleAddCached(bot, chatId, input, userId) {
  const apiKey = getUserApiKey(userId);
  const loading = await bot.sendMessage(chatId, '⚡ Checking cache status…');

  let hash = isInfohash(input) ? input.toUpperCase() : extractHashFromMagnet(input);
  const magnet = input.startsWith('magnet:') ? input : null;

  if (!hash) {
    await bot.editMessageText('❌ Invalid input. Send a magnet link or a 40-char infohash.', { chat_id: chatId, message_id: loading.message_id });
    return;
  }

  try {
    const api = createApiClient(apiKey);
    const cacheResult = await api.checkCachedTorrent(hash);
    const cached = cacheResult?.data;
    const isCached = (Array.isArray(cached) && cached.length > 0) ||
      (cached && typeof cached === 'object' && Object.keys(cached).length > 0);

    if (!isCached) {
      await bot.editMessageText(
        `❌ <b>Not Cached</b>\n\nHash <code>${escapeHtml(hash)}</code> is not available on TorBox's cache.\n\n` +
        `It would need to be downloaded from scratch (requires Essential plan).\n\n` +
        `💡 Tip: Try a different release or check later.`,
        { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' }
      );
      return;
    }

    await bot.editMessageText('⚡ <b>Cached!</b> Adding to your TorBox…', { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });

    const addMagnet = magnet || `magnet:?xt=urn:btih:${hash}`;
    const dnName = extractNameFromMagnet(addMagnet);
    const result = await api.createTorrent({ magnet: addMagnet, addOnlyIfCached: true, name: dnName || '' });
    const ok = result?.success;
    const torrentId = result?.data?.torrent_id || result?.data?.id || result?.torrent_id || result?.id;
    let tItem = null;
    if (torrentId) {
      const tInfo = await api.getTorrentById(torrentId).catch(() => null);
      tItem = Array.isArray(tInfo?.data) ? tInfo.data.find(x => String(x.id) === String(torrentId)) : tInfo?.data || result?.data;
    }
    const finalName = resolveCleanDownloadName(tItem, dnName || result?.data?.name, addMagnet);
    if (ok && torrentId) trackDownload(userId, torrentId, 'torrent', finalName);

    if (ok && torrentId) {
      const isReady = tItem?.download_finished || tItem?.cached || tItem?.progress >= 1 || (tItem?.download_state && String(tItem.download_state).toLowerCase().includes('complete'));

      if (isReady) {
        await updateDownloadStatus(userId, torrentId, 'torrent', 'completed', true, finalName).catch(() => {});
        const replyMarkup = {
          inline_keyboard: [
            [
              { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` },
              { text: '📁 List Files', callback_data: `torrent_files:${torrentId}` }
            ],
            [{ text: '📋 View Details', callback_data: `torrent_info:${torrentId}` }]
          ]
        };
        await bot.editMessageText(
          `⚡ <b>Added from Cache! Ready for Download</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId}</code>\n\n` +
          `🎉 <i>Instant download ready! Generating your link…</i>`,
          { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
        );
        await handleGetLink(bot, chatId, userId, 'torrent', torrentId);
        return;
      }
    }

    const replyMarkup = (ok && torrentId) ? {
      inline_keyboard: [[
        { text: '📋 View Details', callback_data: `torrent_info:${torrentId}` },
        { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` }
      ]]
    } : undefined;

    await bot.editMessageText(
      ok
        ? `✅ <b>Added from Cache!</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId || 'N/A'}</code>\n\n` +
          `⚡ <i>No waiting — content is cached on TorBox.</i>`
        : `❌ ${escapeHtml(result?.detail || result?.error || 'Failed to add')}`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
    );
  } catch (err) {
    const e = extractApiError(err);
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Check Cached ──────────────────────────────────────────────
export async function handleCheckCached(bot, chatId, input, userId) {
  const apiKey = getUserApiKey(userId);
  const hash = isInfohash(input) ? input.toUpperCase() : extractHashFromMagnet(input);

  if (!hash) {
    await bot.sendMessage(chatId, '❌ Invalid input. Send a 40-char infohash or magnet link.');
    return;
  }

  const loading = await bot.sendMessage(chatId, '🔍 Checking TorBox cache…');
  try {
    const api = createApiClient(apiKey);
    const result = await api.checkCachedTorrent(hash);
    const cached = result?.data;
    const isCached = (Array.isArray(cached) && cached.length > 0) ||
      (cached && typeof cached === 'object' && Object.keys(cached).length > 0);

    let text = `🔍 <b>Cache Check</b>\n\nHash: <code>${escapeHtml(hash)}</code>\n\n`;
    if (isCached) {
      const fileCount = Array.isArray(cached) ? cached.length : Object.keys(cached).length;
      text += `⚡ <b>CACHED</b> — Instantly available!\n`;
      if (fileCount) text += `📁 ${fileCount} file${fileCount > 1 ? 's' : ''} available\n`;
      text += `\n<i>This torrent can be added from cache.</i>`;
    } else {
      text += `❌ <b>NOT CACHED</b>\n\n<i>This torrent needs to be downloaded from scratch.</i>\n`;
      text += `<i>(Requires Essential plan or higher)</i>`;
    }

    const keyboard = isCached ? {
      inline_keyboard: [[{ text: '⚡ Add from Cache', callback_data: `addcached:${hash}` }]],
    } : undefined;

    await bot.editMessageText(text, {
      chat_id: chatId, message_id: loading.message_id,
      parse_mode: 'HTML', reply_markup: keyboard,
    });
  } catch (err) {
    const e = err.response?.data?.detail || err.response?.data?.error || err.message;
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}

// ── Add .torrent file ─────────────────────────────────────────
export async function handleAddTorrentFile(bot, chatId, fileBuffer, fileName, userId) {
  const apiKey = getUserApiKey(userId);
  const loading = await bot.sendMessage(chatId, '📤 Uploading torrent to TorBox…');
  try {
    const api = createApiClient(apiKey);
    const cleanFileName = fileName ? String(fileName).replace(/\.torrent$/i, '') : 'Torrent';
    const result = await api.createTorrent({ file: { data: fileBuffer, name: fileName }, name: cleanFileName });
    const ok = result?.success;
    const torrentId = result?.data?.torrent_id || result?.data?.id || result?.torrent_id || result?.id;
    let tItem = null;
    if (torrentId) {
      const tInfo = await api.getTorrentById(torrentId).catch(() => null);
      tItem = Array.isArray(tInfo?.data) ? tInfo.data.find(x => String(x.id) === String(torrentId)) : tInfo?.data || result?.data;
    }
    const finalName = resolveCleanDownloadName(tItem, cleanFileName);
    if (ok && torrentId) trackDownload(userId, torrentId, 'torrent', finalName);

    if (ok && torrentId) {
      const isReady = tItem?.download_finished || tItem?.cached || tItem?.progress >= 1 || (tItem?.download_state && String(tItem.download_state).toLowerCase().includes('complete'));

      if (isReady) {
        await updateDownloadStatus(userId, torrentId, 'torrent', 'completed', true, finalName).catch(() => {});
        const replyMarkup = {
          inline_keyboard: [
            [
              { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` },
              { text: '📁 List Files', callback_data: `torrent_files:${torrentId}` }
            ],
            [{ text: '📋 View Details', callback_data: `torrent_info:${torrentId}` }]
          ]
        };
        await bot.editMessageText(
          `⚡ <b>Instant Download Ready! (Cached)</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId}</code>\n\n` +
          `🎉 <i>Content is cached on TorBox! Sending your link…</i>`,
          { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
        );
        await handleGetLink(bot, chatId, userId, 'torrent', torrentId);
        return;
      }
    }

    const replyMarkup = (ok && torrentId) ? {
      inline_keyboard: [[
        { text: '📋 View Details', callback_data: `torrent_info:${torrentId}` },
        { text: '🔗 Get Link', callback_data: `getlink:torrent:${torrentId}` }
      ]]
    } : undefined;

    await bot.editMessageText(
      ok
        ? `✅ <b>Torrent Uploaded!</b>\n\n` +
          `📋 <b>Name:</b> ${escapeHtml(finalName)}\n` +
          `🆔 <b>Torrent ID:</b> <code>${torrentId || 'N/A'}</code>\n\n` +
          `🔄 <i>I will monitor this and auto-notify you when it's ready.</i>`
        : `❌ ${escapeHtml(result?.detail || result?.error || 'Failed')}`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML', reply_markup: replyMarkup }
    );
  } catch (err) {
    const e = extractApiError(err);
    await bot.editMessageText(`❌ ${escapeHtml(e)}`, { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML' });
  }
}
