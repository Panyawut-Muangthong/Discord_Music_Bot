const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const path = require('path');
const fs = require('fs');
const https = require('https');
const play = require('play-dl');
const { Innertube } = require('youtubei.js');
const YTDlpWrap = require('yt-dlp-wrap').default;
const { createAudioResource, demuxProbe, StreamType } = require('@discordjs/voice');

// Ensure ffmpeg-static is available
let ffmpegPath = 'ffmpeg';
try {
  const ffmpegStatic = require('ffmpeg-static');
  if (ffmpegStatic) {
    ffmpegPath = ffmpegStatic;
    if (!process.env.FFMPEG_PATH) process.env.FFMPEG_PATH = ffmpegStatic;
  }
} catch {}

const binDir = path.join(__dirname, '..', '..', 'bin');
const systemYtdlp = '/usr/local/bin/yt-dlp';
const ytdlpPath =
  process.platform !== 'win32' && fs.existsSync(systemYtdlp)
    ? systemYtdlp
    : path.join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

const cookiesFilePath = path.join(require('os').tmpdir(), 'yt-cookies.txt');
function getProxyArg() {
  const proxy = (process.env.YTDLP_PROXY || '').trim();
  return proxy ? ['--proxy', proxy] : [];
}

function isCloudSoundCloudMode() {
  if (process.env.CLOUD_MODE === 'true') return true;
  if (process.env.CLOUD_MODE === 'false') return false;
  // Auto-enable fast SoundCloud mode on Render when no proxy is configured
  return Boolean(process.env.RENDER && !(process.env.YTDLP_PROXY || '').trim());
}

function getCookiesArg() {
  const raw = (process.env.YOUTUBE_COOKIES || '').trim();
  if (!raw) return [];
  try {
    if (!fs.existsSync(cookiesFilePath)) {
      const decoded = raw.includes('# Netscape HTTP Cookie File')
        ? raw
        : Buffer.from(raw, 'base64').toString('utf8');
      fs.writeFileSync(cookiesFilePath, decoded, 'utf8');
    }
    return ['--cookies', cookiesFilePath];
  } catch {
    return [];
  }
}

async function ensureYtdlpBinary() {
  if (fs.existsSync(ytdlpPath)) return ytdlpPath;
  fs.mkdirSync(binDir, { recursive: true });
  console.log('[MusicService] Downloading yt-dlp binary...');
  await YTDlpWrap.downloadFromGithub(ytdlpPath);
  if (process.platform !== 'win32') {
    fs.chmodSync(ytdlpPath, 0o755);
  }
  console.log('[MusicService] yt-dlp downloaded successfully.');
  return ytdlpPath;
}

class MusicService {
  constructor() {
    this.yt = null;
    this._ytInitPromise = null;
    this._streamCache = new Map();
    this._inFlightResolves = new Map();
    this._ytdlpLock = Promise.resolve();
    this._homeCache = null;
    this._homeCacheExpires = 0;
  }

  /**
   * Run yt-dlp one at a time so child processes never exceed 512MB container RAM.
   */
  _runSerializedYtdlp(fn) {
    const next = this._ytdlpLock.then(fn, fn);
    this._ytdlpLock = next.catch(() => {});
    return next;
  }

