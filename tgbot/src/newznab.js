// ============================================================
// Newznab / NZBHydra2 API Client
// Supports standard Newznab endpoints:
//   - GET <base>/api?t=caps&apikey=<key>
//   - GET <base>/api?t=search|movie|tvsearch|music|book&q=<query>&apikey=<key>&o=json
//   - GET <base>/api?t=get&id=<guid>&apikey=<key>
// Works with NZBHydra2 JSON responses and standard XML RSS fallback.
// ============================================================
import axios from 'axios';

const MAX_NZB_BYTES = 25 * 1024 * 1024; // 25 MB safety limit

/**
 * Normalize a Newznab / NZBHydra2 base URL.
 * Accepts:
 *   https://hydra.example.com
 *   https://hydra.example.com/
 *   https://hydra.example.com/api
 *   https://host/nzbhydra2/api
 */
export function normalizeNewznabUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let cleaned = rawUrl.trim();
  if (!/^https?:\/\//i.test(cleaned)) return null;
  cleaned = cleaned.replace(/[?#].*$/, '').replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/(api|rss)$/i, '');
  cleaned = cleaned.replace(/\/+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return cleaned;
  } catch {
    return null;
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function getIndexerName(attrs, item = {}) {
  return (
    getNewznabAttr(attrs, 'hydraIndexerName')
    || getNewznabAttr(attrs, 'hydraIndexer')
    || getNewznabAttr(attrs, 'indexer')
    || getNewznabAttr(attrs, 'hydraindexerhost')
    || item.hydraIndexerName
    || item.indexer
    || null
  );
}

function extractXmlError(xmlStr) {
  if (typeof xmlStr !== 'string') return null;
  const match = xmlStr.match(/<error\b([^>]*?)\/?>/i);
  if (!match) return null;
  const attrs = match[1] || '';
  const code = attrs.match(/code=["']([^"']*)["']/i)?.[1] || '';
  const desc = attrs.match(/description=["']([^"']*)["']/i)?.[1] || 'Newznab API error';
  return { code, description: decodeXmlEntities(desc) };
}

function extractJsonError(data) {
  if (!data || typeof data !== 'object') return null;
  const attr = data.error?.['@attributes'] || data.error;
  if (attr && (attr.code || attr.description)) {
    return { code: String(attr.code || ''), description: String(attr.description || 'Newznab API error') };
  }
  return null;
}

function getNewznabAttr(attrs, targetName) {
  if (!Array.isArray(attrs)) return null;
  const key = targetName.toLowerCase();
  for (const a of attrs) {
    const obj = a?.['@attributes'] || a;
    if (String(obj?.name || '').toLowerCase() === key) {
      return obj?.value ?? null;
    }
  }
  return null;
}

function parseJsonItems(data) {
  const rawItems = data?.channel?.item ?? data?.item ?? [];
  const arr = Array.isArray(rawItems) ? rawItems : (rawItems ? [rawItems] : []);
  return arr.map((it) => {
    const attrs = it.attr || it['newznab:attr'] || [];
    const guid = (typeof it.guid === 'object' ? it.guid?.['#text'] : it.guid)
      || getNewznabAttr(attrs, 'guid')
      || it.id
      || '';
    const enc = it.enclosure?.['@attributes'] || it.enclosure || {};
    const size = Number(
      getNewznabAttr(attrs, 'size')
      || it.size
      || enc.length
      || 0
    ) || 0;
    const grabs = Number(getNewznabAttr(attrs, 'grabs') || 0) || 0;
    const indexer = getIndexerName(attrs, it);
    const category = getNewznabAttr(attrs, 'category') || it.category || null;
    const link = it.link || enc.url || '';

    return {
      id: String(guid || ''),
      title: String(it.title || 'Untitled').trim(),
      size,
      grabs,
      pubDate: it.pubDate || null,
      category: category ? String(category) : null,
      indexer: indexer ? String(indexer) : null,
      link: link ? String(link) : null,
    };
  }).filter((x) => x.id || x.link);
}

function parseXmlItems(xmlStr) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xmlStr)) !== null) {
    const block = match[1];
    const title = decodeXmlEntities(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || 'Untitled');
    const guid = decodeXmlEntities(block.match(/<guid\b[^>]*>([\s\S]*?)<\/guid>/i)?.[1] || '');
    const link = decodeXmlEntities(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] || '');
    const pubDate = decodeXmlEntities(block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] || '');
    const encLen = block.match(/<enclosure\b[^>]*length=["'](\d+)["']/i)?.[1];
    const encUrl = block.match(/<enclosure\b[^>]*url=["']([^"']+)["']/i)?.[1];
    const category = decodeXmlEntities(block.match(/<category\b[^>]*>([\s\S]*?)<\/category>/i)?.[1] || '');

    const attrs = {};
    const attrRegex = /<newznab:attr\b[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["']/gi;
    let am;
    while ((am = attrRegex.exec(block)) !== null) {
      attrs[am[1].toLowerCase()] = decodeXmlEntities(am[2]);
    }

    const size = Number(attrs.size || encLen || 0) || 0;
    const grabs = Number(attrs.grabs || 0) || 0;
    const id = guid || attrs.guid || '';
    const finalLink = link || (encUrl ? decodeXmlEntities(encUrl) : '');

    const indexer = attrs.hydraindexername || attrs.hydraindexer || attrs.indexer || attrs.hydraindexerhost || null;
    if (id || finalLink) {
      items.push({
        id,
        title,
        size,
        grabs,
        pubDate: pubDate || null,
        category: category || attrs.category || null,
        indexer,
        link: finalLink || null,
      });
    }
  }
  return items;
}

/**
 * Test connectivity & API key against <base>/api?t=caps&apikey=<key>
 */
export async function verifyNewznab(rawUrl, apiKey) {
  const baseUrl = normalizeNewznabUrl(rawUrl);
  if (!baseUrl) {
    return { ok: false, invalid: true, detail: 'Invalid URL. Use http:// or https:// (e.g. https://hydra.example.com).' };
  }
  const key = String(apiKey || '').trim();
  if (!key) {
    return { ok: false, invalid: true, detail: 'API key is empty.' };
  }

  try {
    const res = await axios.get(`${baseUrl}/api`, {
      params: { t: 'caps', apikey: key },
      responseType: 'text',
      timeout: 15000,
    });

    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const xmlErr = extractXmlError(body);
    if (xmlErr) {
      const isAuth = /^10\d|^20\d/.test(xmlErr.code) || /credential|key|auth|unauthor/i.test(xmlErr.description);
      return { ok: false, invalid: isAuth, detail: `${xmlErr.description}${xmlErr.code ? ` (code ${xmlErr.code})` : ''}` };
    }

    if (/<caps\b/i.test(body) || /<server\b/i.test(body)) {
      const serverTitle = body.match(/<server\b[^>]*title=["']([^"']+)["']/i)?.[1] || null;
      return { ok: true, baseUrl, serverTitle: serverTitle ? decodeXmlEntities(serverTitle) : null };
    }

    // Some servers return JSON if configured
    if (typeof res.data === 'object' && res.data?.server) {
      return { ok: true, baseUrl, serverTitle: res.data.server?.['@attributes']?.title || null };
    }

    return { ok: false, invalid: false, detail: 'Endpoint responded, but did not return Newznab capabilities (<caps>). Check the URL.' };
  } catch (err) {
    const status = err.response?.status;
    const isAuth = status === 401 || status === 403;
    return {
      ok: false,
      invalid: isAuth,
      detail: isAuth
        ? 'Access denied (invalid API key or auth required).'
        : (err.message || 'Could not reach Newznab / NZBHydra2 server.'),
    };
  }
}

/**
 * Query NZBHydra2 / Newznab indexer
 * @param {{ url: string, apiKey: string, query: string, type?: string, limit?: number, cat?: string }} opts
 */
export async function searchNewznab({ url, apiKey, query, type = 'search', limit = 25, cat = null }) {
  const baseUrl = normalizeNewznabUrl(url);
  if (!baseUrl) {
    return { ok: false, items: [], detail: 'Invalid Newznab / NZBHydra2 URL.' };
  }

  const allowedTypes = new Set(['search', 'movie', 'tvsearch', 'music', 'book']);
  const t = allowedTypes.has(type) ? type : 'search';

  const params = {
    t,
    q: String(query || '').trim(),
    apikey: String(apiKey || '').trim(),
    o: 'json',
    limit,
  };
  if (cat) params.cat = cat;

  try {
    const res = await axios.get(`${baseUrl}/api`, {
      params,
      timeout: 30000,
    });

    const data = res.data;

    if (typeof data === 'string') {
      const xmlErr = extractXmlError(data);
      if (xmlErr) return { ok: false, items: [], detail: xmlErr.description };
      return { ok: true, items: parseXmlItems(data) };
    }

    const jsonErr = extractJsonError(data);
    if (jsonErr) return { ok: false, items: [], detail: jsonErr.description };

    return { ok: true, items: parseJsonItems(data) };
  } catch (err) {
    const status = err.response?.status;
    const raw = err.response?.data;
    if (typeof raw === 'string') {
      const xmlErr = extractXmlError(raw);
      if (xmlErr) return { ok: false, items: [], detail: xmlErr.description };
    }
    return {
      ok: false,
      items: [],
      detail: status ? `HTTP ${status}: ${err.message}` : (err.message || 'Newznab search failed.'),
    };
  }
}

/**
 * Download an NZB file as a Buffer from NZBHydra2 / Newznab
 * (Uploading the buffer to TorBox avoids exposing the NZBHydra2 API key
 *  and works even when NZBHydra2 is not directly reachable by TorBox.)
 */
export async function downloadNzb({ url, apiKey, id, link, title = 'download' }) {
  const baseUrl = normalizeNewznabUrl(url);
  if (!baseUrl) {
    return { ok: false, detail: 'Invalid Newznab / NZBHydra2 URL.' };
  }

  // Prefer the canonical Newznab t=get endpoint when guid is present
  const requestUrl = id ? `${baseUrl}/api` : link;
  const requestParams = id ? { t: 'get', id, apikey: String(apiKey || '').trim() } : undefined;

  if (!requestUrl) {
    return { ok: false, detail: 'No NZB download ID or URL available for this result.' };
  }

  try {
    const res = await axios.get(requestUrl, {
      params: requestParams,
      responseType: 'arraybuffer',
      maxContentLength: MAX_NZB_BYTES,
      timeout: 45000,
    });

    const buffer = Buffer.from(res.data);
    if (!buffer.length) {
      return { ok: false, detail: 'Downloaded NZB file is empty.' };
    }

    const head = buffer.subarray(0, 1024).toString('utf8');
    const xmlErr = extractXmlError(head);
    if (xmlErr) {
      return { ok: false, detail: `Indexer error: ${xmlErr.description}` };
    }
    if (!/<nzb\b/i.test(head) && !/<\?xml\b/i.test(head)) {
      return { ok: false, detail: 'Indexer did not return a valid NZB file (got HTML or unexpected content).' };
    }

    const safeBase = String(title || 'download')
      .replace(/[<>:"/\\|?*\x00-\x1F]+/g, ' ')
      .replace(/\s+/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .slice(0, 120) || 'download';
    const fileName = safeBase.toLowerCase().endsWith('.nzb') ? safeBase : `${safeBase}.nzb`;

    return { ok: true, buffer, fileName };
  } catch (err) {
    const status = err.response?.status;
    return {
      ok: false,
      detail: status ? `Failed to download NZB (HTTP ${status})` : (err.message || 'Failed to download NZB file.'),
    };
  }
}
