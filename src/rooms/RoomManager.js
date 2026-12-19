const EventEmitter = require('events');
const crypto = require('crypto');
const { ChannelType } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  VoiceConnectionDisconnectReason,
  entersState,
  NoSubscriberBehavior,
} = require('@discordjs/voice');
const musicService = require('../music/MusicService');

class RoomManager extends EventEmitter {
  constructor() {
    super();
    /** @type {import('discord.js').Client[]} */
    this.clients = [];
    /** @type {Map<string, object>} key: `${guildId}:${channelId}` */
    this.rooms = new Map();
    /** @type {Map<string, object>} key: `${guildId}:${botUserId}` -> roomKey */
    this.activeBots = new Map();
  }

  registerClient(client) {
    this.clients.push(client);
  }

  _roomKey(guildId, channelId) {
    return `${guildId}:${channelId}`;
  }

  _getOrCreateRoomState(guildId, channelId, channelName = 'Room') {
    const key = this._roomKey(guildId, channelId);
    if (!this.rooms.has(key)) {
      this.rooms.set(key, {
        key,
        guildId,
        channelId,
        channelName,
        queue: [],
        currentTrack: null,
        status: 'idle',
        volume: 80,
        lowBandwidth: true,
        autoplay: true,
        lastTrack: null,
        historyIds: new Set(),
        _stoppedManually: false,
        connection: null,
        player: null,
        resource: null,
        cleanupStream: null,
        playGen: 0,
        seekOffsetSec: 0,
        playbackStartedAt: null,
        pausedAt: null,
        _isSeeking: false,
        botClient: null,
        idleTimer: null,
        _connectPromise: null,
      });
    } else if (channelName) {
      this.rooms.get(key).channelName = channelName;
    }
    return this.rooms.get(key);
  }

  /**
   * Build a serializable list of voice rooms for a single guild (never mix servers).
   */
  getRoomsSnapshot(guildId = null) {
    const mainClient = this.clients[0];
    if (!mainClient || !mainClient.isReady()) return [];

    const targetGuild = guildId
      ? mainClient.guilds.cache.get(guildId)
      : [...mainClient.guilds.cache.values()][0];
    const guilds = targetGuild ? [targetGuild] : [];

    const result = [];
    for (const guild of guilds) {
      const voiceChannels = guild.channels.cache
        .filter((ch) => ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice)
        .sort((a, b) => a.rawPosition - b.rawPosition);

      for (const ch of voiceChannels.values()) {
        const state = this._getOrCreateRoomState(guild.id, ch.id, ch.name);
        const members = [...ch.members.values()]
          .filter((m) => !m.user.bot)
          .map((m) => ({
            id: m.id,
            username: m.user.username,
            displayName: m.displayName,
            avatar: m.user.displayAvatarURL({ size: 64 }),
          }));

        result.push({
          guildId: guild.id,
          guildName: guild.name,
          channelId: ch.id,
          channelName: ch.name,
          members,
          currentTrack: state.currentTrack,
          status: state.status,
          elapsedSec: this._getElapsedSec(state),
          volume: state.volume,
          lowBandwidth: state.lowBandwidth,
          queue: state.queue,
          hasBotConnected: Boolean(state.connection),
        });
      }
    }
    return result;
  }

  /**
   * Check whether a Discord user is currently inside the specified voice channel.
   */
  isUserInRoom(guildId, channelId, userId) {
    if (!guildId || !channelId || !userId || userId === 'web-guest') return false;
    const mainClient = this.clients[0];
    if (!mainClient) return false;
    const guild = mainClient.guilds.cache.get(guildId);
    if (!guild) return false;
    const member = guild.members.cache.get(userId);
    return Boolean(member && member.voice?.channelId === channelId);
  }

  /**
   * Find which voice channel a user is currently in.
   */
  findUserRoom(guildId, userId) {
    const mainClient = this.clients[0];
    if (!mainClient) return null;
    const guild = mainClient.guilds.cache.get(guildId);
    if (!guild) return null;
    const member = guild.members.cache.get(userId);
    if (!member || !member.voice?.channel) return null;
    return {
      guildId: guild.id,
      channelId: member.voice.channel.id,
      channelName: member.voice.channel.name,
    };
  }