  /**
   * Fetch a related YouTube Music track ("Up Next") for Autoplay when queue is empty.
   */
  async getRelatedTrack(track, excludeIds = new Set()) {
    if (!track?.id) return null;
    try {
      const yt = await this._getInnertube();
      const up = await yt.music.getUpNext(track.id);
      const items = up?.contents || [];
      for (const item of items) {
        const vid = item.video_id || item.id;
        if (!vid || vid === track.id || excludeIds.has(vid)) continue;
        const title = extractText(item.title) || 'Recommended Track';
        const artists =
          (item.artists || item.authors || [])
            .map((a) => a?.name)
            .filter(Boolean)
            .join(', ') || 'YouTube Music';
        const durSec = item.duration?.seconds || 0;
        const durRaw = item.duration?.text || (durSec ? formatSec(durSec) : '0:00');
        const thumbList = item.thumbnails || item.thumbnail?.contents || [];
        return {
          id: vid,
          title,
          artist: artists,
          url: `https://www.youtube.com/watch?v=${vid}`,
          durationSec: durSec,
          durationRaw: durRaw,
          thumbnail: pickBestThumbnail(thumbList, vid, true),
          source: 'ytmusic',
          addedBy: { id: 'autoplay', name: 'เล่นอัตโนมัติ' },
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Fetch recommended songs shelves for the Home page (cached 15 minutes).
   */
  async getHomeFeed() {
    if (this._homeCache && this._homeCacheExpires > Date.now()) {
      return this._homeCache;
    }

    const queries = [
      { title: 'เพลงแนะนำสำหรับคุณ', query: 'เพลงฮิตไทยมาแรง', mode: 'music' },
      { title: 'เพลงฮิตติดกระแส', query: 'Top Thai Hits', mode: 'music' },
    ];

    const shelves = [];
    for (const q of queries) {
      try {
        const tracks = await this.search(q.query, 8, q.mode, { skipPrewarm: true });
        if (tracks.length > 0) shelves.push({ title: q.title, tracks });
      } catch {}
    }

    if (shelves.length > 0) {
      this._homeCache = shelves;
      this._homeCacheExpires = Date.now() + 15 * 60 * 1000;
    }
    return shelves;
  }

  async _getInnertube() {
    if (this.yt) return this.yt;
    if (!this._ytInitPromise) {
      this._ytInitPromise = Innertube.create({ lang: 'th', location: 'TH' })
        .then((instance) => {
          this.yt = instance;
          return instance;
        })
        .catch((err) => {
          this._ytInitPromise = null;
          throw err;
        });
    }
    return this._ytInitPromise;
  }

  /**
   * Get live search suggestions (autocomplete) as the user types.
   * Uses Google/YouTube suggest endpoint with explicit UTF-8 decoding
   * so Thai and other non-ASCII text never get garbled.
   */
  async getSuggestions(query) {
    const trimmed = (query || '').trim();
    if (!trimmed) return [];
    try {
      const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=th&q=${encodeURIComponent(trimmed)}`;
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          url,
          {
            family: 4,
            timeout: 8000,
            headers: {
              'Accept-Charset': 'utf-8',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              return resolve('');
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error', reject);
          }
        );
        req.on('timeout', () => {
          req.destroy(new Error('Suggest timeout'));
        });
        req.on('error', reject);
      });
      if (!body) return [];
      const data = JSON.parse(body);
      const list = Array.isArray(data?.[1]) ? data[1] : [];
      return list
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 8);
    } catch {
      return [];
    }
  }

  /**
   * Search music using YouTube Music (clean official songs) + YouTube Video fallback.
   * @param {string} query
   * @param {number} limit
   * @param {'music'|'video'|'all'} mode
   */
  async search(query, limit = 10, mode = 'all', _opts = {}) {
    const trimmed = (query || '').trim();
    if (!trimmed) return [];

    // Direct YouTube / YT Music URL
    const ytIdMatch = trimmed.match(
      /(?:youtube\.com\/watch\?v=|youtu\.be\/|music\.youtube\.com\/watch\?v=)([a-zA-Z0-9_-]{11})/
    );
    if (ytIdMatch) {
      const videoId = ytIdMatch[1];
      try {
        const yt = await this._getInnertube();
        const info = await yt.getBasicInfo(videoId);
        const d = info.basic_info;
        return [
          {
            id: videoId,
            title: d.title || 'YouTube Track',
            artist: d.author || d.channel?.name || 'YouTube',
            url: `https://www.youtube.com/watch?v=${videoId}`,
            durationSec: d.duration || 0,
            durationRaw: formatSec(d.duration || 0),
            thumbnail: d.thumbnail?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            source: trimmed.includes('music.youtube.com') ? 'ytmusic' : 'youtube',
          },
        ];
      } catch {
        return [
          {
            id: videoId,
            title: trimmed,
            artist: 'YouTube',
            url: `https://www.youtube.com/watch?v=${videoId}`,
            durationSec: 0,
            durationRaw: 'YT',
            thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            source: 'youtube',
          },
        ];
      }
    }

    // Spotify URL (track/album/playlist) -> resolve metadata and search YT Music
    if (trimmed.includes('open.spotify.com/')) {
      try {
        if (play.is_expired()) await play.refreshToken();
        const spData = await play.spotify(trimmed);
        if (spData.type === 'track') {
          const term = `${spData.name} ${spData.artists.map((a) => a.name).join(' ')}`;
          const res = await this.search(term, 1, 'music');
          if (res[0]) {
            return [
              {
                ...res[0],
                title: spData.name,
                artist: spData.artists.map((a) => a.name).join(', '),
                source: 'spotify',
                thumbnail: spData.thumbnail?.url || res[0].thumbnail,
              },
            ];
          }
        }
        if (spData.type === 'playlist' || spData.type === 'album') {
          const tracks = await spData.all_tracks();
          const slice = tracks.slice(0, Math.min(limit, 15));
          const resolved = [];
          for (const t of slice) {
            const term = `${t.name} ${t.artists.map((a) => a.name).join(' ')}`;
            const res = await this.search(term, 1, 'music');
            if (res[0]) {
              resolved.push({
                ...res[0],
                title: t.name,
                artist: t.artists.map((a) => a.name).join(', '),
                source: 'spotify',
                thumbnail: t.thumbnail?.url || res[0].thumbnail,
              });
            }
          }
          return resolved;
        }
      } catch (err) {
        console.warn('[MusicService] Spotify URL fallback:', err.message);
      }
    }

    const yt = await this._getInnertube();
    const results = [];
    const seenIds = new Set();

    const wantMusic = mode === 'music' || mode === 'all';
    const wantVideo = mode === 'video' || mode === 'all';

    // Run YouTube Music and YouTube Video searches in parallel when mode === 'all'
    const [musicSettled, videoSettled] = await Promise.all([
      wantMusic
        ? yt.music.search(trimmed, { type: 'song' }).catch((err) => {
            console.warn('[MusicService] YT Music search error:', err.message);
            return null;
          })
        : Promise.resolve(null),
      wantVideo
        ? yt.search(trimmed, { type: 'video' }).catch((err) => {
            console.warn('[MusicService] YouTube search error:', err.message);
            return null;
          })
        : Promise.resolve(null),
    ]);

    const musicTracks = [];
    if (musicSettled) {
      const shelves = Array.isArray(musicSettled.contents)
        ? musicSettled.contents
        : musicSettled.songs?.contents
          ? [{ contents: musicSettled.songs.contents }]
          : [];

      for (const shelf of shelves) {
        for (const item of shelf.contents || []) {
          const videoId =
            item.id || item.flex_columns?.[0]?.title?.endpoint?.payload?.videoId;
          if (!videoId || seenIds.has(videoId)) continue;
          seenIds.add(videoId);

          const title = extractText(item.title) || extractText(item.flex_columns?.[0]?.title) || 'Unknown Song';
          const artists =
            (item.artists || item.authors || [])
              .map((a) => a?.name)
              .filter(Boolean)
              .join(', ') ||
            item.author?.name ||
            'YouTube Music';
          const durSec = item.duration?.seconds || 0;
          const durRaw = item.duration?.text || (durSec ? formatSec(durSec) : '0:00');
          const thumbList = item.thumbnails || item.thumbnail?.contents || [];

          musicTracks.push({
            id: videoId,
            title,
            artist: artists,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            durationSec: durSec,
            durationRaw: durRaw,
            thumbnail: pickBestThumbnail(thumbList, videoId, true),
            source: 'ytmusic',
          });
        }
      }
    }

    const videoTracks = [];
    if (videoSettled) {
      for (const v of videoSettled.videos || []) {
        if (!v.id || seenIds.has(v.id)) continue;
        seenIds.add(v.id);
        const durSec = v.duration?.seconds || 0;
        videoTracks.push({
          id: v.id,
          title: extractText(v.title) || 'YouTube Video',
          artist: v.author?.name || 'YouTube',
          url: `https://www.youtube.com/watch?v=${v.id}`,
          durationSec: durSec,
          durationRaw: v.duration?.text || (durSec ? formatSec(durSec) : 'LIVE'),
          thumbnail: pickBestThumbnail(v.thumbnails || [], v.id, false),
          source: 'youtube',
        });
      }
    }

    if (mode === 'music') {
      results.push(...musicTracks.slice(0, limit));
    } else if (mode === 'video') {
      results.push(...videoTracks.slice(0, limit));
    } else {
      // Interleave/balance YT Music official songs and YouTube videos (MVs, live, remixes)
      const musicCap = Math.min(musicTracks.length, Math.ceil(limit * 0.6));
      results.push(...musicTracks.slice(0, musicCap));
      const remaining = limit - results.length;
      if (remaining > 0) {
        results.push(...videoTracks.slice(0, remaining));
      }
      if (results.length < limit && musicTracks.length > musicCap) {
        results.push(...musicTracks.slice(musicCap, musicCap + (limit - results.length)));
      }
    }

    const finalResults = results.slice(0, limit);
    // Pre-warm only the #1 result when not called from Home feed (keeps RAM under 512MB)
    if (!_opts.skipPrewarm && finalResults[0]) {
      this.prewarmTrack(finalResults[0], true);
    }
    return finalResults;
  }

  /**
   * Resolve and cache direct audio CDN URL + matching HTTP headers using yt-dlp (prevents 403 Forbidden).
   */
  async resolveDirectStream(track, lowBandwidth = false) {
    const cacheId = track.id || track.url;
    const cacheKey = `${cacheId}:${lowBandwidth ? 'low' : 'hd'}`;

    const cached = this._streamCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.info;
    }

    if (this._inFlightResolves.has(cacheKey)) {
      return this._inFlightResolves.get(cacheKey);
    }

    const promise = (async () => {
      let targetUrl = track.url;
      if (!targetUrl || targetUrl.includes('open.spotify.com/')) {
        const term = `${track.title} ${track.artist || ''}`.trim();
        const res = await this.search(term, 1, 'music');
        if (!res[0]) {
          throw new Error(`ไม่พบไฟล์เสียงสำหรับเพลง "${track.title}"`);
        }
        targetUrl = res[0].url;
        track.url = targetUrl;
      }

      await ensureYtdlpBinary();

      const formatSelector = lowBandwidth
        ? 'bestaudio[abr<=96]/bestaudio[abr<=128]/bestaudio/best'
        : 'bestaudio[ext=webm]/bestaudio/best';

      const runYtdlpOnce = (urlToFetch, extraArgs = [], fmtSelector = formatSelector) =>
        this._runSerializedYtdlp(
          () =>
            new Promise((resolve, reject) => {
              const args = [
                '-j',
                '--no-playlist',
                '--no-warnings',
                '--no-check-certificates',
                '--no-cache-dir',
                '--extractor-retries',
                '2',
                '--js-runtimes',
                `node:${process.execPath}`,
                ...(process.platform === 'win32' ? ['--force-ipv4'] : []),
                ...getProxyArg(),
                ...getCookiesArg(),
                ...extraArgs,
                '-f',
                fmtSelector,
                urlToFetch,
              ];
              const proc = spawn(ytdlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

              let out = '';
              let errOut = '';
              proc.stdout.on('data', (d) => (out += d.toString()));
              proc.stderr.on('data', (d) => (errOut += d.toString()));
              proc.on('error', reject);
              proc.on('close', (code) => {
                if (code !== 0 || !out.trim()) {
                  return reject(new Error(errOut.trim() || `yt-dlp exited with code ${code}`));
                }
                try {
                  const info = JSON.parse(out.trim().split(/\r?\n/)[0]);
                  if (!info.url || !info.url.startsWith('http')) {
                    return reject(new Error('yt-dlp did not return a valid stream URL'));
                  }
                  resolve({
                    url: info.url,
                    webpageUrl: info.webpage_url || urlToFetch,
                    headers: info.http_headers || {},
                  });
                } catch (parseErr) {
                  reject(new Error(`Failed to parse yt-dlp metadata: ${parseErr.message}`));
                }
              });
            })
        );

      const cleanTerm = `${track.title || ''} ${track.artist || ''}`
        .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      let streamInfo;
      if (isCloudSoundCloudMode() && cleanTerm) {
        try {
          console.log('[MusicService] CLOUD_MODE: resolving directly via SoundCloud:', cleanTerm);
          streamInfo = await runYtdlpOnce(
            `scsearch1:${cleanTerm}`,
            [],
            'bestaudio[protocol^=http][protocol!*=m3u8]/bestaudio/best'
          );
          streamInfo.ytdlpUrl = streamInfo.webpageUrl || `scsearch1:${cleanTerm}`;
        } catch (scErr) {
          console.warn('[MusicService] SoundCloud direct failed, trying YouTube:', scErr.message);
        }
      }

      if (!streamInfo) {
        try {
          streamInfo = await runYtdlpOnce(targetUrl);
        } catch (firstErr) {
          console.warn('[MusicService] Retrying yt-dlp with android_vr:', firstErr.message);
          try {
            streamInfo = await runYtdlpOnce(targetUrl, [
              '--extractor-args',
              'youtube:player_client=android_vr',
            ]);
          } catch (secondErr) {
            if (!cleanTerm) throw secondErr;
            console.warn('[MusicService] YouTube blocked on cloud IP, falling back to SoundCloud:', cleanTerm);
            streamInfo = await runYtdlpOnce(
              `scsearch1:${cleanTerm}`,
              [],
              'bestaudio[protocol^=http][protocol!*=m3u8]/bestaudio/best'
            );
          }
        }
      }

      if (this._streamCache.size >= 30) {
        const oldestKey = this._streamCache.keys().next().value;
        this._streamCache.delete(oldestKey);
      }
      this._streamCache.set(cacheKey, {
        info: streamInfo,
        expiresAt: Date.now() + 25 * 60 * 1000,
      });
      return streamInfo;
    })();

    this._inFlightResolves.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this._inFlightResolves.delete(cacheKey);
    }
  }

