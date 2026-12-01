/**
 * Media Download API — Express wrapper around yt-dlp + ffmpeg.
 *
 * Supports ~1,800 sites (everything yt-dlp supports): YouTube, Instagram,
 * TikTok, X/Twitter, Reddit, SoundCloud, Bandcamp, ...
 *
 * Env vars:
 *   PORT             default 3000
 *   API_KEY          if set, all requests must send "x-api-key: <key>"
 *   COOKIES_FILE     path to a Netscape-format cookies.txt for auth-only content
 *   FFMPEG_PATH      optional path to an FFmpeg executable
 *   YTDLP_TMPDIR     directory for yt-dlp's temporary runtime files (default: downloads)
 *   MAX_CONCURRENT   max simultaneous yt-dlp downloads (default 3)
 *   CLEANUP_MINUTES  auto-delete finished jobs' files after N minutes (0 = off, default 60)
 *   PUBLIC_BASE      e.g. https://api.gurusensei.dev — domain used in generated
 *                    proxy links from /api/media (empty = relative URLs)
 *   LINK_TTL         seconds to reuse resolved CDN links before re-extract (default 300)
 */

const express = require('express');
const cors = require('cors');
const youtubeDl = require('youtube-dl-exec');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline: streamPipeline } = require('stream/promises');

const PORT = parseInt(process.env.PORT || '3000', 10);
const API_KEY = (process.env.API_KEY || '').trim();
if (process.env.API_KEY && !API_KEY) throw new Error('API_KEY contains only whitespace');
const COOKIES_FILE = process.env.COOKIES_FILE || '';
const MAX_CONCURRENT = parseInt(process.env.MAX_CONCURRENT || '3', 10);
const CLEANUP_MINUTES = parseInt(process.env.CLEANUP_MINUTES || '60', 10);
const PUBLIC_BASE = (process.env.PUBLIC_BASE || '').replace(/\/+$/, '');
const LINK_TTL = parseInt(process.env.LINK_TTL || '300', 10) * 1000;

const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const YTDLP_TMPDIR = path.resolve(process.env.YTDLP_TMPDIR || DOWNLOADS_DIR);
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
if (YTDLP_TMPDIR !== DOWNLOADS_DIR) fs.mkdirSync(YTDLP_TMPDIR, { recursive: true });
const YTDLP_SPAWN_OPTIONS = { env: { ...process.env, TMPDIR: YTDLP_TMPDIR } };

/* --- toolchain resolution (works on bare PaaS containers) ------------------- */
const { spawnSync } = require('child_process');
const os = require('os');

const runnable = (cmd, versionFlag, options) => {
  try { return spawnSync(cmd, [versionFlag], { ...options, stdio: 'ignore' }).status === 0; }
  catch { return false; }
};

function pickYtdlp() {
  const cands = [
    process.env.YTDLP_PATH,
    path.join(__dirname, 'bin', 'yt-dlp'),           // dropped by scripts/install-ytdlp.js
    youtubeDl.constants.YOUTUBE_DL_PATH,
    'yt-dlp',                                        // PATH
    path.join(os.homedir(), '.local', 'bin', 'yt-dlp'),
  ].filter(Boolean);
  for (const c of cands) if (runnable(c, '--version', YTDLP_SPAWN_OPTIONS)) return c;
  return 'yt-dlp'; // last resort; will fail loudly per-request
}

function pickFfmpeg() {
  const override = process.env.FFMPEG_PATH && path.resolve(process.env.FFMPEG_PATH);
  if (override && runnable(override, '-version')) return override;
  try {
    const bundled = require('ffmpeg-static');
    if (bundled && runnable(bundled, '-version')) return bundled;
  } catch { }
  return runnable('ffmpeg', '-version') ? 'ffmpeg' : null;
}

const YTDLP = pickYtdlp();
const youtube = youtubeDl.create(YTDLP);
const FFMPEG_PATH = pickFfmpeg();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ---------------------------------- auth ---------------------------------- */

const SESSION_COOKIE = 'omni_session';
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;

function signExpiry(expiry) {
  return crypto.createHmac('sha256', API_KEY).update('omni-session:' + expiry).digest('hex');
}

function sessionCookieOptions(req) {
  const secure = req.secure || req.get('origin')?.startsWith('https://') ||
    req.get('x-forwarded-proto')?.split(',')[0].trim() === 'https';
  return { path: '/api', httpOnly: true, sameSite: 'strict', secure };
}