  _getElapsedSec(room) {
    if (!room.currentTrack) return 0;
    if (room.status === 'paused' && room.pausedAt && room.playbackStartedAt) {
      return Math.max(0, Math.floor(room.seekOffsetSec + (room.pausedAt - room.playbackStartedAt) / 1000));
    }
    if (room.status === 'playing' && room.playbackStartedAt) {
      return Math.max(0, Math.floor(room.seekOffsetSec + (Date.now() - room.playbackStartedAt) / 1000));
    }
    return room.seekOffsetSec || 0;
  }

  _emitUpdate(guildId) {
    this.emit('roomsUpdated', {
      guildId,
      rooms: this.getRoomsSnapshot(guildId),
    });
  }

  _findAvailableBotClient(guildId, preferredClient = null) {
    if (preferredClient) {
      const botKey = `${guildId}:${preferredClient.user.id}`;
      if (!this.activeBots.has(botKey) && preferredClient.guilds.cache.has(guildId)) {
        return preferredClient;
      }
    }
    for (const client of this.clients) {
      if (!client.isReady()) continue;
      if (!client.guilds.cache.has(guildId)) continue;
      const botKey = `${guildId}:${client.user.id}`;
      if (!this.activeBots.has(botKey)) {
        return client;
      }
    }
    // Reclaim a bot if its current room is idle (empty queue) or has 0 human listeners
    for (const client of this.clients) {
      if (!client.isReady() || !client.guilds.cache.has(guildId)) continue;
      const botKey = `${guildId}:${client.user.id}`;
      const occupiedRoomKey = this.activeBots.get(botKey);
      const occupiedRoom = occupiedRoomKey ? this.rooms.get(occupiedRoomKey) : null;
      if (!occupiedRoom) {
        this.activeBots.delete(botKey);
        return client;
      }
      const ch = client.guilds.cache.get(guildId)?.channels.cache.get(occupiedRoom.channelId);
      const humanCount = ch ? [...ch.members.values()].filter((m) => !m.user.bot).length : 0;
      if ((occupiedRoom.status === 'idle' && occupiedRoom.queue.length === 0) || humanCount === 0) {
        this._cleanupConnection(occupiedRoom);
        this._emitUpdate(guildId);
        return client;
      }
    }
    return null;
  }

  async _ensureVoiceConnection(room) {
    if (room._connectPromise) {
      return room._connectPromise;
    }

    if (
      room.connection &&
      room.player &&
      room.connection.state.status !== VoiceConnectionStatus.Destroyed &&
      room.connection.state.status !== VoiceConnectionStatus.Disconnected
    ) {
      if (room.connection.state.status !== VoiceConnectionStatus.Ready) {
        await entersState(room.connection, VoiceConnectionStatus.Ready, 20_000);
      }
      return room.connection;
    }

    if (room.connection || room.player) {
      this._cleanupConnection(room, { keepQueueState: true });
    }

    room._connectPromise = this._createVoiceConnection(room).finally(() => {
      room._connectPromise = null;
    });
    return room._connectPromise;
  }

