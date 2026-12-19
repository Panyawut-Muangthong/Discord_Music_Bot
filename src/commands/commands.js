const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const roomManager = require('../rooms/RoomManager');
const musicService = require('../music/MusicService');

const commandDefinitions = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('รับลิงก์หน้าเว็บควบคุมเพลงในห้องของคุณ และเชื่อมต่อ Spotify/YouTube/YT Music'),
  new SlashCommandBuilder()
    .setName('rooms')
    .setDescription('ดูรายชื่อห้องเสียงทั้งหมด คนในห้อง และเพลงที่กำลังเล่น'),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('เพิ่มเพลงเข้าห้องเสียงที่คุณอยู่ตอนนี้')
    .addStringOption((opt) =>
      opt.setName('query').setDescription('ชื่อเพลง, ลิงก์ YouTube, YT Music หรือ Spotify').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('ดูคิวเพลงของห้องเสียงที่คุณอยู่ตอนนี้'),
  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('ข้ามเพลงที่กำลังเล่นในห้องของคุณ'),
  new SlashCommandBuilder()
    .setName('pause')
    .setDescription('พักหรือเล่นเพลงต่อในห้องของคุณ'),
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('หยุดเล่นเพลงและล้างคิวของห้องของคุณ'),
];

function getDashboardUrl(guildId, channelId, user) {
  const rawBase =
    process.env.DASHBOARD_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '') ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://localhost:${process.env.PORT || 3000}`;
  const base = rawBase.replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (guildId) params.set('guild', guildId);
  if (channelId) params.set('room', channelId);
  if (user) {
    params.set('userId', user.id);
    params.set('userName', user.displayName || user.username);
  }
  return `${base}/?${params.toString()}`;
}