function sameSiteRequest(req) {
  const site = req.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.get('origin');
  if (!origin) return true;
  const scheme = (req.secure || req.get('x-forwarded-proto')?.split(',')[0].trim() === 'https') ? 'https' : 'http';
  return origin === scheme + '://' + req.get('host');
}

function hasSession(req) {
  const token = (req.get('cookie') || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(SESSION_COOKIE + '='))?.slice(SESSION_COOKIE.length + 1);
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(token || '');
  if (!match || Number(match[1]) <= Date.now()) return false;
  return crypto.timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(signExpiry(match[1]), 'hex'));
}

function validKeyHeader(req) {
  return req.get('x-api-key') === API_KEY || req.get('authorization') === 'Bearer ' + API_KEY;
}

// Only an explicitly supplied key can create or renew a persistent session.
app.put('/api/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!sameSiteRequest(req)) return res.sendStatus(403);
  if (!API_KEY) return res.sendStatus(204);
  if (!validKeyHeader(req)) return res.sendStatus(401);
  const expiry = String(Date.now() + SESSION_TTL);
  res.cookie(SESSION_COOKIE, expiry + '.' + signExpiry(expiry), {
    ...sessionCookieOptions(req), maxAge: SESSION_TTL,
  });
  res.sendStatus(204);
});

app.delete('/api/session', (req, res) => {
  if (!sameSiteRequest(req)) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store').clearCookie(SESSION_COOKIE, sessionCookieOptions(req));
  res.sendStatus(204);
});

app.use((req, res, next) => {
  if (!API_KEY) return next();
  res.set('Cache-Control', 'private, no-store');
  res.locals.savedKey = sameSiteRequest(req) && hasSession(req);
  const explicitKey = req.get('x-api-key') !== undefined || req.get('authorization') !== undefined || req.query.key !== undefined;
  if (explicitKey ? validKeyHeader(req) || req.query.key === API_KEY : res.locals.savedKey) return next();
  res.status(401).json({ error: 'Invalid or missing API key' });
});

app.use(require("./routes/discovery")(YTDLP, YTDLP_SPAWN_OPTIONS));

/* ------------------------------- job registry ------------------------------ */

/**
 * job = {
 *   id, url, status: 'queued'|'processing'|'downloading'|'merging'|'done'|'error'|'cancelled',
 *   progress (0-100), speed, eta, filePath, fileSize, info, error, createdAt, finishedAt
 * }
 */
const jobs = new Map();
let running = 0;
const queue = []; // FIFO of { job }

function pushQueue(job) {
  queue.push(job);
  pump();
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const job = queue.shift();
    running++;
    runDownload(job).finally(() => {
      running--;
      pump();
    });
  }
}

function setJob(job, patch) {
  Object.assign(job, patch);
}

function snapshot(job) {
  const { proc, ...safe } = job;
  return safe;
}

/* ------------------------------- yt-dlp runner ------------------------------ */

