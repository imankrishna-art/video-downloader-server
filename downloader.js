'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const {
  validateExternalUrl,
  fetchUrl,
  parseM3u8Variants,
  pickVariantForQuality,
} = require('./m3u8');

const DIRECT_VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov)(\?.*)?$/i;
const M3U8_EXT_RE = /\.m3u8(\?.*)?$/i;
const VALID_QUALITIES = new Set([480, 720, 1080]);
const CMD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Checks if an executable exists in PATH.
 * @param {string} bin
 * @returns {Promise<boolean>}
 */
function hasBinary(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5000 }, (err) => {
      resolve(!err || err.code !== 'ENOENT');
    });
  });
}

/**
 * Normalizes requested quality to 480, 720, or 1080.
 * @param {string | number} raw
 * @returns {number}
 */
function normalizeQuality(raw) {
  const num = Number(String(raw || '720').replace(/[^\d]/g, ''));
  return VALID_QUALITIES.has(num) ? num : 720;
}

/**
 * Produces a safe ASCII/Unicode filename ending in .mp4.
 * @param {string} rawTitle
 * @returns {string}
 */
function sanitizeFilename(rawTitle) {
  const cleaned = String(rawTitle || 'video')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 70)
    .replace(/^[._]+|[._]+$/g, '');
  const base = cleaned || `video_${Date.now()}`;
  return base.toLowerCase().endsWith('.mp4') ? base : `${base}.mp4`;
}

/**
 * Derives a readable fallback title from a URL.
 * @param {string} rawUrl
 * @returns {string}
 */
function deriveTitleFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const seg = path.basename(parsed.pathname).replace(/\.[a-z0-9]{2,5}$/i, '');
    if (seg && seg.length > 1) return decodeURIComponent(seg);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return 'Universal_Video';
  }
}

/**
 * Runs a command and resolves/rejects cleanly with stderr summary.
 * @param {string} bin
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runCommand(bin, args, timeoutMs = CMD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${bin} প্রসেস করতে বেশি সময় লাগছে।`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 512 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 128 * 1024) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const msg = stderr.trim().split('\n').slice(-3).join(' ') || `${bin} exited with ${code}`;
        reject(new Error(msg));
      }
    });
  });
}

/**
 * Inspects a URL and returns metadata + how to download it.
 * @param {string} rawUrl
 * @param {string | number} rawQuality
 * @param {{ ffmpeg: boolean, ytdlp: boolean }} tools
 */
async function inspectVideo(rawUrl, rawQuality, tools) {
  const parsed = validateExternalUrl(rawUrl);
  const url = parsed.toString();
  const quality = normalizeQuality(rawQuality);
  const fallbackTitle = deriveTitleFromUrl(url);

  if (DIRECT_VIDEO_EXT_RE.test(url)) {
    return {
      mode: 'direct',
      title: fallbackTitle,
      filename: sanitizeFilename(fallbackTitle),
      directUrl: url,
      qualities: [480, 720, 1080],
      selectedQuality: quality,
    };
  }

  let headInfo = null;
  try {
    headInfo = await fetchUrl(url, { method: 'HEAD' });
  } catch {
    headInfo = null;
  }

  const contentType = String(headInfo?.headers?.['content-type'] || '').toLowerCase();
  if (contentType.startsWith('video/') && !contentType.includes('mpegurl')) {
    return {
      mode: 'direct',
      title: fallbackTitle,
      filename: sanitizeFilename(fallbackTitle),
      directUrl: headInfo.finalUrl || url,
      qualities: [480, 720, 1080],
      selectedQuality: quality,
    };
  }

  const looksLikeM3u8 =
    M3U8_EXT_RE.test(url) ||
    contentType.includes('mpegurl') ||
    contentType.includes('vnd.apple.mpegurl');

  if (looksLikeM3u8) {
    const res = await fetchUrl(url, { method: 'GET' });
    const variants = res.body.includes('#EXT-X-STREAM-INF:')
      ? parseM3u8Variants(res.body, res.finalUrl || url)
      : [];
    const chosenStream = pickVariantForQuality(variants, quality) || res.finalUrl || url;
    const availableQualities = variants.length
      ? [...new Set(variants.map((v) => v.height).filter(Boolean))]
      : [480, 720, 1080];

    return {
      mode: 'hls',
      title: fallbackTitle,
      filename: sanitizeFilename(fallbackTitle),
      streamUrl: chosenStream,
      qualities: availableQualities,
      selectedQuality: quality,
    };
  }

  if (tools.ytdlp) {
    const { stdout } = await runCommand(
      'yt-dlp',
      ['--dump-single-json', '--no-warnings', '--no-playlist', '--no-check-certificates', url],
      45000
    );
    const info = JSON.parse(stdout);
    const title = info.title || fallbackTitle;
    const heights = new Set(
      (info.formats || [])
        .map((f) => Number(f.height))
        .filter((h) => Number.isFinite(h) && h > 0)
    );
    const qualities = [480, 720, 1080].filter(
      (q) => heights.size === 0 || [...heights].some((h) => h <= q)
    );

    return {
      mode: 'extractor',
      title,
      filename: sanitizeFilename(title),
      thumbnail: info.thumbnail || null,
      duration: info.duration || null,
      qualities: qualities.length ? qualities : [480, 720, 1080],
      selectedQuality: quality,
    };
  }

  // Last check: maybe the URL serves an m3u8 playlist without an extension
  const probe = await fetchUrl(url, { method: 'GET', maxBytes: 512 * 1024 });
  if (probe.body.trimStart().startsWith('#EXTM3U')) {
    const variants = parseM3u8Variants(probe.body, probe.finalUrl || url);
    const chosenStream = pickVariantForQuality(variants, quality) || probe.finalUrl || url;
    return {
      mode: 'hls',
      title: fallbackTitle,
      filename: sanitizeFilename(fallbackTitle),
      streamUrl: chosenStream,
      qualities: [480, 720, 1080],
      selectedQuality: quality,
    };
  }

  throw new Error('এই লিঙ্ক থেকে ভিডিও বের করতে সার্ভারে yt-dlp প্রয়োজন।');
}

