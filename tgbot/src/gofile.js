// ============================================================
// Gofile.io API Helper — Token verification & content checks
// (Actual uploads are performed server-side by TorBox via
//  POST /v1/api/integration/gofile)
// ============================================================
import axios from 'axios';

const GOFILE_API_BASE = 'https://api.gofile.io';

/**
 * Verify a Gofile API token using GET /accounts/getid
 * @param {string} token - Gofile API token
 * @returns {Promise<{ ok: boolean, invalid?: boolean, id?: string, email?: string, tier?: string, detail?: string }>}
 */
export async function verifyGofileToken(token) {
  const cleaned = String(token || '').trim();
  if (!cleaned) {
    return { ok: false, invalid: true, detail: 'Gofile API token is empty.' };
  }

  try {
    const res = await axios.get(`${GOFILE_API_BASE}/accounts/getid`, {
      headers: { Authorization: `Bearer ${cleaned}` },
      timeout: 12000,
    });

    if (res?.data?.status === 'ok' && res?.data?.data?.id) {
      const d = res.data.data;
      return {
        ok: true,
        id: d.id,
        email: d.email || null,
        tier: d.tier || null,
      };
    }

    const statusStr = String(res?.data?.status || res?.data?.error || 'unknown');
    const isInvalid = /wrong|invalid|auth|token|unauthorized/i.test(statusStr);
    return {
      ok: false,
      invalid: isInvalid,
      detail: `Gofile returned status: ${statusStr}`,
    };
  } catch (err) {
    const httpStatus = err.response?.status;
    const apiStatus = err.response?.data?.status || err.response?.data?.error || '';
    const isInvalid =
      httpStatus === 401 ||
      httpStatus === 403 ||
      /wrong|invalid|auth|token|unauthorized/i.test(String(apiStatus));
    return {
      ok: false,
      invalid: isInvalid,
      detail: isInvalid
        ? 'Gofile rejected this API token (invalid or revoked).'
        : (err.message || 'Could not reach Gofile API to verify token.'),
    };
  }
}

/**
 * Extract content ID / share code from a Gofile download URL
 * e.g. https://gofile.io/d/AbCd123 -> AbCd123
 * @param {string} urlOrId
 * @returns {string | null}
 */
export function extractGofileContentId(urlOrId) {
  if (!urlOrId || typeof urlOrId !== 'string') return null;
  const trimmed = urlOrId.trim();
  const match = trimmed.match(/gofile\.io\/d\/([a-zA-Z0-9-]+)/i);
  if (match && match[1]) return match[1];
  if (/^[a-zA-Z0-9-]{4,64}$/.test(trimmed)) return trimmed;
  return null;
}

/**
 * Best-effort check of a Gofile content/folder via Gofile API
 * Note: Gofile may restrict GET /contents/{id} for free/anonymous tokens;
 * treat failures as non-fatal checks.
 * @param {string} urlOrId
 * @param {string | null} gofileToken
 * @returns {Promise<{ ok: boolean, name?: string, type?: string, childrenCount?: number, downloadPage?: string, status?: string, detail?: string }>}
 */
export async function checkGofileContent(urlOrId, gofileToken = null) {
  const contentId = extractGofileContentId(urlOrId);
  if (!contentId) {
    return { ok: false, detail: 'Could not extract Gofile content ID from URL.' };
  }

  try {
    const headers = {};
    if (gofileToken) {
      headers.Authorization = `Bearer ${String(gofileToken).trim()}`;
    }

    const res = await axios.get(`${GOFILE_API_BASE}/contents/${encodeURIComponent(contentId)}`, {
      headers,
      timeout: 10000,
    });

    if (res?.data?.status === 'ok' && res?.data?.data) {
      const d = res.data.data;
      const children = d.children && typeof d.children === 'object' ? Object.keys(d.children).length : 0;
      return {
        ok: true,
        id: d.id,
        name: d.name || null,
        type: d.type || null,
        childrenCount: d.childrenCount ?? children,
        downloadPage: d.downloadPage || (contentId ? `https://gofile.io/d/${contentId}` : null),
      };
    }

    const status = String(res?.data?.status || res?.data?.error || 'unknown');
    return { ok: false, status, detail: `Gofile API returned: ${status}` };
  } catch (err) {
    const status = err.response?.data?.status || err.response?.data?.error || (err.response?.status ? `HTTP ${err.response.status}` : '');
    return {
      ok: false,
      status: String(status),
      detail: err.response?.data?.message || err.message || 'Gofile API check unavailable.',
    };
  }
}