  async _createVoiceConnection(room) {
    const botClient = this._findAvailableBotClient(room.guildId, room.botClient);
    if (!botClient) {
      throw new Error(
        'All available bot instances are currently playing in other rooms in this server. Add WORKER_TOKENS in .env to play in multiple rooms at the same time, or stop another room first.'
      );
    }

    const guild = botClient.guilds.cache.get(room.guildId);
    if (!guild) {
      throw new Error('Bot is not a member of this Discord server.');
    }

    const connection = joinVoiceChannel({
      channelId: room.channelId,
      guildId: room.guildId,
      adapterCreator: guild.voiceAdapterCreator,
      group: botClient.user.id,
      selfDeaf: true,
    });

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });

    connection.subscribe(player);

    const botKey = `${room.guildId}:${botClient.user.id}`;
    this.activeBots.set(botKey, room.key);
    room.connection = connection;
    room.player = player;
    room.botClient = botClient;

    player.on('stateChange', (oldState, newState) => {
      if (room.player !== player) return;
      if (oldState.status !== newState.status) {
        console.log(`[AudioPlayer] ${room.channelName}: ${oldState.status} -> ${newState.status}`);
      }
    });

    player.on(AudioPlayerStatus.Idle, () => {
      if (room.player !== player || room._isSeeking) return;
      this._playNext(room).catch((err) => {
        console.error(`[RoomManager] Error playing next track in ${room.channelName}:`, err);
      });
    });

    player.on('error', (err) => {
      if (room.player !== player) return;
      if (room._isSeeking && err.message === 'Premature close') return;
      const trackTitle = err.resource?.metadata?.title || room.currentTrack?.title || 'unknown';
      console.error(`[AudioPlayer] Error in ${room.channelName} (${trackTitle}):`, err.message);
      // @discordjs/voice transitions AudioPlayer to Idle after emitting 'error',
      // so AudioPlayerStatus.Idle handler will advance to the next track.
    });

    connection.on('error', (err) => {
      if (room.connection !== connection) return;
      console.error(`[RoomManager] VoiceConnection error in ${room.channelName}:`, err.message);
    });

    connection.on('stateChange', (oldState, newState) => {
      if (room.connection !== connection) return;
      if (oldState.status !== newState.status) {
        const extra =
          newState.status === VoiceConnectionStatus.Disconnected
            ? ` (reason=${newState.reason}, closeCode=${newState.closeCode ?? 'none'})`
            : '';
        console.log(`[Voice] ${room.channelName}: ${oldState.status} -> ${newState.status}${extra}`);
      }
    });

    connection.on(VoiceConnectionStatus.Disconnected, async (_oldState, newState) => {
      if (room.connection !== connection) return;
      // If kicked or disconnected with 4014, still allow brief reconnect window (e.g. channel move)
      if (
        newState.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
        newState.closeCode === 4014
      ) {
        try {
          await entersState(connection, VoiceConnectionStatus.Connecting, 5_000);
          return;
        } catch {
          if (room.connection === connection) {
            this._cleanupConnection(room);
            this._emitUpdate(room.guildId);
          }
          return;
        }
      }
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (room.connection === connection) {
          this._cleanupConnection(room);
          this._emitUpdate(room.guildId);
        }
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (room.connection === connection) {
        console.warn(`[Voice] ${room.channelName}: connection destroyed externally, cleaning up`);
        this._cleanupConnection(room);
        this._emitUpdate(room.guildId);
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (err) {
      if (room.connection === connection) {
        this._cleanupConnection(room);
      }
      throw new Error(`Could not connect to voice channel "${room.channelName}": ${err.message}`);
    }

    return connection;
  }

  _cleanupStream(room) {
    if (room.cleanupStream) {
      try {
        room.cleanupStream();
      } catch {}
      room.cleanupStream = null;
    }
  }

  _cleanupConnection(room, { keepQueueState = false } = {}) {
    if (!keepQueueState) {
      room.playGen = (room.playGen || 0) + 1;
      this._cleanupStream(room);
      if (room.idleTimer) {
        clearTimeout(room.idleTimer);
        room.idleTimer = null;
      }
      room.currentTrack = null;
      room.status = 'idle';
    }

    const oldPlayer = room.player;
    const oldConnection = room.connection;
    const oldBotClient = room.botClient;

    room.player = null;
    room.connection = null;
    room.resource = null;
    room.botClient = null;

    if (oldPlayer) {
      try {
        oldPlayer.removeAllListeners();
        oldPlayer.stop(true);
      } catch {}
    }
    if (oldConnection) {
      try {
        oldConnection.removeAllListeners();
        if (oldConnection.state.status !== VoiceConnectionStatus.Destroyed) {
          oldConnection.destroy();
        }
      } catch {}
    }
    if (oldBotClient?.user) {
      const botKey = `${room.guildId}:${oldBotClient.user.id}`;
      if (this.activeBots.get(botKey) === room.key) {
        this.activeBots.delete(botKey);
      }
    }
  }

  async addTrack(guildId, channelId, track, addedBy = { id: 'web', name: 'Guest' }) {
    const mainClient = this.clients[0];
    const guild = mainClient?.guilds.cache.get(guildId);
    const channel = guild?.channels.cache.get(channelId);
    const room = this._getOrCreateRoomState(guildId, channelId, channel?.name || 'Room');

    const queueItem = {
      queueId: crypto.randomUUID(),
      ...track,
      addedBy,
      addedAt: Date.now(),
    };

    room.queue.push(queueItem);

    if (room.status === 'idle' && !room.currentTrack) {
      await this._playNext(room);
    } else {
      // Pre-warm only the next 1 song in queue (keeps RAM low on 512MB hosts)
      if (room.queue[0]) {
        musicService.prewarmTrack(room.queue[0], room.lowBandwidth);
      }
      this._emitUpdate(guildId);
    }

    return queueItem;
  }

  async _playNext(room) {
    const gen = ++room.playGen;
    this._cleanupStream(room);

    if (room.idleTimer) {
      clearTimeout(room.idleTimer);
      room.idleTimer = null;
    }

    if (room.queue.length === 0) {
      // If Autoplay is enabled and we didn't manually stop, fetch a related YouTube Music song
      if (room.autoplay && !room._stoppedManually && room.lastTrack) {
        const related = await musicService.getRelatedTrack(room.lastTrack, room.historyIds);
        if (gen !== room.playGen) return;
        if (related) {
          room.queue.push({
            queueId: crypto.randomUUID(),
            ...related,
            addedAt: Date.now(),
          });
        }
      }
    }

    if (room.queue.length === 0) {
      room.currentTrack = null;
      room.status = 'idle';
      room.resource = null;
      room.seekOffsetSec = 0;
      room.playbackStartedAt = null;
      room.pausedAt = null;
      this._emitUpdate(room.guildId);

      // Leave voice channel after 2 minutes of inactivity
      room.idleTimer = setTimeout(() => {
        if (room.status === 'idle' && room.queue.length === 0) {
          this._cleanupConnection(room);
          this._emitUpdate(room.guildId);
        }
      }, 120_000);
      return;
    }

    const nextTrack = room.queue.shift();
    room._stoppedManually = false;
    room.currentTrack = nextTrack;
    room.lastTrack = nextTrack;
    if (nextTrack.id) {
      room.historyIds.add(nextTrack.id);
      if (room.historyIds.size > 50) {
        const oldest = room.historyIds.values().next().value;
        room.historyIds.delete(oldest);
      }
    }
    room.status = 'playing';
    this._emitUpdate(room.guildId);

    // Pre-warm only the next 1 track in the background
    if (room.queue[0]) {
      musicService.prewarmTrack(room.queue[0], room.lowBandwidth);
    }

    try {
      await this._ensureVoiceConnection(room);
      if (gen !== room.playGen || !room.player || !room.connection) return;

      const { resource, cleanup } = await musicService.createResource(nextTrack, 0, room.lowBandwidth);
      if (gen !== room.playGen || !room.player || !room.connection) {
        cleanup();
        return;
      }

      if (room.connection.state.status !== VoiceConnectionStatus.Ready) {
        await entersState(room.connection, VoiceConnectionStatus.Ready, 10_000);
        if (gen !== room.playGen || !room.player) {
          cleanup();
          return;
        }
      }

      if (resource.volume) {
        resource.volume.setVolume(room.volume / 100);
      }
      if (resource.encoder?.setBitrate) {
        resource.encoder.setBitrate(room.lowBandwidth ? 64000 : 96000);
      }
      room.resource = resource;
      room.cleanupStream = cleanup;
      room.seekOffsetSec = 0;
      room.playbackStartedAt = Date.now();
      room.pausedAt = null;
      room.player.play(resource);
      console.log(`[AudioPlayer] ${room.channelName}: started playing "${nextTrack.title}"`);
      this._emitUpdate(room.guildId);
    } catch (err) {
      if (gen !== room.playGen) return;
      console.error(`[RoomManager] Failed to play "${nextTrack.title}":`, err.message);
      room.currentTrack = null;
      room.status = 'idle';
      this._emitUpdate(room.guildId);
      // Automatically try next song in queue if this one failed
      if (room.queue.length > 0) {
        return this._playNext(room);
      }
      // Schedule idle disconnect if nothing left in queue
      room.idleTimer = setTimeout(() => {
        if (room.status === 'idle' && room.queue.length === 0) {
          this._cleanupConnection(room);
          this._emitUpdate(room.guildId);
        }
      }, 120_000);
      throw err;
    }
  }

  moveTrack(guildId, channelId, fromIndex, toIndex) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    if (
      fromIndex < 0 ||
      fromIndex >= room.queue.length ||
      toIndex < 0 ||
      toIndex >= room.queue.length
    ) {
      return false;
    }
    const [moved] = room.queue.splice(fromIndex, 1);
    room.queue.splice(toIndex, 0, moved);
    this._emitUpdate(guildId);
    return true;
  }

  removeTrack(guildId, channelId, queueId) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    const before = room.queue.length;
    room.queue = room.queue.filter((item) => item.queueId !== queueId);
    if (room.queue.length !== before) {
      this._emitUpdate(guildId);
      return true;
    }
    return false;
  }

  clearQueue(guildId, channelId) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    room.queue = [];
    this._emitUpdate(guildId);
    return true;
  }

  async skip(guildId, channelId) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    if (!room.currentTrack && room.queue.length === 0) return false;

    if (room.player && room.player.state.status !== AudioPlayerStatus.Idle) {
      // Stop player FIRST so it unsubscribes before we destroy the stream (prevents Premature close)
      room.player.stop(true);
      this._cleanupStream(room);
      return true;
    }
    this._cleanupStream(room);
    // If player was Idle (e.g. still loading/resolving track), advance immediately
    await this._playNext(room);
    return true;
  }

  togglePause(guildId, channelId) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room || !room.player) return null;
    if (room.status === 'playing') {
      if (room.player.pause(true)) {
        room.status = 'paused';
        room.pausedAt = Date.now();
      }
    } else if (room.status === 'paused') {
      if (room.player.unpause()) {
        if (room.pausedAt && room.playbackStartedAt) {
          room.seekOffsetSec += (room.pausedAt - room.playbackStartedAt) / 1000;
        }
        room.playbackStartedAt = Date.now();
        room.pausedAt = null;
        room.status = 'playing';
      }
    }
    this._emitUpdate(guildId);
    return room.status;
  }

  async seek(guildId, channelId, seconds) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room || !room.currentTrack || !room.player || !room.connection) return false;

    const maxDur = room.currentTrack.durationSec || 0;
    const targetSec = maxDur > 0
      ? Math.max(0, Math.min(maxDur - 1, Math.floor(Number(seconds) || 0)))
      : Math.max(0, Math.floor(Number(seconds) || 0));

    const gen = ++room.playGen;
    room._isSeeking = true;
    const oldCleanup = room.cleanupStream;
    room.cleanupStream = null;

    try {
      const { resource, cleanup } = await musicService.createResource(
        room.currentTrack,
        targetSec,
        room.lowBandwidth
      );
      if (gen !== room.playGen || !room.player || !room.connection) {
        cleanup();
        if (oldCleanup) {
          try { oldCleanup(); } catch {}
        }
        return false;
      }
      if (resource.volume) {
        resource.volume.setVolume(room.volume / 100);
      }
      if (resource.encoder?.setBitrate) {
        resource.encoder.setBitrate(room.lowBandwidth ? 64000 : 96000);
      }
      room.resource = resource;
      room.cleanupStream = cleanup;
      room.seekOffsetSec = targetSec;
      room.playbackStartedAt = Date.now();
      room.pausedAt = null;
      room.status = 'playing';
      room.player.play(resource);
      if (oldCleanup) {
        try { oldCleanup(); } catch {}
      }
      console.log(`[AudioPlayer] ${room.channelName}: seeked "${room.currentTrack.title}" to ${targetSec}s`);
      this._emitUpdate(guildId);
      return true;
    } finally {
      room._isSeeking = false;
    }
  }

  stop(guildId, channelId) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    room._stoppedManually = true;
    room.lastTrack = null;
    room.queue = [];
    this._cleanupConnection(room);
    this._emitUpdate(guildId);
    return true;
  }

  setVolume(guildId, channelId, volume) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    const clamped = Math.max(0, Math.min(150, Number(volume) || 80));
    room.volume = clamped;
    if (room.resource?.volume) {
      room.resource.volume.setVolume(clamped / 100);
    }
    this._emitUpdate(guildId);
    return true;
  }

  setLowBandwidth(guildId, channelId, enabled) {
    const room = this.rooms.get(this._roomKey(guildId, channelId));
    if (!room) return false;
    room.lowBandwidth = Boolean(enabled);
    if (room.resource?.encoder?.setBitrate) {
      room.resource.encoder.setBitrate(room.lowBandwidth ? 64000 : 96000);
    }
    for (const upcoming of room.queue.slice(0, 2)) {
      musicService.prewarmTrack(upcoming, room.lowBandwidth);
    }
    this._emitUpdate(guildId);
    return true;
  }

  notifyVoiceStateChanged(guildId) {
    this._emitUpdate(guildId);
  }
}

module.exports = new RoomManager();
