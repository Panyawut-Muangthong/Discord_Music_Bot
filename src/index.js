require('dotenv').config();

// In-memory ring buffer of recent console logs for remote diagnostics (/api/logs)
global.__botLogs = [];
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${args
      .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'object' ? JSON.stringify(a) : String(a)))
      .join(' ')}`;
    global.__botLogs.push(line);
    if (global.__botLogs.length > 120) global.__botLogs.shift();
    orig(...args);
  };
}

const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const roomManager = require('./rooms/RoomManager');
const { commandDefinitions, handleInteraction } = require('./commands/commands');
const { startWebServer } = require('./web/server');

const PORT = Number(process.env.PORT || 3000);
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;

if (!DISCORD_TOKEN) {
  console.warn('⚠️ ยังไม่ได้ตั้งค่า DISCORD_TOKEN ในไฟล์ .env — กำลังเปิดเฉพาะหน้าเว็บแดชบอร์ดที่ http://localhost:' + PORT);
}

function createBotClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });
}

async function registerSlashCommands() {
  if (!CLIENT_ID) {
    console.warn('⚠️ ยังไม่ได้ตั้งค่า CLIENT_ID ในไฟล์ .env; ข้ามการลงทะเบียนคำสั่ง Slash');
    return;
  }
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), {
    body: commandDefinitions.map((c) => c.toJSON()),
  });
  console.log('[Discord] ลงทะเบียนคำสั่ง Slash เรียบร้อยแล้ว');
}

async function main() {
  // Start Web Dashboard
  startWebServer(PORT);

  if (!DISCORD_TOKEN) {
    return;
  }

  // Main Discord Bot
  const mainClient = createBotClient();
  roomManager.registerClient(mainClient);

  mainClient.once('ready', async () => {
    console.log(`[Discord] Main bot logged in as ${mainClient.user.tag}`);
    try {
      await registerSlashCommands();
    } catch (err) {
      console.error('[Discord] Failed to register slash commands:', err.message);
    }
    roomManager.notifyVoiceStateChanged();
  });

  mainClient.on('interactionCreate', async (interaction) => {
    try {
      await handleInteraction(interaction);
    } catch (err) {
      console.error('[Discord] Interaction error:', err);
    }
  });

  mainClient.on('voiceStateUpdate', (oldState, newState) => {
    const guildId = newState.guild?.id || oldState.guild?.id;
    if (guildId) {
      roomManager.notifyVoiceStateChanged(guildId);
    }
  });

  mainClient.on('error', (err) => {
    console.error('[Discord] Main client error:', err.message);
  });

  await mainClient.login(DISCORD_TOKEN);

  // Optional Worker Bots for simultaneous multi-room playback in the same server
  const workerTokens = (process.env.WORKER_TOKENS || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  for (let i = 0; i < workerTokens.length; i++) {
    const worker = createBotClient();
    roomManager.registerClient(worker);
    worker.once('ready', () => {
      console.log(`[Discord] Worker #${i + 1} logged in as ${worker.user.tag}`);
    });
    worker.on('error', (err) => {
      console.error(`[Discord] Worker #${i + 1} error:`, err.message);
    });
    await worker.login(workerTokens[i]);
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
