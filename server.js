'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const {
  hasBinary,
  inspectVideo,
  prepareMp4File,
  sanitizeFilename,
} = require('./lib/downloader');

const STALE_FILE_MS = 30 * 60 * 1000;
const JOB_TTL_MS = 20 * 60 * 1000;

/**
 * Deletes stale temporary video files created by previous jobs.
 */
function cleanupStaleTempFiles() {
  try {
    const tmpDir = os.tmpdir();
    const now = Date.now();
    for (const entry of fs.readdirSync(tmpDir)) {
      if (!entry.startsWith('uvd_') || !entry.endsWith('.mp4')) continue;
      const fullPath = path.join(tmpDir, entry);
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > STALE_FILE_MS) {
        fs.rmSync(fullPath, { force: true });
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Sends a prepared MP4 file with Content-Disposition and deletes it afterwards.
 * @param {import('express').Response} res
 * @param {string} filePath
 * @param {string} filename
 * @param {() => void} [onCleaned]
 */
function streamMp4AndCleanup(res, filePath, filename, onCleaned) {
  let activePath = filePath;
  const stat = fs.statSync(activePath);
  const safeAscii = sanitizeFilename(filename).replace(/[^\x20-\x7E]/g, '_') || 'video.mp4';
  const encodedName = encodeURIComponent(filename);

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`
  );

  const removeTemp = () => {
    if (activePath) {
      fs.rmSync(activePath, { force: true });
      activePath = '';
      if (onCleaned) onCleaned();
    }
  };

  const stream = fs.createReadStream(activePath);
  res.on('close', removeTemp);
  stream.on('error', (err) => {
    removeTemp();
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: err.message });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

/**
 * Creates and configures the Express application.
 * @param {{ ffmpeg?: boolean, ytdlp?: boolean }} [toolOverrides]
 * @returns {import('express').Express}
 */
function createApp(toolOverrides) {
  const app = express();
  const jobs = new Map();

  app.use(
    cors({
      origin: '*',
      exposedHeaders: ['Content-Disposition', 'Content-Length'],
    })
  );
  app.use(express.json({ limit: '64kb' }));

  const toolsPromise = toolOverrides
    ? Promise.resolve({
        ffmpeg: Boolean(toolOverrides.ffmpeg),
        ytdlp: Boolean(toolOverrides.ytdlp),
      })
    : Promise.all([hasBinary('ffmpeg'), hasBinary('yt-dlp')]).then(([ffmpeg, ytdlp]) => ({
        ffmpeg,
        ytdlp,
      }));

  const pruneJobs = () => {
    const now = Date.now();
    for (const [id, job] of jobs.entries()) {
      if (now - job.updatedAt > JOB_TTL_MS) {
        if (job.filePath) fs.rmSync(job.filePath, { force: true });
        jobs.delete(id);
      }
    }
  };

  app.get(['/', '/health'], async (_req, res) => {
    const tools = await toolsPromise;
    res.json({
      ok: true,
      service: 'Universal Video Downloader Server',
      ffmpeg: tools.ffmpeg,
      ytdlp: tools.ytdlp,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.post('/api/inspect', async (req, res) => {
    try {
      const { url, quality = '720' } = req.body || {};
      const tools = await toolsPromise;
      const info = await inspectVideo(url, quality, tools);
      res.json({ ok: true, ...info });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err.message || 'লিঙ্ক পরীক্ষা করা যায়নি।',
      });
    }
  });

  app.post('/api/prepare', async (req, res) => {
    pruneJobs();
    const { url, quality = '720', title } = req.body || {};
    if (!url || typeof url !== 'string') {
      res.status(400).json({ ok: false, error: 'ভিডিও লিঙ্ক দাও।' });
      return;
    }

    const jobId = crypto.randomBytes(8).toString('hex');
    const job = {
      id: jobId,
      status: 'processing',
      filename: sanitizeFilename(title || 'video'),
      filePath: '',
      redirectUrl: '',
      sizeBytes: 0,
      error: '',
      updatedAt: Date.now(),
    };
    jobs.set(jobId, job);

    const tools = await toolsPromise;
    prepareMp4File(url, String(quality), title ? String(title) : undefined, tools)
      .then((result) => {
        job.updatedAt = Date.now();
        job.filename = result.filename;
        if (result.redirectUrl) {
          job.status = 'ready';
          job.redirectUrl = result.redirectUrl;
        } else {
          job.status = 'ready';
          job.filePath = result.filePath;
          job.sizeBytes = fs.statSync(result.filePath).size;
        }
      })
      .catch((err) => {
        job.updatedAt = Date.now();
        job.status = 'failed';
        job.error = err.message || 'ভিডিও প্রসেস করা যায়নি।';
      });

    res.status(202).json({ ok: true, jobId, status: job.status });
  });

  app.get('/api/status/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ ok: false, error: 'জব পাওয়া যায়নি বা মেয়াদ শেষ হয়েছে।' });
      return;
    }
    res.json({
      ok: true,
      jobId: job.id,
      status: job.status,
      filename: job.filename,
      sizeBytes: job.sizeBytes,
      redirectUrl: job.redirectUrl || null,
      downloadUrl: job.status === 'ready' && !job.redirectUrl ? `/api/file/${job.id}` : null,
      error: job.error || null,
    });
  });

  app.get('/api/file/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job || job.status !== 'ready') {
      res.status(404).json({ ok: false, error: 'ফাইল এখনো প্রস্তুত নয় বা মেয়াদ শেষ হয়েছে।' });
      return;
    }
    if (job.redirectUrl) {
      res.redirect(302, job.redirectUrl);
      jobs.delete(job.id);
      return;
    }
    if (!job.filePath || !fs.existsSync(job.filePath)) {
      jobs.delete(job.id);
      res.status(410).json({ ok: false, error: 'ফাইলটি আর পাওয়া যাচ্ছে না।' });
      return;
    }
    streamMp4AndCleanup(res, job.filePath, job.filename, () => {
      jobs.delete(job.id);
    });
  });

  app.get('/api/download', async (req, res) => {
    let tempFile = '';
    try {
      const { url, quality = '720', title } = req.query;
      const tools = await toolsPromise;
      const result = await prepareMp4File(
        String(url || ''),
        String(quality),
        title ? String(title) : undefined,
        tools
      );

      if (result.redirectUrl) {
        res.redirect(302, result.redirectUrl);
        return;
      }

      tempFile = result.filePath;
      streamMp4AndCleanup(res, tempFile, result.filename, () => {
        tempFile = '';
      });
    } catch (err) {
      if (tempFile) fs.rmSync(tempFile, { force: true });
      if (!res.headersSent) {
        res.status(400).json({
          ok: false,
          error: err.message || 'ভিডিও ডাউনলোড ব্যর্থ হয়েছে।',
        });
      }
    }
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  const cleanupTimer = setInterval(cleanupStaleTempFiles, 15 * 60 * 1000);
  cleanupTimer.unref();

  app.listen(port, '0.0.0.0', () => {
    console.log(`Universal Video Downloader server running on port ${port}`);
  });
}

module.exports = { createApp };
