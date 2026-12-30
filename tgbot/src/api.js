import 'dotenv/config';
import axios from 'axios';
import { cleanApiKey } from './db.js';

// ============================================================
// TorBox API Client — Direct API calls (no backend required)
// ============================================================

const BASE_URL = (process.env.TORBOX_API_BASE || 'https://api.torbox.app').replace(/\/$/, '');
const API_VERSION = process.env.TORBOX_API_VERSION || 'v1';
const API_ROOT = `${BASE_URL}/${API_VERSION}`;

// Sliding-window rate limiter per TorBox API key (prevents accidental abuse / bans)
const RATE_WINDOW_MS = 60_000;
const MAX_CALLS_PER_MIN = Math.max(
  1,
  parseInt(process.env.TORBOX_MAX_CALLS_PER_MIN || '20', 10) || 20
);
const apiCallBuckets = new Map(); // apiKey -> number[] (timestamps)

function enforceRateLimit(token) {
  const key = token || '__default__';
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  let timestamps = apiCallBuckets.get(key) || [];
  timestamps = timestamps.filter((ts) => ts > cutoff);

  if (timestamps.length >= MAX_CALLS_PER_MIN) {
    const oldest = timestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
    const err = new Error(
      `⏳ Rate limit reached (${MAX_CALLS_PER_MIN} TorBox API calls/min). Please wait ${retryAfterSec}s and try again.`
    );
    err.isRateLimit = true;
    err.retryAfterSec = retryAfterSec;
    apiCallBuckets.set(key, timestamps);
    throw err;
  }

  timestamps.push(now);
  apiCallBuckets.set(key, timestamps);
}

export function getRateLimitStatus(apiKey) {
  const key = cleanApiKey(apiKey) || '__default__';
  const cutoff = Date.now() - RATE_WINDOW_MS;
  const recent = (apiCallBuckets.get(key) || []).filter((ts) => ts > cutoff);
  return {
    used: recent.length,
    limit: MAX_CALLS_PER_MIN,
    remaining: Math.max(0, MAX_CALLS_PER_MIN - recent.length),
  };
}

