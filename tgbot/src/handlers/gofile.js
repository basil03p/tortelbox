// ============================================================
// Handlers: Gofile — TorBox native Gofile integration
// - /setgofile [token]  Set personal Gofile API token
// - /delgofile          Remove saved Gofile API token
// - /gofile <type> <id> Choose ZIP or single file & queue upload
// - /mygofile           View active TorBox Gofile jobs + history
// ============================================================
import { createApiClient } from '../api.js';
import {
  getUserApiKey,
  getUserGofileToken,
  getGlobalGofileToken,
  getGofileTokenInfo,
  hasPersonalGofileToken,
  hasPersonalApiKey,
  setUserGofileToken,
  removeUserGofileToken,
  sessions,
} from '../session.js';
import { saveGofileUpload, getUserGofileUploads, getUserTrackedItemIds, cleanApiKey } from '../db.js';
import { verifyGofileToken, checkGofileContent } from '../gofile.js';
import {
  truncate,
  escapeHtml,
  extractApiError,
  formatBytes,
  formatDate,
  formatSpeed,
  formatEta,
  progressBar,
  resolveCleanDownloadName,
} from '../utils.js';

// In-memory active job pollers and metadata (keyed by job_id string)
const activePollers = new Map();
const jobMetaCache = new Map();

const POLL_INTERVAL_MS = 30_000;
const MAX_POLL_ATTEMPTS = 60; // ~30 minutes at 30s interval

const TYPE_TO_CODE = { torrent: 't', usenet: 'u', webdl: 'w', webdownload: 'w' };
const CODE_TO_TYPE = { t: 'torrent', u: 'usenet', w: 'webdl' };
const TYPE_EMOJI = { torrent: '🧲', usenet: '📰', webdl: '🌐', webdownload: '🌐' };
const TYPE_LABEL = { torrent: 'Torrent', usenet: 'Usenet', webdl: 'Web Download', webdownload: 'Web Download' };

export function normalizeGofileType(type) {
  const raw = String(type || 'torrent').toLowerCase().trim();
  if (CODE_TO_TYPE[raw]) return CODE_TO_TYPE[raw];
  if (raw === 'webdownload' || raw === 'web' || raw === 'webdl') return 'webdl';
  if (raw === 'usenet' || raw === 'nzb') return 'usenet';
  return 'torrent';
}

function toTypeCode(type) {
  return TYPE_TO_CODE[normalizeGofileType(type)] || 't';
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 8) return `${token.slice(0, 2)}****`;
  return `${token.slice(0, 4)}${'*'.repeat(Math.min(12, Math.max(4, token.length - 8)))}${token.slice(-4)}`;
}

function jobStatusEmoji(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'completed') return '✅';
  if (s === 'failed') return '❌';
  if (s === 'uploading') return '⬆️';
  if (s === 'preparing') return '⚙️';
  if (s === 'pending') return '⏳';
  return '📤';
}

function isJobTerminal(status) {
  const s = String(status || '').toLowerCase();
  return s === 'completed' || s === 'failed';
}

function stopJobPoller(jobId) {
  const key = String(jobId);
  const existing = activePollers.get(key);
  if (existing) {
    clearTimeout(existing);
    activePollers.delete(key);
  }
}

async function safeEditOrSend(bot, chatId, messageId, text, replyMarkup = undefined) {
  const opts = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  if (messageId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...opts });
      return messageId;
    } catch (err) {
      const msg = err?.response?.body?.description || err?.message || '';
      if (/message is not modified/i.test(msg)) return messageId;
    }
  }
  const sent = await bot.sendMessage(chatId, text, opts);
  return sent.message_id;
}

async function fetchDownloadItem(api, type, itemId) {
  const normalized = normalizeGofileType(type);
  const idNum = Number(itemId);

  if (normalized === 'torrent') {
    const details = await api.getTorrentById(idNum).catch(() => null);
    const items = details?.data;
    return Array.isArray(items) ? items.find((x) => String(x.id) === String(itemId)) : items;
  }
  if (normalized === 'usenet') {
    const details = await api.getUsenetById(idNum).catch(() => null);
    const items = details?.data;
    const found = Array.isArray(items) ? items.find((x) => String(x.id) === String(itemId)) : items;
    if (found) return found;
    const list = await api.getUsenetList(true).catch(() => null);
    return (list?.data || []).find((x) => String(x.id) === String(itemId)) || null;
  }
  const details = await api.getWebDlById(idNum).catch(() => null);
  const w = details?.data;
  if (w && !Array.isArray(w)) return w;
  const list = await api.getWebDlList(true).catch(() => null);
  return (list?.data || []).find((x) => String(x.id) === String(itemId)) || null;
}

function extractFiles(item) {
  if (!item) return [];
  const raw = Array.isArray(item.files) ? item.files : [];
  return raw.map((f, idx) => ({
    id: f.id ?? idx,
    name: f.short_name || f.name || `File ${idx + 1}`,
    fullName: f.name || f.short_name || `File ${idx + 1}`,
    size: f.size || 0,
  }));
}

function extractJobObject(res) {
  if (!res) return null;
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    return res.data;
  }
  return null;
}

function isOwnerUser(userId) {
  const adminId = process.env.BOT_ADMIN_ID ? String(process.env.BOT_ADMIN_ID).trim() : null;
  return Boolean(adminId && String(userId) === adminId);
}

