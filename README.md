# Discord Room Music Bot

A Discord music bot with a live **Web Dashboard** designed for managing multiple voice rooms (Room 1, Room 2, etc.), one-click **+ Add** music playback, optional **Spotify / YouTube / YouTube Music** account linking (or **Guest Mode** with no login required), and a real-time **Queue** where users in the same room can **reorder** or **delete** songs.

## Features
- **Per-Room Management**: Tracks every voice channel and which users are currently inside each room in real time.
- **Web Dashboard (`http://localhost:3000`)**:
  - Run `/panel` in Discord to get a direct link to your current room.
  - **No account required**: Search YouTube or paste YouTube / YT Music / Spotify links and click **+ Add**.
  - **Optional Account Linking**: Connect **Spotify** or **YouTube / YT Music** via OAuth to browse and add from your personal saved/liked tracks.
  - **Collaborative Room Queue**: Anyone in the room can drag-and-drop or click `↑` / `↓` to reorder songs, or `🗑️` to remove them from the queue.
- **Discord Slash Commands**: `/panel`, `/rooms`, `/play`, `/queue`, `/skip`, `/pause`, `/stop`.
- **Multi-Room Simultaneous Playback**: Supports optional `WORKER_TOKENS` in `.env` so multiple voice rooms in the same Discord server can play different music at the same time (Discord limits 1 voice connection per bot token per server).

## Setup

1. **Create a Discord Bot**:
   - Go to the [Discord Developer Portal](https://discord.com/developers/applications) and create a New Application.
   - Under **Bot**, copy your **Token**, and enable **Server Members Intent** if needed (not strictly required; `Guilds` and `GuildVoiceStates` are used).
   - Under **OAuth2 -> URL Generator**, select `bot` and `applications.commands`, with permissions: `View Channels`, `Send Messages`, `Connect`, `Speak`, `Use Slash Commands`, and invite the bot to your server.

2. **Configure `.env`**:
   ```bash
   cp .env.example .env
   ```
   Fill in `DISCORD_TOKEN` and `CLIENT_ID`.
   - *(Optional)* Add `SPOTIFY_CLIENT_ID` & `SPOTIFY_CLIENT_SECRET` (redirect URI: `http://localhost:3000/auth/spotify/callback`).
   - *(Optional)* Add `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` (redirect URI: `http://localhost:3000/auth/google/callback`).
   - *(Optional)* Add `WORKER_TOKENS=token2,token3` if you want multiple rooms in the same server to play simultaneously.

3. **Run the Bot**:
   ```bash
   npm start
   ```
   Open `http://localhost:3000` or type `/panel` in Discord!