async function handleInteraction(interaction) {
  if (interaction.isButton()) {
    return handleButton(interaction);
  }
  if (!interaction.isChatInputCommand()) return;

  const { commandName, guildId, member, user } = interaction;
  const userRoom = roomManager.findUserRoom(guildId, user.id);

  if (commandName === 'panel') {
    const url = getDashboardUrl(guildId, userRoom?.channelId, member || user);
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('🎵 แดชบอร์ดจัดการเพลงประจำห้อง')
      .setDescription(
        userRoom
          ? `ตอนนี้คุณอยู่ในห้อง **${userRoom.channelName}**\nกดปุ่มด้านล่างเพื่อเปิดหน้าเว็บ เพิ่มเพลงได้ทันที จัดเรียงหรือลบเพลงในคิว และเลือกเชื่อมต่อ **Spotify**, **YouTube** หรือ **YouTube Music** (หรือใช้งานแบบไม่ต้องล็อกอินได้เลย)`
          : `กรุณาเข้าห้องเสียงก่อน (เช่น Room 1, Room 2) หรือเปิดหน้าเว็บเพื่อเลือกห้องและจัดการคิวเพลงได้เลย!`
      );

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('เปิดหน้าควบคุมเพลง').setStyle(ButtonStyle.Link).setURL(url)
    );

    return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
  }

  if (commandName === 'rooms') {
    const rooms = roomManager.getRoomsSnapshot(guildId);
    if (rooms.length === 0) {
      return interaction.reply({ content: 'ไม่พบห้องเสียงในเซิร์ฟเวอร์นี้', ephemeral: true });
    }

    const lines = rooms.map((r) => {
      const people = r.members.length > 0 ? r.members.map((m) => m.displayName).join(', ') : 'ว่าง';
      const now = r.currentTrack ? `▶️ **${r.currentTrack.title}**` : '⏹️ ว่างอยู่';
      return `🔊 **${r.channelName}** (${r.members.length} คน: ${people})\n   ${now} • คิว: ${r.queue.length} เพลง`;
    });

    const url = getDashboardUrl(guildId, userRoom?.channelId, member || user);
    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle('🏠 ห้องเสียงทั้งหมดในเซิร์ฟเวอร์')
      .setDescription(lines.join('\n\n'));

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('จัดการห้องผ่านหน้าเว็บ').setStyle(ButtonStyle.Link).setURL(url)
    );

    return interaction.reply({ embeds: [embed], components: [row] });
  }

  if (!userRoom) {
    return interaction.reply({
      content: '🔊 กรุณาเข้าห้องเสียง (Voice Channel) ก่อนนะครับ บอทจะได้รู้ว่าต้องเปิดเพลงในห้องไหน!',
      ephemeral: true,
    });
  }

  if (commandName === 'play') {
    await interaction.deferReply();
    const query = interaction.options.getString('query', true);
    try {
      const results = await musicService.search(query, 1);
      if (!results.length) {
        return interaction.editReply(`❌ ไม่พบเพลงสำหรับคำค้น \`${query}\``);
      }
      const track = results[0];
      await roomManager.addTrack(guildId, userRoom.channelId, track, {
        id: user.id,
        name: member?.displayName || user.username,
      });
      const url = getDashboardUrl(guildId, userRoom.channelId, member || user);
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('เปิดคิวเพลงของห้อง').setStyle(ButtonStyle.Link).setURL(url)
      );
      return interaction.editReply({
        content: `🎶 เพิ่มเพลง **${track.title}** (${track.durationRaw}) เข้าห้อง **${userRoom.channelName}** แล้ว!`,
        components: [row],
      });
    } catch (err) {
      return interaction.editReply(`⚠️ ไม่สามารถเล่นเพลงได้: ${err.message}`);
    }
  }

  if (commandName === 'queue') {
    const rooms = roomManager.getRoomsSnapshot(guildId);
    const room = rooms.find((r) => r.channelId === userRoom.channelId);
    const now = room?.currentTrack
      ? `▶️ **กำลังเล่น:** ${room.currentTrack.title} (${room.currentTrack.durationRaw})`
      : '⏹️ ยังไม่มีเพลงที่กำลังเล่น';
    const qLines =
      room?.queue.length > 0
        ? room.queue
            .slice(0, 10)
            .map((t, i) => `**${i + 1}.** ${t.title} — *เพิ่มโดย ${t.addedBy?.name || 'ผู้เยี่ยมชม'}*`)
            .join('\n')
        : '_คิวเพลงว่างอยู่_';

    const url = getDashboardUrl(guildId, userRoom.channelId, member || user);
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`🎶 คิวเพลง — ${userRoom.channelName}`)
      .setDescription(`${now}\n\n**เพลงถัดไป:**\n${qLines}`);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`pause:${userRoom.channelId}`)
        .setLabel(room?.status === 'paused' ? 'เล่นต่อ' : 'พัก')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`skip:${userRoom.channelId}`)
        .setLabel('ข้าม')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`stop:${userRoom.channelId}`)
        .setLabel('หยุด')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setLabel('จัดเรียง / ลบคิวบนเว็บ').setStyle(ButtonStyle.Link).setURL(url)
    );

    return interaction.reply({ embeds: [embed], components: [row] });
  }

  if (commandName === 'skip') {
    const ok = await roomManager.skip(guildId, userRoom.channelId);
    return interaction.reply(ok ? `⏭️ ข้ามเพลงในห้อง **${userRoom.channelName}** แล้ว` : 'ไม่มีเพลงที่กำลังเล่นอยู่');
  }

  if (commandName === 'pause') {
    const status = roomManager.togglePause(guildId, userRoom.channelId);
    if (!status) return interaction.reply('ไม่มีเพลงที่กำลังเล่นอยู่');
    return interaction.reply(
      status === 'paused'
        ? `⏸️ พักเพลงในห้อง **${userRoom.channelName}** แล้ว`
        : `▶️ เล่นเพลงต่อในห้อง **${userRoom.channelName}** แล้ว`
    );
  }

  if (commandName === 'stop') {
    roomManager.stop(guildId, userRoom.channelId);
    return interaction.reply(`⏹️ หยุดเล่นเพลงและล้างคิวของห้อง **${userRoom.channelName}** แล้ว`);
  }
}

async function handleButton(interaction) {
  const [action, channelId] = interaction.customId.split(':');
  const { guildId, user } = interaction;
  if (!channelId) return;

  if (!roomManager.isUserInRoom(guildId, channelId, user.id)) {
    return interaction.reply({
      content: '🔊 คุณต้องอยู่ในห้องเสียงนี้เท่านั้นจึงจะกดควบคุมเพลงได้',
      ephemeral: true,
    });
  }

  if (action === 'skip') {
    await roomManager.skip(guildId, channelId);
    return interaction.reply({ content: '⏭️ ข้ามเพลงแล้ว', ephemeral: true });
  }
  if (action === 'pause') {
    const status = roomManager.togglePause(guildId, channelId);
    return interaction.reply({
      content: status === 'paused' ? '⏸️ พักเพลงแล้ว' : '▶️ เล่นเพลงต่อแล้ว',
      ephemeral: true,
    });
  }
  if (action === 'stop') {
    roomManager.stop(guildId, channelId);
    return interaction.reply({ content: '⏹️ หยุดเล่นเพลงและล้างคิวแล้ว', ephemeral: true });
  }
}

module.exports = {
  commandDefinitions,
  handleInteraction,
};