function buildGofileTokenLine(userId) {
  const info = getGofileTokenInfo(userId);
  if (info.source === 'personal') {
    return `🔐 <b>Gofile Account:</b> Your token (<code>${escapeHtml(maskToken(info.token))}</code>)`;
  }
  if (info.source === 'global') {
    return isOwnerUser(userId)
      ? `🌐 <b>Gofile Account:</b> Global token (<code>${escapeHtml(maskToken(info.token))}</code>)`
      : `🌐 <b>Gofile Account:</b> Global bot account\n<i>Tip: Use <code>/setgofile &lt;token&gt;</code> to upload to your own Gofile account.</i>`;
  }
  return `👤 <b>Gofile Account:</b> Anonymous (no token set)\n<i>Tip: Use <code>/setgofile &lt;token&gt;</code> to upload to your Gofile account.</i>`;
}

// ── /setgofile [token] ────────────────────────────────────────
export async function handleSetGofile(bot, msg, rawToken = '') {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const cleaned = cleanApiKey(rawToken);

  if (!cleaned) {
    const info = getGofileTokenInfo(userId);
    sessions.set(userId, { awaitingInput: 'setgofile' });
    let text = `📤 <b>Set Gofile API Token</b>\n\n`;
    if (info.source === 'personal') {
      text += `Current token: <code>${escapeHtml(maskToken(info.token))}</code> (personal)\n\n`;
    } else if (info.source === 'global') {
      text += isOwnerUser(userId)
        ? `Current token: <code>${escapeHtml(maskToken(info.token))}</code> (global default)\n\n`
        : `Current status: <i>Using global bot Gofile account</i>\n\n`;
    } else {
      text += `Current status: <i>Not set (uploads go to anonymous Gofile)</i>\n\n`;
    }
    text +=
      `Send your Gofile API token as a message now, or run:\n` +
      `<code>/setgofile YOUR_GOFILE_TOKEN</code>\n\n` +
      `Get your token at: https://gofile.io/myProfile\n` +
      `<i>Use <code>/delgofile</code> to remove your saved token.</i>`;

    await bot.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: { force_reply: true },
    });
    return;
  }

  const loading = await bot.sendMessage(chatId, '🔍 Verifying Gofile API token with Gofile…');
  const check = await verifyGofileToken(cleaned);

  if (!check.ok && check.invalid) {
    await bot.editMessageText(
      `❌ <b>Invalid Gofile API Token</b>\n\n${escapeHtml(check.detail || 'Gofile rejected this token.')}\n\n` +
      `Please double-check your API token at https://gofile.io/myProfile and try again.`,
      { chat_id: chatId, message_id: loading.message_id, parse_mode: 'HTML', disable_web_page_preview: true }
    );
    return;
  }

  setUserGofileToken(userId, cleaned);
  // Best-effort delete the user's message containing the raw secret token in private chats
  if (msg.chat?.type === 'private' && msg.message_id) {
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});
  }

  let text = `✅ <b>Gofile API Token Saved!</b>\n\n`;
  text += `🔑 Token: <code>${escapeHtml(maskToken(cleaned))}</code>\n`;
  if (check.ok) {
    if (check.email) text += `📧 Account: <code>${escapeHtml(check.email)}</code>\n`;
    if (check.tier) text += `🏷 Tier: <b>${escapeHtml(check.tier)}</b>\n`;
    text += `\n`;
  } else {
    text += `⚠️ <i>Could not verify with Gofile right now (${escapeHtml(check.detail)}). Token was saved anyway — TorBox will validate it during upload.</i>\n\n`;
  }
  text +=
    `All future TorBox → Gofile uploads will use this Gofile account.\n` +
    `<i>Use <code>/delgofile</code> anytime to remove it.</i>`;

  await bot.editMessageText(text, {
    chat_id: chatId,
    message_id: loading.message_id,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

// ── /delgofile ────────────────────────────────────────────────
export async function handleDelGofile(bot, msg) {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const hadPersonal = hasPersonalGofileToken(userId);
  removeUserGofileToken(userId);

  if (hadPersonal) {
    const hasGlobal = !!getGlobalGofileToken();
    await bot.sendMessage(
      chatId,
      hasGlobal
        ? '🗑 <b>Personal Gofile API Token Removed.</b>\n\nFuture uploads will fall back to the global Gofile token.'
        : '🗑 <b>Gofile API Token Removed.</b>\n\nFuture Gofile uploads will be sent anonymously unless you set a new token with <code>/setgofile &lt;token&gt;</code>.',
      { parse_mode: 'HTML' }
    );
  } else {
    await bot.sendMessage(
      chatId,
      'ℹ️ You do not have a personal Gofile API token saved.',
      { parse_mode: 'HTML' }
    );
  }
}

// ── Step 1: Ask ZIP vs Single File ────────────────────────────
export async function handleGofilePrompt(bot, chatId, userId, type = 'torrent', itemId, editMessageId = null) {
  const apiKey = getUserApiKey(userId);
  const normalized = normalizeGofileType(type);
  const tc = toTypeCode(normalized);
  const loadingMsgId = await safeEditOrSend(
    bot,
    chatId,
    editMessageId,
    `📤 Loading files for ${TYPE_LABEL[normalized]} <code>#${escapeHtml(itemId)}</code>…`
  );

  try {
    const api = createApiClient(apiKey);
    const item = await fetchDownloadItem(api, normalized, itemId);
    const name = item ? resolveCleanDownloadName(item, item.name || `${normalized} #${itemId}`) : `${normalized} #${itemId}`;
    const files = extractFiles(item);

    // Warn early if TorBox shows download is not yet cached/completed
    let stateWarning = '';
    if (item) {
      const state = String(item.download_state || item.status || '').toLowerCase();
      const progress = item.progress != null ? Number(item.progress) : 1;
      const isReady = progress >= 1 || state.includes('complete') || state.includes('cached') || state.includes('seed');
      if (!isReady) {
        stateWarning = `\n⚠️ <i>Status is <code>${escapeHtml(state || 'in progress')}</code> (${Math.round(progress * 100)}%). TorBox requires the download to be cached, otherwise the Gofile job will fail.</i>\n`;
      }
    }

    let text = `📤 <b>Upload to Gofile.io (via TorBox)</b>\n\n`;
    text += `${TYPE_EMOJI[normalized]} <b>${escapeHtml(name)}</b>\n`;
    text += `🆔 ID: <code>${escapeHtml(itemId)}</code> (${TYPE_LABEL[normalized]})\n`;
    if (item?.size) text += `💾 Size: <code>${escapeHtml(formatBytes(item.size))}</code>\n`;
    if (files.length) text += `📁 Files: <b>${files.length}</b>\n`;
    text += `${stateWarning}\n`;
    text += `${buildGofileTokenLine(userId)}\n\n`;
    text += `<b>How do you want to upload?</b>`;

    const buttons = [
      [{ text: '📦 Upload as ZIP (Whole Download)', callback_data: `gf_go:${tc}:${itemId}:zip` }],
    ];

    if (files.length === 1) {
      const f = files[0];
      buttons.push([
        {
          text: `📄 Single File: ${truncate(f.name, 26)}`,
          callback_data: `gf_go:${tc}:${itemId}:f:${f.id}`,
        },
      ]);
    } else if (files.length > 1) {
      buttons.push([
        {
          text: `📄 Choose Single File (${files.length} files)`,
          callback_data: `gf_files:${tc}:${itemId}:0`,
        },
      ]);
    }

    buttons.push([{ text: '❌ Cancel', callback_data: 'cancel' }]);

    await safeEditOrSend(bot, chatId, loadingMsgId, text, { inline_keyboard: buttons });
  } catch (err) {
    await safeEditOrSend(bot, chatId, loadingMsgId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// ── Step 1b: Paginated Single File Picker ─────────────────────
export async function handleGofileFileList(bot, chatId, userId, type, itemId, page = 0, editMessageId = null) {
  const apiKey = getUserApiKey(userId);
  const normalized = normalizeGofileType(type);
  const tc = toTypeCode(normalized);

  try {
    const api = createApiClient(apiKey);
    const item = await fetchDownloadItem(api, normalized, itemId);
    const name = item ? resolveCleanDownloadName(item, item.name || `${normalized} #${itemId}`) : `${normalized} #${itemId}`;
    const files = extractFiles(item);

    if (!files.length) {
      await safeEditOrSend(
        bot,
        chatId,
        editMessageId,
        `ℹ️ No individual file list available for <b>${escapeHtml(name)}</b>.\nYou can upload the whole download as a ZIP instead.`,
        {
          inline_keyboard: [
            [{ text: '📦 Upload as ZIP', callback_data: `gf_go:${tc}:${itemId}:zip` }],
            [{ text: '🔙 Back', callback_data: `gf_menu:${tc}:${itemId}` }],
          ],
        }
      );
      return;
    }

    const pageSize = 8;
    const totalPages = Math.ceil(files.length / pageSize);
    const p = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = p * pageSize;
    const pageFiles = files.slice(startIdx, startIdx + pageSize);

    let text = `📄 <b>Choose File to Upload to Gofile</b>\n`;
    text += `${TYPE_EMOJI[normalized]} <b>${escapeHtml(name)}</b>\n`;
    if (totalPages > 1) text += `<i>Page ${p + 1} of ${totalPages} (${files.length} files)</i>\n`;
    text += `\n`;

    const buttons = [];
    pageFiles.forEach((f, idx) => {
      const globalIdx = startIdx + idx + 1;
      text += `<b>${globalIdx}.</b> <code>${escapeHtml(f.fullName)}</code> (${escapeHtml(formatBytes(f.size))})\n`;
      buttons.push([
        {
          text: `📤 #${globalIdx} ${truncate(f.name, 26)} (${formatBytes(f.size)})`,
          callback_data: `gf_go:${tc}:${itemId}:f:${f.id}`,
        },
      ]);
    });

    if (totalPages > 1) {
      const navRow = [];
      if (p > 0) navRow.push({ text: '◀️ Prev', callback_data: `gf_files:${tc}:${itemId}:${p - 1}` });
      navRow.push({ text: `${p + 1}/${totalPages}`, callback_data: `gf_files:${tc}:${itemId}:${p}` });
      if (p < totalPages - 1) navRow.push({ text: 'Next ▶️', callback_data: `gf_files:${tc}:${itemId}:${p + 1}` });
      buttons.push(navRow);
    }

    buttons.push([{ text: '📦 Upload All as ZIP Instead', callback_data: `gf_go:${tc}:${itemId}:zip` }]);
    buttons.push([{ text: '🔙 Back', callback_data: `gf_menu:${tc}:${itemId}` }]);

    await safeEditOrSend(bot, chatId, editMessageId, text, { inline_keyboard: buttons });
  } catch (err) {
    await safeEditOrSend(bot, chatId, editMessageId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// ── Render a TorBox Transfer Job status card ──────────────────
async function renderJobMessage(job, meta = null, gofileToken = null, { includeGofileCheck = false } = {}) {
  const status = String(job.status || 'pending').toLowerCase();
  const jobId = job.id ?? meta?.jobId;
  const pct = Math.max(0, Math.min(100, Math.round((Number(job.progress) || 0) * 100)));
  const fileName = job.file_name || meta?.name || `Job #${jobId}`;
  const isZip = job.zip ?? meta?.zip ?? false;
  const downloadUrl = job.download_url || null;

  if (status === 'completed' && downloadUrl) {
    let verifyLine = '';
    if (includeGofileCheck) {
      const gfCheck = await checkGofileContent(downloadUrl, gofileToken);
      if (gfCheck.ok) {
        const extra = gfCheck.childrenCount ? ` (${gfCheck.childrenCount} item${gfCheck.childrenCount === 1 ? '' : 's'})` : '';
        verifyLine = `🟢 <b>Gofile API Check:</b> Verified online${extra}\n`;
      } else if (gfCheck.status) {
        verifyLine = `ℹ️ <b>Gofile API Check:</b> <code>${escapeHtml(gfCheck.status)}</code> (normal for free/anonymous tokens)\n`;
      }
    }

    const text =
      `✅ <b>Uploaded to Gofile.io Successfully!</b>\n\n` +
      `📁 <b>File:</b> <code>${escapeHtml(fileName)}</code>\n` +
      `📦 <b>Mode:</b> ${isZip ? 'ZIP Archive' : 'Single File'}\n` +
      `🆔 <b>Job ID:</b> <code>#${escapeHtml(jobId)}</code>\n` +
      verifyLine +
      `🔗 <b>Gofile Link:</b> ${escapeHtml(downloadUrl)}\n\n` +
      `💡 <i>Saved to your history. View anytime via /mygofile</i>`;

    const buttons = [
      [{ text: '🌐 Open Gofile Download Page', url: downloadUrl }],
      [{ text: '🔍 Verify via Gofile API', callback_data: `gf_chk:${jobId}` }],
      [{ text: '📤 View My Gofile Uploads', callback_data: 'mygofile' }],
    ];
    return { text, replyMarkup: { inline_keyboard: buttons } };
  }

  if (status === 'failed') {
    const detail = job.detail || 'Upload failed on TorBox.';
    let hint = '';
    if (/token|auth|gofile/i.test(detail)) {
      hint = `\n\n💡 <i>If using a Gofile token, verify it with <code>/setgofile &lt;token&gt;</code> or remove it with <code>/delgofile</code>.</i>`;
    } else if (/cache|ready|not found/i.test(detail)) {
      hint = `\n\n💡 <i>TorBox requires the download to be cached/completed before uploading to Gofile.</i>`;
    }

    const text =
      `❌ <b>Gofile Upload Failed</b>\n\n` +
      `📁 <b>File:</b> <code>${escapeHtml(fileName)}</code>\n` +
      `🆔 <b>Job ID:</b> <code>#${escapeHtml(jobId)}</code>\n` +
      `📝 <b>Reason:</b> ${escapeHtml(detail)}` +
      hint;

    const buttons = [
      [{ text: '📤 My Gofile Uploads & Jobs', callback_data: 'mygofile' }],
    ];
    return { text, replyMarkup: { inline_keyboard: buttons } };
  }

  // Active states: pending / preparing / uploading
  let elapsedMin = 0;
  const startedAt = job.updated_at || job.created_at || null;
  if (startedAt) {
    const ts = Date.parse(startedAt);
    if (!Number.isNaN(ts)) elapsedMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  }

  let text = `${jobStatusEmoji(status)} <b>Uploading to Gofile.io (TorBox Server-Side)</b>\n\n`;
  text += `📁 <b>File:</b> <code>${escapeHtml(fileName)}</code>\n`;
  text += `📦 <b>Mode:</b> ${isZip ? 'ZIP Archive' : 'Single File'}\n`;
  text += `🆔 <b>Job ID:</b> <code>#${escapeHtml(jobId)}</code>\n`;
  text += `📊 <b>Status:</b> <code>${escapeHtml(status)}</code>\n`;
  text += `<code>${progressBar(pct)}</code>\n`;
  if (job.detail) text += `📝 <i>${escapeHtml(job.detail)}</i>\n`;
  if (elapsedMin >= 1) text += `⏱ <b>Updated:</b> ${elapsedMin}m ago\n`;
  if (includeGofileCheck) {
    const nowTime = new Date().toISOString().slice(11, 19);
    text += `🕒 <b>Checked:</b> <code>${nowTime} UTC</code>\n`;
  }
  if ((status === 'preparing' || status === 'pending') && elapsedMin >= 5) {
    text += `\n⚠️ <i>TorBox has been in <code>${escapeHtml(status)}</code> for ${elapsedMin}m. If it stays stuck, tap Cancel Job and retry (or check your Gofile token / TorBox status).</i>`;
  } else {
    text += `\n<i>TorBox is transferring this in the background — you can check anytime or wait for auto-update.</i>`;
  }

  const buttons = [
    [
      { text: '🔄 Check Status', callback_data: `gf_job:${jobId}` },
      { text: '❌ Cancel Job', callback_data: `gf_cancel:${jobId}` },
    ],
  ];
  return { text, replyMarkup: { inline_keyboard: buttons } };
}

async function persistCompletedJob(userId, job, meta = null) {
  const downloadUrl = job.download_url;
  if (!downloadUrl) return;
  const type = normalizeGofileType(job.type || meta?.type || 'torrent');
  const itemId = meta?.itemId || job.hash || String(job.id);
  const name = job.file_name || meta?.name || `Job #${job.id}`;
  const fileId = job.file_id ?? meta?.fileId ?? null;
  await saveGofileUpload(userId, type, itemId, name, downloadUrl, fileId, String(job.id));
}

// ── Background auto-poller for a queued TorBox job ────────────
function startJobPoller(bot, chatId, messageId, userId, jobId, meta) {
  const key = String(jobId);
  stopJobPoller(key);

  let attempts = 0;
  let lastSignature = '';

  const tick = async () => {
    attempts += 1;
    if (attempts > MAX_POLL_ATTEMPTS) {
      activePollers.delete(key);
      return;
    }

    try {
      const apiKey = getUserApiKey(userId);
      if (!apiKey) {
        activePollers.delete(key);
        return;
      }
      const api = createApiClient(apiKey);
      const res = await api.getIntegrationJob(jobId);
      const job = extractJobObject(res);

      if (!job) {
        activePollers.delete(key);
        return;
      }

      const status = String(job.status || 'pending').toLowerCase();
      const pct = Math.round((Number(job.progress) || 0) * 100);
      const startedAt = job.updated_at || job.created_at || null;
      const elapsedMin = startedAt && !Number.isNaN(Date.parse(startedAt))
        ? Math.floor((Date.now() - Date.parse(startedAt)) / 60_000)
        : 0;
      const stuckBucket = (status === 'preparing' || status === 'pending') && elapsedMin >= 5
        ? Math.floor(elapsedMin / 5)
        : 0;
      const sig = `${status}|${pct}|${job.detail || ''}|${job.download_url || ''}|${stuckBucket}`;

      if (sig !== lastSignature) {
        lastSignature = sig;
        const gofileToken = getUserGofileToken(userId);
        if (status === 'completed' && job.download_url) {
          await persistCompletedJob(userId, job, meta);
          const { text, replyMarkup } = await renderJobMessage(job, meta, gofileToken, { includeGofileCheck: true });
          await safeEditOrSend(bot, chatId, messageId, text, replyMarkup);
          activePollers.delete(key);
          return;
        }
        if (status === 'failed') {
          const { text, replyMarkup } = await renderJobMessage(job, meta, gofileToken);
          await safeEditOrSend(bot, chatId, messageId, text, replyMarkup);
          activePollers.delete(key);
          return;
        }
        const { text, replyMarkup } = await renderJobMessage(job, meta, gofileToken);
        await safeEditOrSend(bot, chatId, messageId, text, replyMarkup);
      }

      if (isJobTerminal(status)) {
        activePollers.delete(key);
        return;
      }
    } catch (err) {
      if (err?.isRateLimit) {
        // Rate limit hit — try again on next 30s tick without noisy edits
        const timer = setTimeout(tick, POLL_INTERVAL_MS);
        if (typeof timer.unref === 'function') timer.unref();
        activePollers.set(key, timer);
        return;
      }
      const httpStatus = err.response?.status;
      // Job was deleted or cancelled
      if (httpStatus === 404) {
        activePollers.delete(key);
        return;
      }
      // Transient errors: keep polling quietly
    }

    const timer = setTimeout(tick, POLL_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    activePollers.set(key, timer);
  };

  const initialTimer = setTimeout(tick, POLL_INTERVAL_MS);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();
  activePollers.set(key, initialTimer);
}

// ── Step 2: Queue upload via TorBox POST /v1/api/integration/gofile
export async function handleGofileStartUpload(bot, chatId, userId, type = 'torrent', itemId, { zip = true, fileId = null } = {}, editMessageId = null) {
  const apiKey = getUserApiKey(userId);
  const gofileToken = getUserGofileToken(userId);
  const normalized = normalizeGofileType(type);

  const loadingMsgId = await safeEditOrSend(
    bot,
    chatId,
    editMessageId,
    `📤 Queueing ${zip ? 'ZIP' : 'single file'} upload to Gofile.io on TorBox…`
  );

  try {
    const api = createApiClient(apiKey);
    const item = await fetchDownloadItem(api, normalized, itemId);
    const baseName = item ? resolveCleanDownloadName(item, item.name || `${normalized}_${itemId}`) : `${normalized}_${itemId}`;
    let displayName = baseName;

    if (zip) {
      displayName = baseName.endsWith('.zip') ? baseName : `${baseName}.zip`;
    } else if (fileId !== null && fileId !== undefined) {
      const files = extractFiles(item);
      const foundFile = files.find((f) => String(f.id) === String(fileId));
      if (foundFile?.name) displayName = foundFile.name;
    }

    const res = await api.uploadToGofile({
      id: Number(itemId),
      type: normalized,
      zip: Boolean(zip),
      fileId: zip ? null : Number(fileId),
      gofileToken: gofileToken || null,
    });

    const jobId = res?.data?.job_id;
    if (!res?.success || jobId === undefined || jobId === null) {
      const reason = res?.detail || res?.error || 'TorBox did not return a job_id.';
      await safeEditOrSend(bot, chatId, loadingMsgId, `❌ <b>Could not queue Gofile upload</b>\n\n${escapeHtml(reason)}`);
      return;
    }

    const meta = {
      jobId: String(jobId),
      type: normalized,
      itemId: String(itemId),
      name: displayName,
      zip: Boolean(zip),
      fileId: zip ? null : Number(fileId),
    };
    jobMetaCache.set(String(jobId), meta);

    const tokenInfo = getGofileTokenInfo(userId);
    const accountLine = tokenInfo.source === 'personal'
      ? `🔐 Account: Your token (<code>${escapeHtml(maskToken(tokenInfo.token))}</code>)`
      : tokenInfo.source === 'global'
        ? (isOwnerUser(userId)
          ? `🌐 Account: Global token (<code>${escapeHtml(maskToken(tokenInfo.token))}</code>)`
          : `🌐 Account: Global bot account`)
        : `👤 Account: Anonymous <i>(set yours with /setgofile)</i>`;

    const queuedText =
      `⏳ <b>Gofile Upload Queued on TorBox!</b>\n\n` +
      `📁 <b>File:</b> <code>${escapeHtml(displayName)}</code>\n` +
      `📦 <b>Mode:</b> ${zip ? 'ZIP Archive' : `Single File (ID: ${escapeHtml(fileId)})`}\n` +
      `${accountLine}\n` +
      `🆔 <b>Job ID:</b> <code>#${escapeHtml(jobId)}</code>\n` +
      `📊 <b>Status:</b> <code>pending</code>\n\n` +
      `<i>TorBox runs the upload in the background. This message will auto-update, or tap Check Status anytime.</i>`;

    await safeEditOrSend(bot, chatId, loadingMsgId, queuedText, {
      inline_keyboard: [
        [
          { text: '🔄 Check Status', callback_data: `gf_job:${jobId}` },
          { text: '❌ Cancel Job', callback_data: `gf_cancel:${jobId}` },
        ],
      ],
    });

    startJobPoller(bot, chatId, loadingMsgId, userId, jobId, meta);
  } catch (err) {
    await safeEditOrSend(bot, chatId, loadingMsgId, `❌ <b>Gofile Upload Failed</b>\n\n${escapeHtml(extractApiError(err))}`);
  }
}

// ── Check specific TorBox integration job status ──────────────
export async function handleCheckGofileJob(bot, chatId, userId, jobId, editMessageId = null, { includeGofileCheck = false } = {}) {
  const apiKey = getUserApiKey(userId);
  const gofileToken = getUserGofileToken(userId);
  const meta = jobMetaCache.get(String(jobId)) || null;

  try {
    const api = createApiClient(apiKey);
    const res = await api.getIntegrationJob(jobId);
    const job = extractJobObject(res);

    if (!job) {
      await safeEditOrSend(
        bot,
        chatId,
        editMessageId,
        `ℹ️ Job <code>#${escapeHtml(jobId)}</code> was not found.\n<i>Completed jobs are deleted after ~7 days; failed jobs after ~1 hour.</i>`
      );
      return;
    }

    const statusLower = String(job.status || '').toLowerCase();
    if (statusLower === 'completed' && job.download_url) {
      stopJobPoller(jobId);
      await persistCompletedJob(userId, job, meta);
    } else if (statusLower === 'failed') {
      stopJobPoller(jobId);
    } else if (editMessageId && !activePollers.has(String(jobId))) {
      // Resume background auto-polling (e.g. after a Render redeploy/restart)
      startJobPoller(bot, chatId, editMessageId, userId, jobId, meta);
    }

    const { text, replyMarkup } = await renderJobMessage(job, meta, gofileToken, {
      includeGofileCheck: true,
    });
    await safeEditOrSend(bot, chatId, editMessageId, text, replyMarkup);
  } catch (err) {
    const httpStatus = err.response?.status;
    if (httpStatus === 404) {
      stopJobPoller(jobId);
      await safeEditOrSend(
        bot,
        chatId,
        editMessageId,
        `ℹ️ Job <code>#${escapeHtml(jobId)}</code> was not found (it may have been cancelled or expired).`
      );
      return;
    }
    await safeEditOrSend(bot, chatId, editMessageId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// ── Cancel / Delete a TorBox integration job ──────────────────
export async function handleCancelGofileJob(bot, chatId, userId, jobId, editMessageId = null) {
  const apiKey = getUserApiKey(userId);
  stopJobPoller(jobId);

  try {
    const api = createApiClient(apiKey);
    const res = await api.cancelIntegrationJob(jobId);
    const ok = res?.success !== false;
    await safeEditOrSend(
      bot,
      chatId,
      editMessageId,
      ok
        ? `🛑 <b>Gofile Job Cancelled</b>\n\nJob <code>#${escapeHtml(jobId)}</code> has been cancelled/deleted on TorBox.`
        : `❌ ${escapeHtml(res?.detail || 'Could not cancel job.')}`,
      { inline_keyboard: [[{ text: '🔄 Back to Jobs', callback_data: 'myjobs_refresh' }]] }
    );
  } catch (err) {
    await safeEditOrSend(bot, chatId, editMessageId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// ── /mygofile — Show token status, live TorBox jobs & history ─
export async function handleMyGofile(bot, msg, editMessageId = null) {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const loadingMsgId = await safeEditOrSend(
    bot,
    chatId,
    editMessageId,
    '⏳ Fetching your Gofile jobs & upload history…'
  );

  try {
    const apiKey = getUserApiKey(userId);
    const api = createApiClient(apiKey);

    const [jobsRes, uploads] = await Promise.all([
      api.getIntegrationJobs().catch(() => null),
      getUserGofileUploads(userId, 15),
    ]);

    const allJobs = Array.isArray(jobsRes?.data) ? jobsRes.data : [];
    const gofileJobs = allJobs.filter((j) =>
      String(j.integration || '').toLowerCase().includes('gofile') ||
      String(j.download_url || '').toLowerCase().includes('gofile.io')
    );

    // Sync any completed Gofile jobs into local history automatically
    for (const j of gofileJobs) {
      if (String(j.status || '').toLowerCase() === 'completed' && j.download_url) {
        await persistCompletedJob(userId, j).catch(() => {});
      }
    }

    const refreshedUploads = gofileJobs.some((j) => String(j.status || '').toLowerCase() === 'completed' && j.download_url)
      ? await getUserGofileUploads(userId, 15)
      : uploads;

    let text = `📤 <b>Gofile.io Uploads & Jobs</b>\n`;
    text += `${buildGofileTokenLine(userId)}\n\n`;

    const btns = [];

    if (gofileJobs.length) {
      text += `<b>🔄 TorBox Gofile Jobs (${gofileJobs.length})</b>\n`;
      gofileJobs.slice(0, 8).forEach((j) => {
        const st = String(j.status || 'pending').toLowerCase();
        const pct = Math.round((Number(j.progress) || 0) * 100);
        const fname = j.file_name || `Job #${j.id}`;
        text += `${jobStatusEmoji(st)} <b>#${j.id}</b> ${escapeHtml(fname)} — <code>${escapeHtml(st)}</code>`;
        if (st === 'uploading' || st === 'preparing') text += ` (${pct}%)`;
        text += `\n`;
        if (j.download_url && st === 'completed') {
          text += `   🔗 ${escapeHtml(j.download_url)}\n`;
        } else if (st === 'failed') {
          btns.push([
            { text: `🔄 Check #${j.id} (failed)`, callback_data: `gf_job:${j.id}` },
            { text: `🗑 Delete #${j.id}`, callback_data: `gf_cancel:${j.id}` },
          ]);
        } else {
          btns.push([
            { text: `🔄 Check #${j.id} (${st})`, callback_data: `gf_job:${j.id}` },
            { text: `❌ Cancel #${j.id}`, callback_data: `gf_cancel:${j.id}` },
          ]);
        }
      });
      text += `\n`;
    }

    if (refreshedUploads && refreshedUploads.length) {
      text += `<b>📁 Saved History (${refreshedUploads.length})</b>\n`;
      refreshedUploads.slice(0, 10).forEach((u, i) => {
        const typeEmoji = TYPE_EMOJI[u.type] || '📦';
        const name = u.name || `Upload #${i + 1}`;
        const dateStr = u.created_at ? formatDate(u.created_at) : '';

        text += `<b>${i + 1}.</b> ${typeEmoji} <b>${escapeHtml(name)}</b>\n`;
        if (dateStr) text += `   📅 ${escapeHtml(dateStr)}\n`;
        text += `   🔗 ${escapeHtml(u.download_page)}\n\n`;
      });
    } else if (!gofileJobs.length) {
      text += `📭 <b>No Gofile uploads or jobs found.</b>\n\nTap 📤 <b>Upload to Gofile.io ⚡</b> on any completed torrent, web download, or usenet item!`;
    }

    btns.push([{ text: '🔄 Refresh', callback_data: 'mygofile_refresh' }]);

    await safeEditOrSend(bot, chatId, loadingMsgId, text, { inline_keyboard: btns });
  } catch (err) {
    await safeEditOrSend(bot, chatId, loadingMsgId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// ── /myjobs — Unified view of ALL ongoing downloads & upload jobs ─
export async function handleMyJobs(bot, msg, editMessageId = null) {
  const userId = msg.from?.id || msg.chat.id;
  const chatId = msg.chat.id;
  const loadingMsgId = await safeEditOrSend(
    bot,
    chatId,
    editMessageId,
    '⏳ Fetching all your active downloads & upload jobs…'
  );

  try {
    const apiKey = getUserApiKey(userId);
    const api = createApiClient(apiKey);
    const isOwner = isOwnerUser(userId);
    const hasOwnKey = hasPersonalApiKey(userId);

    const [combinedRes, jobsRes, tIds, uIds, wIds] = await Promise.all([
      api.getDownloadList({ bypassCache: true, files: false, active: true }).catch(() => null),
      api.getIntegrationJobs().catch(() => null),
      (isOwner || hasOwnKey) ? Promise.resolve(null) : getUserTrackedItemIds(userId, 'torrent'),
      (isOwner || hasOwnKey) ? Promise.resolve(null) : getUserTrackedItemIds(userId, 'usenet'),
      (isOwner || hasOwnKey) ? Promise.resolve(null) : getUserTrackedItemIds(userId, 'webdl'),
    ]);

    let activeDownloads = Array.isArray(combinedRes?.data) ? combinedRes.data : [];
    // Filter out already completed/seeding items — keep truly ongoing downloads
    activeDownloads = activeDownloads.filter((item) => {
      const s = String(item.download_state || item.status || '').toLowerCase();
      const prog = Number(item.progress ?? 0);
      const isOngoing = prog < 1 && !s.includes('complete') && !s.includes('cached') && !s.includes('seed');
      if (!isOngoing) return false;
      if (isOwner || hasOwnKey) return true;
      const dt = item.download_type;
      const idStr = String(item.id);
      const hStr = item.hash ? String(item.hash).toLowerCase() : null;
      if (dt === 'torrent') return tIds.has(idStr) || (hStr && tIds.has(hStr));
      if (dt === 'usenet') return uIds.has(idStr) || (hStr && uIds.has(hStr));
      if (dt === 'webdl') return wIds.has(idStr);
      return false;
    });

    const allJobs = Array.isArray(jobsRes?.data) ? jobsRes.data : [];
    const activeJobs = allJobs.filter((j) => {
      const st = String(j.status || '').toLowerCase();
      return st !== 'completed';
    });

    // Also silently persist any completed Gofile jobs we happened to receive
    for (const j of allJobs) {
      if (String(j.status || '').toLowerCase() === 'completed' && j.download_url && String(j.integration || '').toLowerCase().includes('gofile')) {
        await persistCompletedJob(userId, j).catch(() => {});
      }
    }

    const total = activeDownloads.length + activeJobs.length;
    const btns = [];
    let text = `🔄 <b>My Active Jobs</b> (${total})\n\n`;

    if (!total) {
      text += `🟢 <b>No ongoing downloads or upload jobs right now.</b>\n\n`;
      text += `<i>Use /mydownloads for finished items or /mygofile for Gofile history.</i>`;
    } else {
      if (activeDownloads.length) {
        const grouped = [
          { key: 'torrent', title: '🧲 Torrents', infoPrefix: 'torrent_info', delPrefix: 'torrent_del' },
          { key: 'usenet',  title: '📰 Usenet',   infoPrefix: 'usenet_info',  delPrefix: 'usenet_del' },
          { key: 'webdl',   title: '🌐 WebDL',    infoPrefix: 'webdl_info',   delPrefix: 'webdl_del' },
        ];

        for (const g of grouped) {
          const items = activeDownloads.filter((d) => d.download_type === g.key);
          if (!items.length) continue;
          text += `<b>${g.title} (${items.length})</b>\n`;
          items.slice(0, 8).forEach((d) => {
            const name = resolveCleanDownloadName(d, d.name || `#${d.id}`);
            const st = d.download_state || d.status || 'active';
            const rawPct = Number(d.progress ?? 0);
            const pct = Math.round(rawPct > 1 ? rawPct : rawPct * 100);
            text += `• <b>${escapeHtml(name)}</b>\n`;
            let meta = `  🆔 <code>${d.id}</code> • <code>${escapeHtml(st)}</code> • ${pct}%`;
            if (d.download_speed) meta += ` • ${escapeHtml(formatSpeed(d.download_speed))}`;
            if (d.eta) meta += ` • ETA ${escapeHtml(formatEta(d.eta))}`;
            text += `${meta}\n\n`;
            btns.push([
              { text: `📋 ${g.title.split(' ')[0]} #${d.id}`, callback_data: `${g.infoPrefix}:${d.id}` },
              { text: `❌ Cancel #${d.id}`, callback_data: `${g.delPrefix}:${d.id}:confirm` },
            ]);
          });
        }
      }

      if (activeJobs.length) {
        text += `<b>📤 Transfer Jobs (${activeJobs.length})</b>\n`;
        activeJobs.slice(0, 8).forEach((j) => {
          const st = String(j.status || 'pending').toLowerCase();
          const pct = Math.round((Number(j.progress) || 0) * 100);
          const integ = j.integration ? ` [${j.integration}]` : '';
          const fname = j.file_name || `Job #${j.id}`;
          text += `${jobStatusEmoji(st)} <b>#${j.id}</b>${escapeHtml(integ)} ${escapeHtml(fname)}\n`;
          text += `  Status: <code>${escapeHtml(st)}</code>`;
          if (st === 'uploading' || st === 'preparing') text += ` • ${pct}%`;
          if (j.detail) text += ` • <i>${escapeHtml(j.detail)}</i>`;
          text += `\n\n`;

          btns.push(
            st === 'failed'
              ? [
                  { text: `🔄 Check #${j.id} (failed)`, callback_data: `gf_job:${j.id}` },
                  { text: `🗑 Delete #${j.id}`, callback_data: `gf_cancel:${j.id}` },
                ]
              : [
                  { text: `🔄 Check #${j.id} (${st})`, callback_data: `gf_job:${j.id}` },
                  { text: `❌ Cancel #${j.id}`, callback_data: `gf_cancel:${j.id}` },
                ]
          );
        });
      }
    }

    btns.push([{ text: '🔄 Refresh', callback_data: 'myjobs_refresh' }]);

    await safeEditOrSend(bot, chatId, loadingMsgId, text, { inline_keyboard: btns });
  } catch (err) {
    await safeEditOrSend(bot, chatId, loadingMsgId, `❌ ${escapeHtml(extractApiError(err))}`);
  }
}

// Keep backward-compatible export name if anything references it
export const handleGofileUpload = handleGofilePrompt;