function validUrl(url) {
  try {
    if (typeof url !== 'string') return false;
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isYouTubeUrl(url) {
  const host = new URL(url).hostname.replace(/\.$/, '');
  return ['youtube.com', 'youtu.be', 'youtube-nocookie.com'].some(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
}

function extractorFlags() {
  return {
    noWarnings: true,
    noColor: true,
    noPlaylist: true,
    ...(COOKIES_FILE && { cookies: COOKIES_FILE }),
    ...(FFMPEG_PATH && FFMPEG_PATH !== 'ffmpeg' && { ffmpegLocation: FFMPEG_PATH }),
  };
}

function runYtdlp(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP, args, { ...YTDLP_SPAWN_OPTIONS, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => reject(new Error(`spawn failed: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
    });
  });
}

/* Extract metadata + formats without downloading. */
async function fetchInfo(url) {
  const flags = { ...extractorFlags(), noProgress: true, dumpSingleJson: true };
  if (isYouTubeUrl(url)) return youtube(url, flags, YTDLP_SPAWN_OPTIONS);
  const raw = await runYtdlp([...youtubeDl.args(flags), '--', url]);
  return JSON.parse(raw);
}

function listFormats(info) {
  return (info.formats || [])
    .filter((f) => f.vcodec !== 'none' || f.acodec !== 'none')
    .map((f) => ({
      format_id: f.format_id,
      ext: f.ext,
      resolution: f.resolution || (f.height ? `${f.width || '?'}x${f.height}` : 'audio only'),
      fps: f.fps || null,
      vcodec: f.vcodec,
      acodec: f.acodec,
      filesize: f.filesize || f.filesize_approx || null,
      tbr: f.tbr || null,
      protocol: f.protocol || null,
      note: f.format_note || null,
      /* Direct CDN/stream URL — playable with the player of your choice.
         Caveats: many CDNs sign URLs (expire in hours, sometimes IP-locked),
         m3u8/dash are manifests (need an HLS/DASH player), and video-only
         streams have no audio (combine with a bestaudio url client-side). */
      url: f.url ?? null,
    }));
}

/** Shared format flags for both extractor runners. */
function formatFlags({ format = 'mp4', quality = 'best' } = {}) {
  const h = quality === 'best' ? '' : `[height<=${quality}]`;
  switch (format) {
    case 'mp4':
      return { format: `bv*[ext=mp4]${h}+ba[ext=m4a]/b${h}/bv*+ba/b`, mergeOutputFormat: 'mp4' };
    case 'webm':
      return { format: `bv*[ext=webm]${h}+bestaudio/b${h}/bv*+ba/b`, mergeOutputFormat: 'webm' };
    case 'mp3':
      return { format: 'bestaudio', extractAudio: true, audioFormat: 'mp3', audioQuality: '0' };
    case 'm4a':
      return { format: 'bestaudio[ext=m4a]/bestaudio', extractAudio: true, audioFormat: 'm4a' };
    case 'audio':
      return { format: 'bestaudio', extractAudio: true, audioFormat: 'opus' };
    default:
      throw new Error(`unsupported format "${format}" (use mp4 | webm | mp3 | m4a | audio)`);
  }
}

function startDownload(url, flags) {
  if (isYouTubeUrl(url)) {
    const proc = youtube.exec(url, flags, { ...YTDLP_SPAWN_OPTIONS, reject: false });
    return { proc, completed: proc };
  }
  const proc = spawn(YTDLP, [...youtubeDl.args(flags), '--', url], YTDLP_SPAWN_OPTIONS);
  const completed = once(proc, 'close').then(([exitCode, signalCode]) => ({ exitCode, signalCode }));
  return { proc, completed };
}

/* Download with progress streaming. */
async function runDownload(job) {
  const outputTemplate = path.join(DOWNLOADS_DIR, job.id);
  try {
    const { proc, completed } = startDownload(job.url, {
      ...extractorFlags(),
      ...formatFlags(job.options),
      newline: true,
      progress: true,
      noSimulate: true,
      print: 'after_move:filepath',
      paths: DOWNLOADS_DIR,
      output: `${job.id}.%(ext)s`,
    });
    setJob(job, { status: 'downloading', proc });

    let lastLinePath = null;

    const onLine = (line) => {
      if (job.status === 'cancelled') return;
      const m = line.match(/\[+(download|Merger|ExtractAudio)\]+.*?([\d.]+)%/);
      if (m) {
        const pct = parseFloat(m[2]);
        const speed = line.match(/at\s+([\d.]+\w+\/s)/);
        const eta = line.match(/ETA\s+([\d:]+)/);
        setJob(job, {
          progress: pct,
          ...(speed && { speed: speed[1] }),
          ...(eta && { eta: eta[1] }),
          status: m[1] === 'download' ? 'downloading' : 'merging',
        });
      } else if (path.isAbsolute(line.trim()) && fs.existsSync(line.trim())) {
        lastLinePath = line.trim();
      }
    };
    createInterface({ input: proc.stdout }).on('line', onLine);
    createInterface({ input: proc.stderr }).on('line', (line) => {
      if (line.startsWith('[download]')) return onLine(line);
      job.errorDetail = ((job.errorDetail || '') + line + '\n').slice(-4000);
    });
    const { exitCode: code, signalCode: signal } = await completed;
    if (signal === 'SIGTERM' || job.status === 'cancelled') {
      setJob(job, { status: 'cancelled', finishedAt: Date.now() });
      return;
    }
    if (code === 0 && lastLinePath) {
      let fileSize = null;
      try { fileSize = fs.statSync(lastLinePath).size; } catch { }
      setJob(job, {
        status: 'done', progress: 100, filePath: lastLinePath,
        fileSize, finishedAt: Date.now(),
      });
    } else if (code === 0) {
      // file printed wasn't stat-able; try to find it
      const exts = ['mp4', 'webm', 'mp3', 'm4a', 'opus', 'mkv', 'ogg'];
      const found = exts
        .map((e) => `${outputTemplate}.${e}`)
        .find((p) => fs.existsSync(p));
      if (found) {
        setJob(job, {
          status: 'done', progress: 100, filePath: found,
          fileSize: fs.statSync(found).size, finishedAt: Date.now(),
        });
      } else {
        setJob(job, { status: 'error', error: (job.errorDetail || '').trim().slice(-2000) || 'download finished but file not found', finishedAt: Date.now() });
      }
    } else {
      setJob(job, { status: 'error', error: job.errorDetail || `yt-dlp exited with code ${code}`, finishedAt: Date.now() });
    }
  } catch (err) {
    setJob(job, { status: 'error', error: err.message, finishedAt: Date.now() });
  } finally {
    delete job.proc;
  }
}

/* ------------------------------ auto cleanup ------------------------------- */

function scheduleCleanup(job) {
  if (CLEANUP_MINUTES <= 0) return;
  setTimeout(() => {
    if (job.filePath && fs.existsSync(job.filePath)) {
      try { fs.unlinkSync(job.filePath); } catch { }
    }
    if (['done', 'error', 'cancelled'].includes(job.status)) jobs.delete(job.id);
  }, CLEANUP_MINUTES * 60 * 1000).unref();
}

/* ---------------------------------- routes --------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    savedKey: Boolean(res.locals.savedKey),
    queueDepth: queue.length,
    running,
    active: jobs.size,
  });
});

/* Metadata & formats for any URL. */
app.get('/api/info', async (req, res) => {
  const { url } = req.query;
  if (!url || !validUrl(url)) return res.status(400).json({ error: 'query ?url= must be a valid http(s) URL' });

  try {
    const info = await fetchInfo(url);
    res.json({
      id: info.id,
      title: info.title,
      extractor: info.extractor_key || info.extractor,
      duration: info.duration,
      duration_string: info.duration_string,
      thumbnail: info.thumbnail,
      upload_date: info.upload_date,
      uploader: info.uploader || info.channel,
      description: (info.description || '').slice(0, 500),
      formats: listFormats(info),
    });
  } catch (err) {
    res.status(502).json({ error: 'extraction failed', detail: err.message });
  }
});

/* Start a download job. Body: { url, format?, quality? } */
app.post('/api/download', async (req, res) => {
  const { url, format = 'mp4', quality = 'best' } = req.body || {};
  if (!url || !validUrl(url)) return res.status(400).json({ error: 'body url must be a valid http(s) URL' });

  try {
    // Validate preset early (before queueing).
    formatFlags({ format, quality });

    const job = {
      id: crypto.randomUUID(),
      url,
      options: { format, quality },
      status: 'queued',
      progress: 0,
      createdAt: Date.now(),
    };

    // Fetch metadata (for title/type in responses) — non-fatal on failure.
    fetchInfo(url)
      .then((info) => setJob(job, { info: { title: info.title, extractor: info.extractor_key } }))
      .catch(() => { });

    jobs.set(job.id, job);
    pushQueue(job);
    scheduleCleanup(job);

    res.status(202).json(snapshot(job));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* List all jobs. */
app.get('/api/jobs', (req, res) => {
  res.json([...jobs.values()].map(snapshot).sort((a, b) => b.createdAt - a.createdAt));
});

/* Job status. */
app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  res.json(snapshot(job));
});

/* Get the downloaded file binary. */
app.get('/api/jobs/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (job.status !== 'done' || !job.filePath) {
    return res.status(409).json({ error: `file not ready (status: ${job.status}, progress: ${job.progress}%)` });
  }
  const ext = path.extname(job.filePath);
  const base = (job.info?.title || path.basename(job.filePath, ext))
    .replace(/[/\\:*?"<>|]/g, '_')
    .slice(0, 150);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base + ext)}`);
  const audioType = { mp3: 'audio/mpeg', m4a: 'audio/mp4', audio: 'audio/opus' };
  res.setHeader('Content-Type', audioType[job.options.format] || 'video/mp4');
  res.sendFile(job.filePath);
});

/* Cancel a running / remove a finished job and its file. */
app.delete('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (job.status === 'queued') {
    const i = queue.indexOf(job);
    if (i >= 0) queue.splice(i, 1);
    jobs.delete(job.id);
    return res.json({ ok: true, removed: true });
  }
  if (job.proc) {
    if (job.status !== 'cancelled') {
      const proc = job.proc;
      setJob(job, { status: 'cancelled' });
      proc.kill('SIGTERM');
      setTimeout(() => { if (job.proc === proc) proc.kill('SIGKILL'); }, 5000).unref();
    }
    return res.json({ ok: true, cancelled: true });
  }
  if (['done', 'error', 'cancelled'].includes(job.status)) {
    if (job.filePath && fs.existsSync(job.filePath)) { try { fs.unlinkSync(job.filePath); } catch { } }
    jobs.delete(job.id);
    return res.json({ ok: true, removed: true });
  }
  res.json({ ok: true, status: job.status });
});

/* Update yt-dlp itself (extractors break often). */
app.post('/api/update-extractors', async (req, res) => {
  try {
    const out = await runYtdlp(['-U']);
    res.json({ ok: true, output: out.trim().split('\n').slice(-5) });
  } catch (err) {
    res.status(500).json({ ok: false, detail: err.message });
  }
});

/* ============================================================================ */
/*  CDN TUNNEL — /api/media : stream pieces of any platform through this domain  */
/* ============================================================================ */

/**
 * Resolved-link cache: platform url -> { ts, formats, hosts, title }
 * A single yt-dlp -J run yields fresh signed URLs for ALL formats, so every
 * /api/media/:formatId request is served from one shared extraction.
 */
const linkCache = new Map();
const inflight = new Map();

async function extractLinks(src) {
  const cached = linkCache.get(src);
  if (cached && Date.now() - cached.ts < LINK_TTL) return cached;

  if (inflight.has(src)) return inflight.get(src); // stampede guard
  const p = (async () => {
    const info = await fetchInfo(src);
    const formats = (info.formats || [])
      .filter((f) => f.vcodec !== 'none' || f.acodec !== 'none')
      .map((f) => ({
        format_id: f.format_id,
        ext: f.ext,
        resolution: f.resolution || null,
        protocol: f.protocol || '',
        url: f.url || null,
        headers: f.http_headers || {},
      }));
    if (!formats.length) throw new Error('no formats found');
    const hosts = new Set(
      formats
        .filter((f) => f.url)
        .map((f) => { try { return new URL(f.url).host; } catch { return null; } })
        .filter(Boolean)
    );
    const entry = { ts: Date.now(), formats, hosts, title: info.title };
    linkCache.set(src, entry);
    // keep cache small: 100 sources max
    if (linkCache.size > 100) {
      const oldest = [...linkCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
      if (oldest) linkCache.delete(oldest[0]);
    }
    return entry;
  })()
    .catch((err) => { throw err; })
    .finally(() => inflight.delete(src));

  inflight.set(src, p);
  return p;
}

/** Build the through-my-domain URL for a format. */
function mediaProxyUrl(formatId, src) {
  const base = PUBLIC_BASE || '';
  return `${base}/api/media/${encodeURIComponent(formatId)}?src=${encodeURIComponent(src)}`;
}

function segProxyUrl(formatId, src, segUrl) {
  const base = PUBLIC_BASE || '';
  return `${base}/api/media/${encodeURIComponent(formatId)}?src=${encodeURIComponent(src)}&seg=${encodeURIComponent(segUrl.href)}`;
}

/* Pick headers worth forwarding to the CDN. Signed CDNs care mostly about
   Range / User-Agent / Referer; passing less of the client's fingerprint
   avoids leaking cookies/headers the CDN didn't sign for. */
function upstreamHeaders(format, clientReq) {
  const h = {
    ...(format.headers || {}),
    'user-agent': clientReq.header('user-agent') || format.headers?.['user-agent'] || 'Mozilla/5.0',
  };
  /* Some signed CDNs (googlevideo) only start responding when a Range header
     is present — fetch() without it stalls forever. Always send one. */
  h.range = clientReq.header('range') || 'bytes=0-';
  return h;
}

/** Stream an upstream CDN response to the client (206/200 passthrough). */
async function pipeUpstream(res, clientReq, targetUrl, format) {
  const controller = new AbortController();
  let upstream;
  try {
    upstream = await fetch(targetUrl, { headers: upstreamHeaders(format, clientReq), signal: controller.signal, redirect: 'follow' });
  } catch (err) {
    /* aborted or network error — always answer the client so it can't hang */
    if (!res.headersSent) res.status(502).json({ error: 'upstream fetch failed', detail: String(err.message || err) });
    return;
  }
  if (upstream.status >= 400) {
    res.status(502).json({ error: `CDN returned ${upstream.status}` });
    return;
  }
  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (!upstream.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  /* Now wire the disconnect-abort: socket closed mid-stream → stop pulling.
     (Wiring this before fetch() is a trap: res 'close' can fire early and
     abort the fetch before it even starts.) */
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  if (!upstream.body) { res.end(); return; }
  try {
    await streamPipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    /* client disconnected / aborted — not an error; make sure the response closes */
    if (!res.writableEnded) res.end();
  }
}

/** Rewrite an HLS playlist so every sub-resource also goes through this domain. */
function rewriteHls(text, baseUrl, formatId, src) {
  const wrap = (absUrl) => segProxyUrl(formatId, src, absUrl);
  return text.split(/\r?\n/).map((line) => {
    if (!line.startsWith('#')) {
      const t = line.trim();
      if (!t) return line;
      let abs; try { abs = new URL(t, baseUrl); } catch { return line; }
      return wrap(abs);
    }
    return line.replace(/URI="([^"]+)"/g, (_m, u) => {
      let abs; try { abs = new URL(u, baseUrl); } catch { return _m; }
      return `URI="${wrap(abs)}"`;
    });
  }).join('\n');
}

/* List a platform URL's formats as proxied URLs (absolute when PUBLIC_BASE set). */
app.get('/api/media', async (req, res) => {
  const src = req.query.url || req.query.src;
  if (!src || !validUrl(src)) return res.status(400).json({ error: '?url= must be a valid http(s) URL' });
  try {
    const entry = await extractLinks(src);
    res.json({
      title: entry.title,
      source: src,
      formats: entry.formats.map((f) => ({
        format_id: f.format_id,
        ext: f.ext,
        resolution: f.resolution,
        protocol: f.protocol,
        url: mediaProxyUrl(f.format_id, src), // ← stream through this server
      })),
    });
  } catch (err) {
    res.status(502).json({ error: 'extraction failed', detail: err.message });
  }
});

/* The tunnel itself.
   /api/media/:formatId?src=<platform url>            → proxy bytes (Range works)
   ...&mode=redirect                                  → 302 to the CDN (no buffering)
   ...&seg=<absolute segment url>                     → internal: HLS segment hop */
app.get('/api/media/:formatId', async (req, res) => {
  const src = req.query.src;
  if (!src || !validUrl(src)) return res.status(400).json({ error: '?src= must be a valid http(s) platform URL' });
  const seg = req.query.seg;
  if (seg && !validUrl(seg)) return res.status(400).json({ error: 'invalid seg url' });

  try {
    const entry = await extractLinks(src);

    if (seg) {
      // sub-resource (HLS segment / key / chunklist): must belong to the cached
      // extraction (host check) so this can't be used as an arbitrary proxy.
      const { host } = new URL(seg);
      if (!entry.hosts.has(host)) return res.status(403).json({ error: `segment host ${host} not permitted` });
      return pipeUpstream(res, req, seg, { headers: {} });
    }

    const format = entry.formats.find((f) => String(f.format_id) === String(req.params.formatId));
    if (!format || !format.url) return res.status(404).json({ error: 'format not found' });

    if (req.query.mode === 'redirect') {
      return res.redirect(302, format.url);
    }

    // DASH manifest: XML rewriting is out of scope — hand the client the CDN URL.
    if (format.protocol.includes('dash')) {
      return res.redirect(302, format.url);
    }

    // HLS manifest: proxy + rewrite so segments keep streaming via this domain.
    if (format.protocol.includes('m3u8')) {
      let man;
      try {
        man = await fetch(format.url, { headers: upstreamHeaders(format, req) });
      } catch (err) {
        return res.status(502).json({ error: 'manifest fetch failed', detail: String(err.message || err) });
      }
      if (!man.ok) return res.status(502).json({ error: `manifest fetch ${man.status}` });
      const text = await man.text();
      const rewritten = rewriteHls(text, format.url, format.format_id, src);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(rewritten);
    }

    // plain progressive / http(s) media: pipe with Range passthrough
    return pipeUpstream(res, req, format.url, format);
  } catch (err) {
    res.status(502).json({ error: 'tunnel failed', detail: err.message });
  }
});

/* ---------------------------------- listen --------------------------------- */

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Media Download API → http://0.0.0.0:${PORT}`);
  console.log(`  yt-dlp: ${YTDLP} | ffmpeg: ${FFMPEG_PATH || 'MISSING (mux/audio will fail)'} | cookies: ${COOKIES_FILE || 'none'} | max concurrent: ${MAX_CONCURRENT}`);
});