  /**
   * Pre-warm a track in background so first play or skip starts almost instantly.
   */
  prewarmTrack(track, lowBandwidth = false) {
    if (!track) return;
    const cacheId = track.id || track.url;
    const cacheKey = `${cacheId}:${lowBandwidth ? 'low' : 'hd'}`;
    const cached = this._streamCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return;
    if (this._inFlightResolves.has(cacheKey)) return;
    this.resolveDirectStream(track, lowBandwidth).catch(() => {});
  }

  /**
   * Stream audio reliably with a 512KB jitter buffer + network auto-reconnect (smooth even on slow internet).
   * Returns { resource, cleanup }.
   */
  async createResource(track, seekSec = 0, lowBandwidth = false) {
    if (track._prewarming) {
      await track._prewarming;
    }
    const { url: directUrl, headers } = await this.resolveDirectStream(track, lowBandwidth);

    const isHls = directUrl.includes('.m3u8');
    const safeSeek = Math.max(0, Math.floor(Number(seekSec) || 0));

    const ffArgs = isHls
      ? []
      : [
          '-reconnect',
          '1',
          '-reconnect_streamed',
          '1',
          '-reconnect_on_network_error',
          '1',
          '-reconnect_delay_max',
          '3',
        ];

    if (headers['User-Agent']) {
      ffArgs.push('-user_agent', headers['User-Agent']);
    }
    if (!isHls) {
      const headerLines = Object.entries(headers)
        .filter(([k]) => k.toLowerCase() !== 'user-agent')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      if (headerLines) {
        ffArgs.push('-headers', `${headerLines}\r\n`);
      }
    }

    if (safeSeek > 0) {
      ffArgs.push('-ss', String(safeSeek));
    }

    if (!isHls) {
      ffArgs.push('-probesize', '32k', '-analyzeduration', '0');
    }

    ffArgs.push(
      '-i',
      directUrl,
      '-loglevel',
      'error',
      '-vn',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      'pipe:1'
    );

    const ff = spawn(ffmpegPath, ffArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

    // 128KB PCM jitter buffer (~0.7s read-ahead) keeps RAM low on 512MB containers
    const jitterBuffer = new PassThrough({ highWaterMark: 128 * 1024 });
    ff.stdout.pipe(jitterBuffer);

    const startedAt = Date.now();
    let stderrBuf = '';
    ff.stderr.on('data', (d) => {
      stderrBuf += d.toString();
    });
    ff.on('error', (err) => {
      console.error('[MusicService] ffmpeg spawn error:', err.message);
      jitterBuffer.destroy(err);
    });
    ff.on('close', (code) => {
      const ranMs = Date.now() - startedAt;
      if ((code && code !== 0 && !ff.killed) || (!ff.killed && ranMs < 2000)) {
        console.warn(`[MusicService] ffmpeg exited (${code}) after ${ranMs}ms:`, stderrBuf.trim() || '(no stderr)');
      }
      if (!jitterBuffer.destroyed) {
        jitterBuffer.end();
      }
    });

    const resource = createAudioResource(jitterBuffer, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });

    const cleanup = () => {
      try {
        ff.stdout.unpipe(jitterBuffer);
      } catch {}
      try {
        if (!jitterBuffer.destroyed) jitterBuffer.destroy();
      } catch {}
      try {
        if (!ff.killed) ff.kill('SIGKILL');
      } catch {}
    };

    return { resource, cleanup };
  }
}

function extractText(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val.text === 'string') return val.text.trim();
  if (Array.isArray(val.runs)) {
    return val.runs.map((r) => r?.text || '').join('').trim();
  }
  return String(val).trim();
}

function pickBestThumbnail(thumbnails, videoId, isMusic = false) {
  let bestUrl = '';
  let bestWidth = -1;
  if (Array.isArray(thumbnails)) {
    for (const t of thumbnails) {
      const url = t?.url;
      if (!url) continue;
      const w = typeof t.width === 'number' ? t.width : 0;
      if (w >= bestWidth) {
        bestWidth = w;
        bestUrl = url;
      }
    }
  }
  if (bestUrl) {
    if (isMusic && bestUrl.includes('googleusercontent.com')) {
      bestUrl = bestUrl.replace(/=w\d+-h\d+/, '=w544-h544');
    }
    return bestUrl;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function formatSec(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

module.exports = new MusicService();