/**
 * Merges an HLS/m3u8 stream into a playable faststart MP4 file using ffmpeg.
 * @param {string} streamUrl
 * @param {string} outputPath
 */
async function mergeStreamToMp4(streamUrl, outputPath) {
  const baseInput = [
    '-y',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'file,http,https,tcp,tls,crypto',
    '-i',
    streamUrl,
  ];

  try {
    await runCommand('ffmpeg', [
      ...baseInput,
      '-c',
      'copy',
      '-bsf:a',
      'aac_adtstoasc',
      '-movflags',
      '+faststart',
      outputPath,
    ]);
  } catch {
    await runCommand('ffmpeg', [
      ...baseInput,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outputPath,
    ]);
  }
}

/**
 * Prepares a merged MP4 file in temp storage and returns its path and filename.
 * @param {string} rawUrl
 * @param {string | number} rawQuality
 * @param {string | undefined} rawTitle
 * @param {{ ffmpeg: boolean, ytdlp: boolean }} tools
 * @returns {Promise<{ filePath: string, filename: string, redirectUrl?: string }>}
 */
async function prepareMp4File(rawUrl, rawQuality, rawTitle, tools) {
  const info = await inspectVideo(rawUrl, rawQuality, tools);
  const filename = sanitizeFilename(rawTitle || info.title);

  if (info.mode === 'direct') {
    return { filePath: '', filename, redirectUrl: info.directUrl };
  }

  const jobId = crypto.randomBytes(6).toString('hex');
  const tempPath = path.join(os.tmpdir(), `uvd_${jobId}.mp4`);

  try {
    if (info.mode === 'hls') {
      if (!tools.ffmpeg) {
        throw new Error('HLS (.m3u8) ভিডিও জোড়া লাগাতে সার্ভারে ffmpeg ইনস্টল থাকা দরকার।');
      }
      await mergeStreamToMp4(info.streamUrl, tempPath);
    } else if (info.mode === 'extractor') {
      if (!tools.ytdlp) {
        throw new Error('এই সাইটের ভিডিও নামাতে সার্ভারে yt-dlp ইনস্টল থাকা দরকার।');
      }
      const q = info.selectedQuality;
      const formatExpr =
        `bestvideo[height<=${q}][ext=mp4]+bestaudio[ext=m4a]/` +
        `best[height<=${q}][ext=mp4]/best[height<=${q}]/best`;
      const args = [
        '--no-warnings',
        '--no-playlist',
        '--no-check-certificates',
        '-f',
        formatExpr,
        '--merge-output-format',
        'mp4',
        '-o',
        tempPath,
        rawUrl,
      ];
      await runCommand('yt-dlp', args);
    }

    if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size === 0) {
      throw new Error('ভিডিও ফাইল তৈরি করা যায়নি।');
    }

    return { filePath: tempPath, filename };
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

module.exports = {
  hasBinary,
  normalizeQuality,
  sanitizeFilename,
  inspectVideo,
  prepareMp4File,
};