export function createApiClient(apiKey) {
  const token = cleanApiKey(apiKey);
  const client = axios.create({
    baseURL: API_ROOT,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'TorBox-TelegramBot/1.0.0',
    },
    timeout: 30000,
  });

  // Enforce sliding-window limit on every outgoing TorBox API call
  client.interceptors.request.use((config) => {
    enforceRateLimit(token);
    return config;
  });

  // Clean error message if TorBox itself responds with HTTP 429
  client.interceptors.response.use(
    (res) => res,
    (err) => {
      if (err?.response?.status === 429) {
        const retry = err.response.headers?.['retry-after'];
        err.isRateLimit = true;
        err.message = retry
          ? `⏳ TorBox rate limit (429). Please wait ${retry}s and try again.`
          : '⏳ TorBox rate limit (429). Please slow down and try again shortly.';
      }
      return Promise.reject(err);
    }
  );

  return {
    // ── User ────────────────────────────────────────────────
    async getMe() {
      const r = await client.get('/api/user/me');
      return r.data;
    },
    async getStats() {
      const r = await client.get('/api/user/stats');
      return r.data;
    },
    async getSubscriptions() {
      const r = await client.get('/api/user/subscriptions');
      return r.data;
    },
    async getTransactions() {
      const r = await client.get('/api/user/transactions');
      return r.data;
    },

    // ── Combined Downloads (Server-side merge/filter/search) ─
    async getDownloadList({ bypassCache = false, files = false, active, cached, type, downloadState, offset, limit } = {}) {
      const params = { bypass_cache: bypassCache, files };
      if (active !== undefined && active !== null) params.active = active;
      if (cached !== undefined && cached !== null) params.cached = cached;
      if (type) params.type = type;
      if (downloadState) params.download_state = downloadState;
      if (offset !== undefined) params.offset = offset;
      if (limit !== undefined) params.limit = limit;
      const r = await client.get('/api/downloads/mylist', { params });
      return r.data;
    },

    async searchDownloads(query, { type, cached, files = false, offset, limit } = {}) {
      const params = { query, files };
      if (type && type !== 'all') params.type = type;
      if (cached !== undefined && cached !== null) params.cached = cached;
      if (offset !== undefined) params.offset = offset;
      if (limit !== undefined) params.limit = limit;
      const r = await client.get('/api/downloads/search', { params });
      return r.data;
    },

    // ── Torrents ─────────────────────────────────────────────
    async getTorrentList(bypassCache = false, files = true) {
      const r = await client.get('/api/torrents/mylist', {
        params: { bypass_cache: bypassCache, files },
      });
      return r.data;
    },

    async getTorrentById(id, { bypassCache = true, files = true } = {}) {
      const r = await client.get('/api/torrents/myitem', {
        params: { id, bypass_cache: bypassCache, files },
      });
      return r.data;
    },

    async createTorrent({ magnet, file, seed = 1, allowZip = true, asQueued = false, addOnlyIfCached = false, name = '' }) {
      const FormData = (await import('form-data')).default;
      const form = new FormData();
      if (magnet) form.append('magnet', magnet);
      if (file) form.append('file', file.data, { filename: file.name, contentType: 'application/x-bittorrent' });
      form.append('seed', String(seed));
      form.append('allow_zip', allowZip ? '1' : '0');
      form.append('as_queued', asQueued ? '1' : '0');
      if (addOnlyIfCached) form.append('add_only_if_cached', '1');
      if (name) form.append('name', name);

      const r = await client.post('/api/torrents/createtorrent', form, {
        headers: {
          ...form.getHeaders(),
          Authorization: `Bearer ${token}`,
        },
        timeout: 60000,
      });
      return r.data;
    },

    async controlTorrent(torrentId, operation) {
      const r = await client.post('/api/torrents/controltorrent', {
        torrent_id: torrentId,
        operation,
      });
      return r.data;
    },

    // FIX: token = apiKey (for CDN auth), torrent_id = the actual ID
    async requestTorrentDl(torrentId, fileId = null, zipLink = true) {
      const params = {
        token,
        torrent_id: torrentId,
        zip_link: zipLink ? 'true' : 'false',
      };
      if (fileId !== null && fileId !== undefined) params.file_id = fileId;
      const r = await client.get('/api/torrents/requestdl', { params });
      return r.data;
    },

    async requestTorrentDlBatch(torrentId, fileIds = []) {
      const r = await client.post(
        '/api/torrents/requestdl/batch',
        { file_ids: fileIds.map(Number) },
        { params: { token, torrent_id: torrentId } }
      );
      return r.data;
    },

    async checkCachedTorrent(hashes) {
      const hashList = Array.isArray(hashes) ? hashes.join(',') : hashes;
      const r = await client.get('/api/torrents/checkcached', {
        params: { hash: hashList, format: 'list', list_files: false },
      });
      return r.data;
    },

    async searchTorrents(query) {
      const r = await client.get('/api/downloads/search', {
        params: { query, type: 'torrent', files: false },
      });
      return r.data;
    },

    // ── Usenet ───────────────────────────────────────────────
    async getUsenetList(bypassCache = false, id = null, files = true) {
      const params = { bypass_cache: bypassCache, files };
      if (id !== null && id !== undefined) params.id = id;
      const r = await client.get('/api/usenet/mylist', { params });
      return r.data;
    },

    async getUsenetById(id, { bypassCache = true, files = true } = {}) {
      const r = await client.get('/api/usenet/myitem', {
        params: { id, bypass_cache: bypassCache, files },
      });
      return r.data;
    },

    async createUsenet({ file, url, name = '', postProcessing = -1 }) {
      const FormData = (await import('form-data')).default;
      const form = new FormData();
      if (file) form.append('file', file.data, { filename: file.name || 'download.nzb', contentType: 'application/x-nzb' });
      if (url) {
        form.append('link', url);
        form.append('url', url);
      }
      if (name) form.append('name', name);
      if (postProcessing !== null && postProcessing !== undefined) {
        form.append('post_processing', String(postProcessing));
      }

      const r = await client.post('/api/usenet/createusenetdownload', form, {
        headers: {
          ...form.getHeaders(),
          Authorization: `Bearer ${token}`,
        },
        timeout: 60000,
      });
      return r.data;
    },

    async controlUsenet(usenetId, operation) {
      const r = await client.post('/api/usenet/controlusenetdownload', {
        usenet_id: usenetId,
        operation,
      });
      return r.data;
    },

    async requestUsenetDl(usenetId, fileId = null, zipLink = false) {
      const params = {
        token,
        usenet_id: usenetId,
      };
      if (zipLink) params.zip_link = 'true';
      if (fileId !== null && fileId !== undefined) params.file_id = fileId;
      const r = await client.get('/api/usenet/requestdl', { params });
      return r.data;
    },

    async requestUsenetDlBatch(usenetId, fileIds = []) {
      const r = await client.post(
        '/api/usenet/requestdl/batch',
        { file_ids: fileIds.map(Number) },
        { params: { token, usenet_id: usenetId } }
      );
      return r.data;
    },

    // ── Web Downloads ────────────────────────────────────────
    async getWebDlList(bypassCache = false, files = true) {
      const r = await client.get('/api/webdl/mylist', {
        params: { bypass_cache: bypassCache, files },
      });
      return r.data;
    },

    async getWebDlById(id, { bypassCache = true, files = true } = {}) {
      const r = await client.get('/api/webdl/myitem', {
        params: { id, bypass_cache: bypassCache, files },
      });
      return r.data;
    },

    async createWebDl({ url, name = '', password = null, asQueued = false, addOnlyIfCached = false }) {
      const FormData = (await import('form-data')).default;
      const form = new FormData();
      if (url) form.append('link', url);
      if (name) form.append('name', name);
      if (password) form.append('password', password);
      if (asQueued) form.append('as_queued', 'true');
      if (addOnlyIfCached) form.append('add_only_if_cached', 'true');

      const r = await client.post('/api/webdl/createwebdownload', form, {
        headers: {
          ...form.getHeaders(),
          Authorization: `Bearer ${token}`,
        },
        timeout: 60000,
      });
      return r.data;
    },

    async controlWebDl(webdlId, operation) {
      const r = await client.post('/api/webdl/controlwebdownload', {
        webdl_id: webdlId,
        operation,
      });
      return r.data;
    },

    // FIX: token = apiKey, web_id = the actual ID
    async requestWebDlDl(webdlId, fileId = null, zipLink = true) {
      const params = {
        token,
        web_id: webdlId,
        zip_link: zipLink ? 'true' : 'false',
      };
      if (fileId !== null && fileId !== undefined) params.file_id = fileId;
      const r = await client.get('/api/webdl/requestdl', { params });
      return r.data;
    },

    async requestWebDlDlBatch(webdlId, fileIds = []) {
      const r = await client.post(
        '/api/webdl/requestdl/batch',
        { file_ids: fileIds.map(Number) },
        { params: { token, web_id: webdlId } }
      );
      return r.data;
    },

    // ── Queued ───────────────────────────────────────────────
    async getQueued(type = 'torrent') {
      const r = await client.get('/api/queued/getqueued', { params: { type } });
      return r.data;
    },

    async controlQueued(queuedId, operation, type = 'torrent') {
      const r = await client.post('/api/queued/controlqueued', {
        queued_id: queuedId,
        operation,
        type,
      });
      return r.data;
    },

    // ── RSS Feeds ─────────────────────────────────────────────
    async getRssFeeds() {
      const r = await client.get('/api/rss/getfeeds');
      return r.data;
    },
    async addRssFeed(url, name = null) {
      let feedName = (name || '').trim();
      if (!feedName) {
        try {
          const parsed = new URL(url);
          feedName = parsed.hostname.replace(/^www\./, '') || 'RSS Feed';
        } catch {
          feedName = 'RSS Feed';
        }
      }
      const r = await client.post('/api/rss/addrss', { url, name: feedName });
      return r.data;
    },
    async controlRssFeed(feedId, operation) {
      const r = await client.post('/api/rss/controlrss', { rss_feed_id: Number(feedId), operation });
      return r.data;
    },

    // ── Notifications ─────────────────────────────────────────
    async getNotifications() {
      const r = await client.get('/api/notifications/mynotifications');
      return r.data;
    },
    async clearNotifications() {
      const r = await client.post('/api/notifications/clear');
      return r.data;
    },

    // ── Search (Server-side across all download types) ────────
    async search(query, type = 'all') {
      const params = { query, files: false };
      if (type && type !== 'all') params.type = type;
      const r = await client.get('/api/downloads/search', { params });
      return r.data;
    },

    // ── Integrations (Gofile & Transfer Jobs) ─────────────────
    async uploadToGofile({ id, type = 'torrent', fileId = null, zip = false, gofileToken = null }) {
      const normalizedType = type === 'webdl' ? 'webdownload' : type;
      const body = {
        id: Number(id),
        type: normalizedType,
        zip: Boolean(zip),
      };
      if (!zip && fileId !== null && fileId !== undefined) {
        body.file_id = Number(fileId);
      }
      if (gofileToken) {
        body.gofile_token = String(gofileToken).trim();
      }
      const r = await client.post('/api/integration/gofile', body);
      return r.data;
    },

    async getIntegrationJob(jobId) {
      const r = await client.get(`/api/integration/job/${encodeURIComponent(jobId)}`);
      return r.data;
    },

    async getIntegrationJobs() {
      const r = await client.get('/api/integration/jobs');
      return r.data;
    },

    async getIntegrationJobsByHash(hash) {
      const r = await client.get(`/api/integration/jobs/${encodeURIComponent(hash)}`);
      return r.data;
    },

    async cancelIntegrationJob(jobId) {
      const r = await client.delete(`/api/integration/job/${encodeURIComponent(jobId)}`);
      return r.data;
    },

    // ── General Stats ─────────────────────────────────────────
    async getGeneralStats() {
      const r = await client.get('/api/stats');
      return r.data;
    },
  };
}

/** Extract infohash from magnet URI */
export function extractHashFromMagnet(magnet) {
  const match = magnet.match(/xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/i);
  return match ? match[1].toUpperCase() : null;
}

/** Extract display name (&dn=) from magnet URI */
export function extractNameFromMagnet(magnet) {
  if (!magnet || typeof magnet !== 'string') return null;
  try {
    const match = magnet.match(/[?&]dn=([^&]+)/i);
    if (match && match[1]) {
      const decoded = decodeURIComponent(match[1].replace(/\+/g, ' ')).trim();
      return decoded || null;
    }
  } catch (_) {}
  return null;
}

/** Is this string a raw infohash (40 hex or 32 base32)? */
export function isInfohash(str) {
  return /^[a-fA-F0-9]{40}$/.test(str) || /^[a-zA-Z2-7]{32}$/.test(str);
}

