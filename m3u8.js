'use strict';

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

const REQUEST_TIMEOUT_MS = 15000;

/**
 * Checks whether a hostname points to a local or private network address.
 * @param {string} hostname
 * @returns {boolean}
 */
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  const [, a, b] = ipv4Match.map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Validates and normalizes an external HTTP/HTTPS URL.
 * @param {string} rawUrl
 * @returns {URL}
 */
function validateExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('ভিডিও লিঙ্ক খালি রাখা যাবে না।');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('সঠিক URL লিঙ্ক দাও (http বা https দিয়ে শুরু)।');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('শুধুমাত্র http বা https লিঙ্ক সাপোর্ট করে।');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('প্রাইভেট বা লোকাল নেটওয়ার্ক লিঙ্ক অনুমোদিত নয়।');
  }
  return parsed;
}

/**
 * Fetches text or response headers from an external URL with redirect support.
 * @param {string} urlStr
 * @param {{ method?: string, maxBytes?: number, redirectsLeft?: number }} [opts]
 * @returns {Promise<{ status: number, headers: object, finalUrl: string, body: string }>}
 */
function fetchUrl(urlStr, opts = {}) {
  const { method = 'GET', maxBytes = 2 * 1024 * 1024, redirectsLeft = 4 } = opts;

  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = validateExternalUrl(urlStr);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(
      parsed,
      {
        method,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
          Accept: '*/*',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('অনেক বেশি রিডাইরেক্ট হয়েছে।'));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          fetchUrl(nextUrl, { method, maxBytes, redirectsLeft: redirectsLeft - 1 })
            .then(resolve)
            .catch(reject);
          return;
        }

        if (method === 'HEAD') {
          res.resume();
          resolve({ status, headers: res.headers, finalUrl: parsed.toString(), body: '' });
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= maxBytes) {
            chunks.push(chunk);
          } else {
            res.destroy();
          }
        });
        res.on('end', () => {
          resolve({
            status,
            headers: res.headers,
            finalUrl: parsed.toString(),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('লিঙ্ক রেসপন্স করতে অনেক সময় নিচ্ছে।'));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Parses an HLS master playlist and extracts variant streams sorted by height.
 * @param {string} content
 * @param {string} baseUrl
 * @returns {Array<{ height: number, width: number, bandwidth: number, url: string }>}
 */
function parseM3u8Variants(content, baseUrl) {
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const variants = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = attrs.match(/BANDWIDTH=(\d+)/i);

    let streamPath = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j] && !lines[j].startsWith('#')) {
        streamPath = lines[j];
        i = j;
        break;
      }
    }
    if (!streamPath) continue;

    const width = resMatch ? Number(resMatch[1]) : 0;
    const height = resMatch ? Number(resMatch[2]) : 0;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;

    variants.push({
      width,
      height,
      bandwidth,
      url: new URL(streamPath, baseUrl).toString(),
    });
  }

  return variants.sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
}

/**
 * Selects the best variant matching the requested quality (480, 720, 1080).
 * @param {Array<{ height: number, bandwidth: number, url: string }>} variants
 * @param {number} targetHeight
 * @returns {string | null}
 */
function pickVariantForQuality(variants, targetHeight) {
  if (!variants.length) return null;
  const exactOrLower = variants.filter((v) => v.height > 0 && v.height <= targetHeight);
  if (exactOrLower.length) {
    return exactOrLower[exactOrLower.length - 1].url;
  }
  const withHeight = variants.filter((v) => v.height > 0);
  if (withHeight.length) {
    return withHeight[0].url;
  }
  return variants[variants.length - 1].url;
}

module.exports = {
  validateExternalUrl,
  fetchUrl,
  parseM3u8Variants,
  pickVariantForQuality,
};
