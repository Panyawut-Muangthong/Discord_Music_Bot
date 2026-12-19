const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const roomManager = require('../rooms/RoomManager');
const musicService = require('../music/MusicService');

// In-memory user session store for optional Spotify / Google (YouTube / YT Music) OAuth tokens
const sessions = new Map();

function getSession(sessionId) {
  if (!sessionId) return null;
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, { spotify: null, google: null });
  }
  return sessions.get(sessionId);
}

function getBaseUrl(req) {
  if (process.env.DASHBOARD_URL) {
    return process.env.DASHBOARD_URL.replace(/\/+$/, '');
  }
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  }
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  }
  return `${req.protocol}://${req.get('host')}`;
}

function startWebServer(port = 3000) {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server);

  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));

  // Broadcast live room/queue updates ONLY to clients viewing that specific Discord server
  roomManager.on('roomsUpdated', (payload) => {
    if (payload?.guildId) {
      io.to(`guild:${payload.guildId}`).emit('rooms:update', payload.rooms);
    }
  });

  io.on('connection', (socket) => {
    const initialGuild = socket.handshake.query?.guildId || null;
    if (initialGuild) {
      socket.join(`guild:${initialGuild}`);
      socket.emit('rooms:update', roomManager.getRoomsSnapshot(initialGuild));
    } else {
      const fallbackRooms = roomManager.getRoomsSnapshot(null);
      const fallbackGuildId = fallbackRooms[0]?.guildId;
      if (fallbackGuildId) {
        socket.join(`guild:${fallbackGuildId}`);
      }
      socket.emit('rooms:update', fallbackRooms);
    }

    socket.on('subscribe:guild', (guildId) => {
      if (!guildId) return;
      for (const r of socket.rooms) {
        if (r.startsWith('guild:')) socket.leave(r);
      }
      socket.join(`guild:${guildId}`);
      socket.emit('rooms:update', roomManager.getRoomsSnapshot(guildId));
    });
  });

  // Enforce that only users currently inside the target voice channel can modify it
  function requireRoomMember(req, res, next) {
    const { guildId, channelId } = req.params;
    const userId =
      req.headers['x-user-id'] ||
      req.body?.userId ||
      req.body?.addedBy?.id ||
      '';
    if (!roomManager.isUserInRoom(guildId, channelId, String(userId))) {
      return res.status(403).json({
        error: 'คุณต้องอยู่ในห้องเสียงนี้เท่านั้นจึงจะเพิ่มเพลงหรือจัดการคิวของห้องนี้ได้ (พิมพ์ /panel ใน Discord)',
      });
    }
    next();
  }

  // Healthcheck endpoint for 24/7 cloud hosting (Railway / Render / Fly.io)
  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      botsOnline: roomManager.clients.filter((c) => c.isReady()).length,
    });
  });

  app.get('/api/logs', (req, res) => {
    res.json({ logs: global.__botLogs || [] });
  });

  // --- Rooms & Playback API ---

  app.get('/api/rooms', (req, res) => {
    const guildId = req.query.guildId || null;
    res.json({ rooms: roomManager.getRoomsSnapshot(guildId) });
  });

  app.get('/api/home', async (req, res) => {
    try {
      const shelves = await musicService.getHomeFeed();
      res.json({ shelves });
    } catch (err) {
      res.status(500).json({ error: err.message, shelves: [] });
    }
  });

  app.get('/api/search', async (req, res) => {
    try {
      const q = req.query.q || '';
      const mode = req.query.mode || 'all';
      const tracks = await musicService.search(q, 12, mode);
      res.json({ tracks });
    } catch (err) {
      console.error('[Web] /add error:', err);
      res.status(500).json({ error: err?.message || String(err) || 'Failed to add track' });
    }
  });

  app.get('/api/suggestions', async (req, res) => {
    try {
      const q = req.query.q || '';
      const suggestions = await musicService.getSuggestions(q);
      res.json({ suggestions });
    } catch {
      res.json({ suggestions: [] });
    }
  });

  app.post('/api/prewarm', (req, res) => {
    const { track, lowBandwidth } = req.body || {};
    if (track && (track.id || track.url)) {
      musicService.prewarmTrack(track, lowBandwidth !== false);
    }
    res.status(204).end();
  });

  app.post('/api/rooms/:guildId/:channelId/add', requireRoomMember, async (req, res) => {
    try {
      const { guildId, channelId } = req.params;
      const { track, addedBy } = req.body;
      if (!track || !track.url) {
        return res.status(400).json({ error: 'Missing track data.' });
      }
      const item = await roomManager.addTrack(guildId, channelId, track, addedBy);
      res.json({ ok: true, item });
    } catch (err) {
      console.error('[Web] /add error:', err);
      res.status(500).json({ error: err?.message || String(err) || 'Failed to add track' });
    }
  });

  app.post('/api/rooms/:guildId/:channelId/reorder', requireRoomMember, (req, res) => {
    const { guildId, channelId } = req.params;
    const { fromIndex, toIndex } = req.body;
    const ok = roomManager.moveTrack(guildId, channelId, Number(fromIndex), Number(toIndex));
    if (!ok) return res.status(400).json({ error: 'Invalid queue indices.' });
    res.json({ ok: true });
  });

  app.delete('/api/rooms/:guildId/:channelId/queue/:queueId', requireRoomMember, (req, res) => {
    const { guildId, channelId, queueId } = req.params;
    const ok = roomManager.removeTrack(guildId, channelId, queueId);
    if (!ok) return res.status(404).json({ error: 'Track not found in queue.' });
    res.json({ ok: true });
  });

  app.post('/api/rooms/:guildId/:channelId/skip', requireRoomMember, async (req, res) => {
    const { guildId, channelId } = req.params;
    const ok = await roomManager.skip(guildId, channelId);
    res.json({ ok });
  });

  app.post('/api/rooms/:guildId/:channelId/pause', requireRoomMember, (req, res) => {
    const { guildId, channelId } = req.params;
    const status = roomManager.togglePause(guildId, channelId);
    res.json({ ok: Boolean(status), status });
  });

  app.post('/api/rooms/:guildId/:channelId/stop', requireRoomMember, (req, res) => {
    const { guildId, channelId } = req.params;
    const ok = roomManager.stop(guildId, channelId);
    res.json({ ok });
  });

  app.post('/api/rooms/:guildId/:channelId/volume', requireRoomMember, (req, res) => {
    const { guildId, channelId } = req.params;
    const ok = roomManager.setVolume(guildId, channelId, req.body.volume);
    res.json({ ok });
  });

  app.post('/api/rooms/:guildId/:channelId/seek', requireRoomMember, async (req, res) => {
    try {
      const { guildId, channelId } = req.params;
      const ok = await roomManager.seek(guildId, channelId, req.body.seconds);
      res.json({ ok });
    } catch (err) {
      console.error('[Web] /add error:', err);
      res.status(500).json({ error: err?.message || String(err) || 'Failed to add track' });
    }
  });

  app.post('/api/rooms/:guildId/:channelId/low-bandwidth', requireRoomMember, (req, res) => {
    const { guildId, channelId } = req.params;
    const ok = roomManager.setLowBandwidth(guildId, channelId, req.body.enabled);
    res.json({ ok });
  });

  // --- Account Connection Status & Optional OAuth Flows ---

  app.get('/api/connections', (req, res) => {
    const session = getSession(req.query.session);
    res.json({
      oauthConfigured: {
        spotify: Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET),
        google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
      },
      connected: {
        spotify: session?.spotify ? { name: session.spotify.name } : null,
        google: session?.google ? { name: session.google.name } : null,
      },
    });
  });

  app.post('/api/connections/disconnect', (req, res) => {
    const { session: sessionId, provider } = req.body;
    const session = getSession(sessionId);
    if (session && (provider === 'spotify' || provider === 'google')) {
      session[provider] = null;
    }
    res.json({ ok: true });
  });

  // Spotify OAuth
  app.get('/auth/spotify', (req, res) => {
    if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
      return res.status(400).send('Spotify OAuth is not configured in .env (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET). You can still search & paste Spotify links without connecting!');
    }
    const sessionId = req.query.session || crypto.randomUUID();
    const redirectUri = `${getBaseUrl(req)}/auth/spotify/callback`;
    const params = new URLSearchParams({
      client_id: process.env.SPOTIFY_CLIENT_ID,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'user-read-private user-library-read playlist-read-private',
      state: sessionId,
    });
    res.redirect(`https://accounts.spotify.com/authorize?${params.toString()}`);
  });

  app.get('/auth/spotify/callback', async (req, res) => {
    const { code, state: sessionId } = req.query;
    if (!code || !sessionId) return res.redirect('/?authError=spotify');
    try {
      const redirectUri = `${getBaseUrl(req)}/auth/spotify/callback`;
      const creds = Buffer.from(
        `${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`
      ).toString('base64');

      const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${creds}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) throw new Error('No Spotify access token returned');

      const profileRes = await fetch('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const profile = await profileRes.json();

      const session = getSession(sessionId);
      session.spotify = {
        accessToken: tokenData.access_token,
        name: profile.display_name || profile.id || 'Spotify User',
      };
      res.redirect(`/?connected=spotify&session=${encodeURIComponent(sessionId)}`);
    } catch (err) {
      console.error('[Auth] Spotify callback error:', err.message);
      res.redirect('/?authError=spotify');
    }
  });

  app.get('/api/library/spotify', async (req, res) => {
    const session = getSession(req.query.session);
    if (!session?.spotify?.accessToken) {
      return res.status(401).json({ error: 'Spotify account not connected.' });
    }
    try {
      const savedRes = await fetch('https://api.spotify.com/v1/me/tracks?limit=15', {
        headers: { Authorization: `Bearer ${session.spotify.accessToken}` },
      });
      const saved = await savedRes.json();
      const tracks = (saved.items || []).map(({ track }) => ({
        id: track.id,
        title: track.name,
        artist: track.artists.map((a) => a.name).join(', '),
        url: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`,
        durationSec: Math.round((track.duration_ms || 0) / 1000),
        durationRaw: formatMs(track.duration_ms || 0),
        thumbnail: track.album?.images?.[0]?.url || '',
        source: 'spotify',
      }));
      res.json({ tracks });
    } catch (err) {
      console.error('[Web] /add error:', err);
      res.status(500).json({ error: err?.message || String(err) || 'Failed to add track' });
    }
  });

  // Google / YouTube / YouTube Music OAuth
  app.get('/auth/google', (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(400).send('Google/YouTube OAuth is not configured in .env (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). You can still search YouTube & YT Music without connecting!');
    }
    const sessionId = req.query.session || crypto.randomUUID();
    const redirectUri = `${getBaseUrl(req)}/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/userinfo.profile',
      access_type: 'online',
      state: sessionId,
    });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  app.get('/auth/google/callback', async (req, res) => {
    const { code, state: sessionId } = req.query;
    if (!code || !sessionId) return res.redirect('/?authError=google');
    try {
      const redirectUri = `${getBaseUrl(req)}/auth/google/callback`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) throw new Error('No Google access token returned');

      const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const profile = await profileRes.json();

      const session = getSession(sessionId);
      session.google = {
        accessToken: tokenData.access_token,
        name: profile.name || 'YouTube User',
      };
      res.redirect(`/?connected=google&session=${encodeURIComponent(sessionId)}`);
    } catch (err) {
      console.error('[Auth] Google callback error:', err.message);
      res.redirect('/?authError=google');
    }
  });

  app.get('/api/library/youtube', async (req, res) => {
    const session = getSession(req.query.session);
    if (!session?.google?.accessToken) {
      return res.status(401).json({ error: 'YouTube / YT Music account not connected.' });
    }
    try {
      const likedRes = await fetch(
        'https://www.googleapis.com/youtube/v3/videos?part=snippet&myRating=like&maxResults=15',
        { headers: { Authorization: `Bearer ${session.google.accessToken}` } }
      );
      const liked = await likedRes.json();
      const tracks = (liked.items || []).map((v) => ({
        id: v.id,
        title: v.snippet?.title || 'YouTube Video',
        artist: v.snippet?.channelTitle || 'YouTube',
        url: `https://www.youtube.com/watch?v=${v.id}`,
        durationSec: 0,
        durationRaw: 'YT',
        thumbnail: v.snippet?.thumbnails?.medium?.url || '',
        source: 'youtube',
      }));
      res.json({ tracks });
    } catch (err) {
      console.error('[Web] /add error:', err);
      res.status(500).json({ error: err?.message || String(err) || 'Failed to add track' });
    }
  });

  server.listen(port, () => {
    console.log(`[Web] Room Music Dashboard running at http://localhost:${port}`);
  });

  return server;
}

function formatMs(ms) {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

module.exports = { startWebServer };
