const params = new URLSearchParams(window.location.search);
let sessionId = params.get('session') || localStorage.getItem('rm_session');
if (!sessionId) {
  sessionId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
}
localStorage.setItem('rm_session', sessionId);

const urlUserId = params.get('userId');
const urlUserName = params.get('userName');
const urlGuildId = params.get('guild');
const urlRoomId = params.get('room');

if (urlUserId) localStorage.setItem('rm_user_id', urlUserId);
if (urlUserName) localStorage.setItem('rm_user_name', urlUserName);
if (urlGuildId) localStorage.setItem('rm_guild_id', urlGuildId);
if (urlRoomId) localStorage.setItem('rm_room_id', urlRoomId);

const currentUser = {
  id: urlUserId || localStorage.getItem('rm_user_id') || 'web-guest',
  name: urlUserName || localStorage.getItem('rm_user_name') || 'ผู้เยี่ยมชม',
};

let rooms = [];
let selectedGuildId = urlGuildId || localStorage.getItem('rm_guild_id') || null;
let selectedChannelId = urlRoomId || localStorage.getItem('rm_room_id') || null;

const socket = io({
  query: { guildId: selectedGuildId || '' },
});
let activeNav = 'home';
let dragFromIndex = null;
let lastTracks = [];
let lastQuery = '';
let suggestTimer = null;
let suggestAbortController = null;
let suggestVersion = 0;
let activeSuggestionIndex = -1;

// DOM Elements
const sidebarEl = document.getElementById('sidebar');
const sidebarBackdropEl = document.getElementById('sidebarBackdrop');
const btnMenuToggle = document.getElementById('btnMenuToggle');
const btnSidebarClose = document.getElementById('btnSidebarClose');

const roomsListEl = document.getElementById('roomsList');
const roomCountEl = document.getElementById('roomCount');
const roomLiveDotEl = document.getElementById('roomLiveDot');
const activeRoomNameEl = document.getElementById('activeRoomName');
const activeRoomMembersEl = document.getElementById('activeRoomMembers');
const userIdentityEl = document.getElementById('userIdentity');

const searchForm = document.getElementById('searchForm');
const searchInput = document.getElementById('searchInput');
const btnClearSearch = document.getElementById('btnClearSearch');
const searchModeEl = document.getElementById('searchMode');
const suggestionsBox = document.getElementById('suggestionsBox');
const modePillsEl = document.getElementById('modePills');

const homeSection = document.getElementById('homeSection');
const homeShelvesEl = document.getElementById('homeShelves');
const resultsSection = document.getElementById('resultsSection');
const resultsTitleEl = document.getElementById('resultsTitle');
const resultsSubtitleEl = document.getElementById('resultsSubtitle');
const resultsListEl = document.getElementById('resultsList');

const queuePageSection = document.getElementById('queuePageSection');
const queuePageListEl = document.getElementById('queuePageList');
const queuePageCountEl = document.getElementById('queuePageCount');

const queueDrawer = document.getElementById('queueDrawer');
const btnToggleQueue = document.getElementById('btnToggleQueue');
const btnCloseQueueDrawer = document.getElementById('btnCloseQueueDrawer');
const drawerNowPlayingEl = document.getElementById('drawerNowPlaying');
const queueListEl = document.getElementById('queueList');
const queueCountEl = document.getElementById('queueCount');
const playerQueueBadgeEl = document.getElementById('playerQueueBadge');
const navQueueBadgeEl = document.getElementById('navQueueBadge');

const nowPlayingContentEl = document.getElementById('nowPlayingContent');
const playerStatusEl = document.getElementById('playerStatus');
const playerTimeEl = document.getElementById('playerTime');
const seekSlider = document.getElementById('seekSlider');
const seekTooltip = document.getElementById('seekTooltip');
const splitCoverWrap = document.getElementById('splitCoverWrap');
const splitTrackInfo = document.getElementById('splitTrackInfo');
const btnPause = document.getElementById('btnPause');
const btnSkip = document.getElementById('btnSkip');
const btnStop = document.getElementById('btnStop');
const btnLowBandwidth = document.getElementById('btnLowBandwidth');
const volumeSlider = document.getElementById('volumeSlider');
const volumeValueEl = document.getElementById('volumeValue');

let liveElapsedSec = 0;
let liveDurationSec = 0;
let isSeekingDrag = false;
let seekTimer = null;

const btnSpotify = document.getElementById('btnSpotify');
const btnGoogle = document.getElementById('btnGoogle');
const navSpotify = document.getElementById('navSpotify');
const navYoutube = document.getElementById('navYoutube');
const toastEl = document.getElementById('toast');

userIdentityEl.textContent = `ใช้งานในชื่อ: ${currentUser.name}`;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSelectedRoom() {
  return rooms.find(
    (r) => r.guildId === selectedGuildId && r.channelId === selectedChannelId
  );
}

function canControlRoom(room) {
  if (!room || !currentUser.id || currentUser.id === 'web-guest') return false;
  return room.members.some((m) => m.id === currentUser.id);
}

function getAuthHeaders(extra = {}) {
  return {
    'x-user-id': currentUser.id,
    ...extra,
  };
}

// --- Mobile Sidebar ---
function openSidebar() {
  sidebarEl.classList.add('open');
  sidebarBackdropEl.classList.remove('hidden');
}

function closeSidebar() {
  sidebarEl.classList.remove('open');
  sidebarBackdropEl.classList.add('hidden');
}

btnMenuToggle.addEventListener('click', openSidebar);
btnSidebarClose.addEventListener('click', closeSidebar);
sidebarBackdropEl.addEventListener('click', closeSidebar);

// --- Navigation ---
function setActiveNav(nav) {
  activeNav = nav;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === nav);
  });

  homeSection.classList.toggle('hidden', nav !== 'home');
  resultsSection.classList.toggle('hidden', nav !== 'search');
  queuePageSection.classList.toggle('hidden', nav !== 'queue');

  closeSidebar();
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const nav = btn.dataset.nav;
    setActiveNav(nav);

    if (nav === 'search') {
      searchInput.focus();
      if (!lastTracks.length && !searchInput.value.trim()) {
        resultsTitleEl.textContent = 'ค้นหาเพลง';
        resultsSubtitleEl.textContent = 'พิมพ์ชื่อเพลง ศิลปิน หรือวางลิงก์ที่ช่องค้นหาด้านบน';
      }
    } else if (nav === 'spotify') {
      resultsTitleEl.textContent = 'เพลง Spotify ของฉัน';
      resultsSubtitleEl.textContent = 'รายการเพลงจากบัญชี Spotify ที่เชื่อมต่อ';
      resultsListEl.innerHTML = `<div class="empty-state-sm">กำลังโหลดเพลง Spotify ของคุณ...</div>`;
      try {
        const res = await fetch(`/api/library/spotify?session=${encodeURIComponent(sessionId)}`);
        const data = await res.json();
        renderTrackResults(data.tracks || []);
      } catch {
        resultsListEl.innerHTML = `<div class="empty-state-sm">ไม่สามารถโหลดเพลง Spotify ได้</div>`;
      }
    } else if (nav === 'youtube') {
      resultsTitleEl.textContent = 'เพลง YouTube / YT Music ของฉัน';
      resultsSubtitleEl.textContent = 'รายการเพลงที่ถูกใจจาก YouTube / YT Music';
      resultsListEl.innerHTML = `<div class="empty-state-sm">กำลังโหลดเพลง YT Music ของคุณ...</div>`;
      try {
        const res = await fetch(`/api/library/youtube?session=${encodeURIComponent(sessionId)}`);
        const data = await res.json();
        renderTrackResults(data.tracks || []);
      } catch {
        resultsListEl.innerHTML = `<div class="empty-state-sm">ไม่สามารถโหลดเพลง YouTube ได้</div>`;
      }
    }
  });
});

// --- Socket.IO Live Updates ---
socket.on('rooms:update', (updatedRooms) => {
  rooms = updatedRooms || [];
  const stillExists = rooms.some(
    (r) => r.guildId === selectedGuildId && r.channelId === selectedChannelId
  );
  if ((!selectedChannelId || !stillExists) && rooms.length > 0) {
    const myRoom = rooms.find((r) => r.members.some((m) => m.id === currentUser.id));
    const fallback = myRoom || rooms.find((r) => r.members.length > 0) || rooms[0];
    if (fallback) {
      selectedGuildId = fallback.guildId;
      selectedChannelId = fallback.channelId;
    }
  }
  renderRooms();
  renderActiveRoom();
});

function renderRooms() {
  roomCountEl.textContent = rooms.length;
  if (rooms.length === 0) {
    roomsListEl.innerHTML = `<div class="empty-state-sm">ยังไม่พบห้องเสียงจาก Discord (ตรวจสอบว่าบอทออนไลน์แล้ว)</div>`;
    return;
  }

  roomsListEl.innerHTML = rooms
    .map((r) => {
      const isSelected = r.guildId === selectedGuildId && r.channelId === selectedChannelId;
      const memberNames =
        r.members.length > 0 ? r.members.map((m) => m.displayName).join(', ') : 'ห้องว่าง';
      const isPlaying = Boolean(r.currentTrack && r.status === 'playing');
      const nowText = r.currentTrack
        ? `${isPlaying ? '🎵 ' : '⏸️ '}${escapeHtml(r.currentTrack.title)}`
        : 'ว่างอยู่';
      return `
        <div class="room-item ${isSelected ? 'active' : ''}" data-guild="${escapeHtml(r.guildId)}" data-channel="${escapeHtml(r.channelId)}">
          <div class="room-title-row">
            <span class="room-name-text">🔊 ${escapeHtml(r.channelName)}</span>
            <span class="room-member-pill">${r.members.length}</span>
          </div>
          <div class="room-members">${escapeHtml(memberNames)}</div>
          <div class="room-now ${isPlaying ? 'is-playing' : ''}">${nowText}</div>
        </div>
      `;
    })
    .join('');

  roomsListEl.querySelectorAll('.room-item').forEach((el) => {
    el.addEventListener('click', () => {
      selectedGuildId = el.dataset.guild;
      selectedChannelId = el.dataset.channel;
      renderRooms();
      renderActiveRoom();
      closeSidebar();
    });
  });
}

function renderActiveRoom() {
  const room = getSelectedRoom();
  if (!room) {
    roomLiveDotEl.classList.remove('online');
    activeRoomNameEl.textContent = 'ยังไม่ได้เลือกห้องเสียง';
    activeRoomMembersEl.textContent = 'เลือกห้องเสียงจากแถบด้านซ้ายเพื่อเริ่มเปิดเพลง';
    playerStatusEl.textContent = 'ว่าง';
    playerStatusEl.classList.remove('playing');
    btnPause.disabled = true;
    btnSkip.disabled = true;
    btnStop.disabled = true;
    return;
  }

  const canEdit = canControlRoom(room);
  roomLiveDotEl.classList.add('online');
  activeRoomNameEl.textContent = `${room.channelName} • ${room.guildName}`;
  const memberStr =
    room.members.length > 0
      ? `สมาชิกในห้อง (${room.members.length}): ${room.members.map((m) => m.displayName).join(', ')}`
      : 'ยังไม่มีสมาชิกอยู่ในห้องเสียงนี้';
  activeRoomMembersEl.textContent = canEdit
    ? memberStr
    : `${memberStr} • 👀 ดูอย่างเดียว (คุณไม่ได้อยู่ในห้องนี้)`;

  const statusMap = { idle: 'ว่าง', playing: 'กำลังเล่น', paused: 'พักอยู่' };
  playerStatusEl.textContent = statusMap[room.status] || room.status;
  playerStatusEl.classList.toggle('playing', room.status === 'playing');

  const vol = room.volume ?? 80;
  volumeSlider.value = vol;
  volumeSlider.disabled = !canEdit;
  volumeValueEl.textContent = `${vol}%`;

  if (btnLowBandwidth) {
    const isLow = room.lowBandwidth !== false;
    btnLowBandwidth.classList.toggle('active', isLow);
    btnLowBandwidth.disabled = !canEdit;
    btnLowBandwidth.innerHTML = isLow ? '<span>📶 เน็ตช้า: เปิด</span>' : '<span>🎧 เสียง: HD</span>';
  }

  const hasTrack = Boolean(room.currentTrack);
  btnPause.disabled = !canEdit || !hasTrack;
  btnSkip.disabled = !canEdit || !hasTrack;
  btnStop.disabled = !canEdit || (!hasTrack && room.queue.length === 0);
  btnPause.textContent = room.status === 'paused' ? '▶️' : '⏸️';
  btnPause.title = room.status === 'paused' ? 'เล่นต่อ' : 'พักเพลง';

  if (room.currentTrack) {
    const t = room.currentTrack;
    const thumb = escapeHtml(t.thumbnail || '');
    const addedBy = escapeHtml(t.addedBy?.name || 'ผู้เยี่ยมชม');
    const dur = t.durationRaw ? ` • ${escapeHtml(t.durationRaw)}` : '';

    liveDurationSec = Number(t.durationSec) || 0;
    if (!isSeekingDrag) {
      liveElapsedSec = Math.min(liveDurationSec || 99999, Number(room.elapsedSec) || 0);
      syncSeekBarUI();
    }
    seekSlider.disabled = !canEdit || liveDurationSec <= 0;

    nowPlayingContentEl.innerHTML = `
      <div class="player-now">
        <img class="player-thumb" src="${thumb}" alt="" onerror="this.style.display='none'" />
        <div class="player-track-meta">
          <div class="player-track-title">${escapeHtml(t.title)}</div>
          <div class="player-track-sub">${escapeHtml(t.artist)}${dur} • เพิ่มโดย ${addedBy}</div>
        </div>
      </div>
    `;

    drawerNowPlayingEl.innerHTML = `
      <img src="${thumb}" alt="" onerror="this.style.display='none'" />
      <div class="track-meta">
        <div class="track-title">${escapeHtml(t.title)}</div>
        <div class="track-sub">${escapeHtml(t.artist)} • เพิ่มโดย ${addedBy}</div>
      </div>
    `;

    if (splitCoverWrap && splitTrackInfo) {
      splitCoverWrap.innerHTML = thumb
        ? `<img src="${thumb}" alt="" />`
        : `<div class="split-cover-placeholder">🎵</div>`;
      splitTrackInfo.innerHTML = `
        <h3>${escapeHtml(t.title)}</h3>
        <p class="section-sub">${escapeHtml(t.artist)} • เพิ่มโดย ${addedBy}</p>
      `;
    }
  } else {
    liveDurationSec = 0;
    liveElapsedSec = 0;
    seekSlider.disabled = true;
    syncSeekBarUI();

    nowPlayingContentEl.innerHTML = `
      <div class="player-idle">
        <div class="player-thumb-placeholder">🎵</div>
        <div class="player-track-meta">
          <div class="player-track-title">ยังไม่มีเพลงที่กำลังเล่น</div>
          <div class="player-track-sub">ห้อง ${escapeHtml(room.channelName)} • กด + เพิ่ม ที่เพลงเพื่อเริ่มเล่น</div>
        </div>
      </div>
    `;
    drawerNowPlayingEl.innerHTML = `<span class="empty-state-sm" style="padding:4px;">ยังไม่มีเพลงที่กำลังเล่น</span>`;
    if (splitCoverWrap && splitTrackInfo) {
      splitCoverWrap.innerHTML = `<div class="split-cover-placeholder">🎵</div>`;
      splitTrackInfo.innerHTML = `
        <h3>ยังไม่มีเพลงที่กำลังเล่น</h3>
        <p class="section-sub">เลือกเพลงแล้วกด + เพิ่ม เพื่อเริ่มเล่น</p>
      `;
    }
  }

  renderQueueLists(room);
}

function formatTimeSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function syncSeekBarUI() {
  const max = Math.max(1, liveDurationSec || 1);
  const val = Math.max(0, Math.min(max, liveElapsedSec));
  const pct = liveDurationSec > 0 ? (val / max) * 100 : 0;
  seekSlider.max = max;
  seekSlider.value = val;
  seekSlider.style.setProperty('--seek-pct', `${pct}%`);
  playerTimeEl.textContent = `${formatTimeSec(liveElapsedSec)} / ${formatTimeSec(liveDurationSec)}`;
}

// Live 1-second progress tick
setInterval(() => {
  const room = getSelectedRoom();
  if (!room || !room.currentTrack || room.status !== 'playing' || isSeekingDrag) return;
  if (liveDurationSec > 0 && liveElapsedSec < liveDurationSec) {
    liveElapsedSec += 1;
    syncSeekBarUI();
  }
}, 1000);

seekSlider.addEventListener('input', () => {
  isSeekingDrag = true;
  liveElapsedSec = Number(seekSlider.value) || 0;
  syncSeekBarUI();
  const max = Math.max(1, Number(seekSlider.max) || 1);
  const pct = (liveElapsedSec / max) * 100;
  seekTooltip.textContent = formatTimeSec(liveElapsedSec);
  seekTooltip.style.left = `${pct}%`;
  seekTooltip.classList.remove('hidden');
});

seekSlider.addEventListener('change', async () => {
  const targetSec = Number(seekSlider.value) || 0;
  isSeekingDrag = false;
  seekTooltip.classList.add('hidden');
  const room = getSelectedRoom();
  if (!room) return;
  try {
    const res = await fetch(`/api/rooms/${room.guildId}/${room.channelId}/seek`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ seconds: targetSec }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || 'ไม่สามารถกรอเพลงได้');
    }
  } catch {
    showToast('ไม่สามารถกรอเพลงได้');
  }
});

function buildQueueHtml(room) {
  if (room.queue.length === 0) {
    return `<div class="empty-state-sm">คิวเพลงว่างอยู่ กด <strong>+ เพิ่ม</strong> ที่เพลงเพื่อเพิ่มเข้าคิวได้เลย!</div>`;
  }
  const canEdit = canControlRoom(room);
  return room.queue
    .map(
      (t, idx) => `
      <div class="queue-row" draggable="${canEdit ? 'true' : 'false'}" data-index="${idx}" data-qid="${escapeHtml(t.queueId)}">
        <span class="queue-index">${idx + 1}</span>
        <img class="queue-thumb" src="${escapeHtml(t.thumbnail || '')}" alt="" onerror="this.style.display='none'" />
        <div class="track-meta">
          <div class="track-title">${escapeHtml(t.title)}</div>
          <div class="track-sub">${escapeHtml(t.artist)} • เพิ่มโดย ${escapeHtml(t.addedBy?.name || 'ผู้เยี่ยมชม')}</div>
        </div>
        <div class="queue-actions">
          <button class="q-btn btn-up" type="button" title="เลื่อนขึ้น" ${!canEdit || idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="q-btn btn-down" type="button" title="เลื่อนลง" ${!canEdit || idx === room.queue.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="q-btn q-btn-del btn-del" type="button" title="ลบออกจากคิว" ${!canEdit ? 'disabled' : ''}>🗑️</button>
        </div>
      </div>
    `
    )
    .join('');
}

function bindQueueEvents(container) {
  container.querySelectorAll('.queue-row').forEach((row) => {
    const idx = Number(row.dataset.index);
    const qid = row.dataset.qid;

    const btnUp = row.querySelector('.btn-up');
    const btnDown = row.querySelector('.btn-down');
    const btnDel = row.querySelector('.btn-del');

    if (btnUp) btnUp.addEventListener('click', (e) => { e.stopPropagation(); moveTrack(idx, idx - 1); });
    if (btnDown) btnDown.addEventListener('click', (e) => { e.stopPropagation(); moveTrack(idx, idx + 1); });
    if (btnDel) btnDel.addEventListener('click', (e) => { e.stopPropagation(); deleteTrack(qid); });

    row.addEventListener('dragstart', () => {
      dragFromIndex = idx;
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      dragFromIndex = null;
    });
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (dragFromIndex !== null && dragFromIndex !== idx) {
        moveTrack(dragFromIndex, idx);
      }
    });
  });
}

function renderQueueLists(room) {
  const count = room.queue.length;
  queueCountEl.textContent = count;
  playerQueueBadgeEl.textContent = count;
  navQueueBadgeEl.textContent = count;
  queuePageCountEl.textContent = `${count} เพลง`;

  const html = buildQueueHtml(room);
  queueListEl.innerHTML = html;
  queuePageListEl.innerHTML = html;

  bindQueueEvents(queueListEl);
  bindQueueEvents(queuePageListEl);
}

// --- Queue Drawer Toggle ---
btnToggleQueue.addEventListener('click', () => {
  const isHidden = queueDrawer.classList.toggle('hidden');
  btnToggleQueue.classList.toggle('active', !isHidden);
});

btnCloseQueueDrawer.addEventListener('click', () => {
  queueDrawer.classList.add('hidden');
  btnToggleQueue.classList.remove('active');
});

// --- API Actions ---
async function addTrackToRoom(track) {
  const room = getSelectedRoom();
  if (!room) {
    showToast('กรุณาเลือกห้องเสียงทางซ้ายก่อนครับ');
    return;
  }
  if (!canControlRoom(room)) {
    showToast(`คุณต้องอยู่ในห้อง "${room.channelName}" เท่านั้นจึงจะเพิ่มเพลงได้ (พิมพ์ /panel ใน Discord)`);
    return;
  }
  try {
    const res = await fetch(`/api/rooms/${room.guildId}/${room.channelId}/add`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ track, addedBy: currentUser }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'ไม่สามารถเพิ่มเพลงได้');
      return;
    }
    showToast(`เพิ่ม "${track.title}" เข้าห้อง ${room.channelName} แล้ว`);
  } catch {
    showToast('เกิดข้อผิดพลาดในการเพิ่มเพลง');
  }
}

async function moveTrack(fromIndex, toIndex) {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  try {
    await fetch(`/api/rooms/${room.guildId}/${room.channelId}/reorder`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fromIndex, toIndex }),
    });
  } catch {
    showToast('ไม่สามารถย้ายลำดับคิวได้');
  }
}

async function deleteTrack(queueId) {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  try {
    await fetch(`/api/rooms/${room.guildId}/${room.channelId}/queue/${encodeURIComponent(queueId)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
  } catch {
    showToast('ไม่สามารถลบเพลงออกจากคิวได้');
  }
}

btnPause.addEventListener('click', async () => {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  await fetch(`/api/rooms/${room.guildId}/${room.channelId}/pause`, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
});

btnSkip.addEventListener('click', async () => {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  await fetch(`/api/rooms/${room.guildId}/${room.channelId}/skip`, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
});

btnStop.addEventListener('click', async () => {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  await fetch(`/api/rooms/${room.guildId}/${room.channelId}/stop`, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
});

volumeSlider.addEventListener('input', () => {
  volumeValueEl.textContent = `${volumeSlider.value}%`;
});

volumeSlider.addEventListener('change', async () => {
  const room = getSelectedRoom();
  if (!room || !canControlRoom(room)) return;
  await fetch(`/api/rooms/${room.guildId}/${room.channelId}/volume`, {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ volume: volumeSlider.value }),
  });
});

if (btnLowBandwidth) {
  btnLowBandwidth.addEventListener('click', async () => {
    const room = getSelectedRoom();
    if (!room || !canControlRoom(room)) return;
    const nextVal = !(room.lowBandwidth !== false);
    await fetch(`/api/rooms/${room.guildId}/${room.channelId}/low-bandwidth`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ enabled: nextVal }),
    });
    showToast(
      nextVal
        ? 'เปิดโหมดเน็ตช้า (64kbps + บัฟเฟอร์ล่วงหน้า) แล้ว — ฟังลื่นไม่สะดุด!'
        : 'เปลี่ยนเป็นโหมดเสียงคุณภาพสูง (HD 96kbps) แล้ว'
    );
  });
}

// --- Search, Autocomplete Suggestions & Mode Filter ---
function hideSuggestions() {
  suggestVersion += 1;
  clearTimeout(suggestTimer);
  if (suggestAbortController) {
    suggestAbortController.abort();
    suggestAbortController = null;
  }
  activeSuggestionIndex = -1;
  suggestionsBox.classList.add('hidden');
  suggestionsBox.innerHTML = '';
}

function updateClearBtn() {
  btnClearSearch.classList.toggle('hidden', searchInput.value.trim().length === 0);
}

btnClearSearch.addEventListener('click', () => {
  searchInput.value = '';
  updateClearBtn();
  hideSuggestions();
  searchInput.focus();
});

searchInput.addEventListener('input', () => {
  updateClearBtn();
  clearTimeout(suggestTimer);
  if (suggestAbortController) {
    suggestAbortController.abort();
    suggestAbortController = null;
  }
  activeSuggestionIndex = -1;

  const q = searchInput.value.trim();
  if (q.length < 2 || q.startsWith('http')) {
    suggestionsBox.classList.add('hidden');
    suggestionsBox.innerHTML = '';
    return;
  }

  const reqVersion = ++suggestVersion;
  suggestTimer = setTimeout(async () => {
    try {
      suggestAbortController = new AbortController();
      const res = await fetch(`/api/suggestions?q=${encodeURIComponent(q)}`, {
        signal: suggestAbortController.signal,
      });
      const data = await res.json();
      if (reqVersion !== suggestVersion) return;

      const list = data.suggestions || [];
      if (!list.length) {
        suggestionsBox.classList.add('hidden');
        suggestionsBox.innerHTML = '';
        return;
      }

      suggestionsBox.innerHTML = list
        .map(
          (s, idx) =>
            `<div class="suggestion-item" role="option" data-idx="${idx}" data-val="${escapeHtml(s)}"><span class="suggestion-icon">🔍</span><span>${escapeHtml(s)}</span></div>`
        )
        .join('');
      suggestionsBox.classList.remove('hidden');

      suggestionsBox.querySelectorAll('.suggestion-item').forEach((item) => {
        item.addEventListener('mousedown', (e) => {
          e.preventDefault();
          searchInput.value = item.dataset.val;
          updateClearBtn();
          hideSuggestions();
          runSearch();
        });
      });
    } catch {
      // Ignore abort / network errors for suggestions
    }
  }, 180);
});

searchInput.addEventListener('keydown', (e) => {
  const items = suggestionsBox.querySelectorAll('.suggestion-item');
  if (e.key === 'Escape') {
    hideSuggestions();
    return;
  }
  if (!items.length || suggestionsBox.classList.contains('hidden')) {
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    activeSuggestionIndex = (activeSuggestionIndex + 1) % items.length;
    items.forEach((el, i) => el.classList.toggle('active', i === activeSuggestionIndex));
    searchInput.value = items[activeSuggestionIndex].dataset.val;
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    activeSuggestionIndex = (activeSuggestionIndex - 1 + items.length) % items.length;
    items.forEach((el, i) => el.classList.toggle('active', i === activeSuggestionIndex));
    searchInput.value = items[activeSuggestionIndex].dataset.val;
  }
});

document.addEventListener('click', (e) => {
  if (!searchForm.contains(e.target)) {
    hideSuggestions();
  }
});

function setSearchMode(mode) {
  if (searchModeEl) searchModeEl.value = mode;
  modePillsEl.querySelectorAll('.mode-pill').forEach((pill) => {
    pill.classList.toggle('active', pill.dataset.mode === mode);
  });
}

searchModeEl.addEventListener('change', () => {
  setSearchMode(searchModeEl.value);
  if (searchInput.value.trim()) runSearch();
});

modePillsEl.querySelectorAll('.mode-pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    setSearchMode(pill.dataset.mode);
    if (searchInput.value.trim()) runSearch();
  });
});

// Load Home Recommended Shelves (YouTube Music Style)
async function loadHomeFeed() {
  if (!homeShelvesEl) return;
  try {
    const res = await fetch('/api/home');
    const data = await res.json();
    const shelves = data.shelves || [];
    if (!shelves.length) {
      homeShelvesEl.innerHTML = `<div class="empty-state-sm">พิมพ์ชื่อเพลงด้านบนเพื่อค้นหาและเปิดเพลงได้เลย</div>`;
      return;
    }

    homeShelvesEl.innerHTML = shelves
      .map(
        (shelf, sIdx) => `
        <div class="shelf-block">
          <div class="shelf-header">
            <h2>${escapeHtml(shelf.title)}</h2>
          </div>
          <div class="cards-grid">
            ${shelf.tracks
              .map((t, tIdx) => {
                const isVideo = t.source === 'youtube';
                return `
                <div class="ytm-card" data-s="${sIdx}" data-t="${tIdx}">
                  <div class="ytm-card-cover ${isVideo ? 'is-video' : ''}">
                    <img src="${escapeHtml(t.thumbnail || '')}" alt="" loading="lazy" onerror="this.style.display='none'" />
                    <div class="ytm-card-play">
                      <button class="ytm-card-play-btn" type="button" title="เล่น / เพิ่มเข้าห้องเสียง">▶</button>
                    </div>
                  </div>
                  <div class="ytm-card-title">${escapeHtml(t.title)}</div>
                  <div class="ytm-card-sub">${escapeHtml(t.artist)}${t.durationRaw ? ' • ' + escapeHtml(t.durationRaw) : ''}</div>
                </div>
              `;
              })
              .join('')}
          </div>
        </div>
      `
      )
      .join('');

    const hoveredHome = new Set();
    homeShelvesEl.querySelectorAll('.ytm-card').forEach((card) => {
      const track = shelves[Number(card.dataset.s)]?.tracks[Number(card.dataset.t)];
      if (!track) return;
      card.addEventListener('click', () => addTrackToRoom(track));
      card.addEventListener('mouseenter', () => {
        if (hoveredHome.has(track.id)) return;
        hoveredHome.add(track.id);
        const room = getSelectedRoom();
        fetch('/api/prewarm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ track, lowBandwidth: room ? room.lowBandwidth !== false : true }),
        }).catch(() => {});
      });
    });
  } catch {
    homeShelvesEl.innerHTML = `<div class="empty-state-sm">โหลดเพลงแนะนำไม่สำเร็จ ลองค้นหาเพลงด้านบนได้เลย</div>`;
  }
}

loadHomeFeed();

async function runSearch() {
  const q = searchInput.value.trim();
  if (!q) return;
  hideSuggestions();
  lastQuery = q;
  setActiveNav('search');

  const mode = searchModeEl ? searchModeEl.value : 'all';
  resultsTitleEl.textContent = `ผลการค้นหา "${q}"`;
  resultsSubtitleEl.textContent = 'กำลังค้นหาจาก YouTube Music และ YouTube...';
  resultsListEl.innerHTML = `<div class="empty-state-sm">กำลังค้นหา...</div>`;

  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(mode)}`);
    const data = await res.json();
    const tracks = data.tracks || [];
    lastTracks = tracks;
    resultsSubtitleEl.textContent = `พบ ${tracks.length} รายการ`;
    renderTrackResults(tracks);
  } catch {
    resultsSubtitleEl.textContent = 'เกิดข้อผิดพลาดในการค้นหา';
    resultsListEl.innerHTML = `<div class="empty-state-sm">ค้นหาไม่สำเร็จ กรุณาลองใหม่อีกครั้ง</div>`;
  }
}

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  hideSuggestions();
  runSearch();
});

function renderTrackResults(tracks) {
  if (!tracks.length) {
    resultsListEl.innerHTML = `
      <div class="empty-hero">
        <div class="empty-hero-icon">🔍</div>
        <h3>ไม่พบเพลงที่ค้นหา</h3>
        <p>ลองเปลี่ยนคำค้นหา หรือสลับโหมดเป็น "ทั้งหมด"</p>
      </div>
    `;
    return;
  }

  const sourceLabel = { ytmusic: 'YT Music', youtube: 'YouTube', spotify: 'Spotify' };
  resultsListEl.innerHTML = tracks
    .map((t, idx) => {
      const src = t.source || 'youtube';
      const isVideo = src === 'youtube';
      return `
      <div class="track-row" data-idx="${idx}">
        <div class="track-thumb-wrap ${isVideo ? 'is-video' : ''}">
          <img class="track-thumb" src="${escapeHtml(t.thumbnail || '')}" alt="" loading="lazy" onerror="this.style.display='none'" />
          <button class="track-thumb-overlay btn-add-overlay" type="button" data-idx="${idx}" title="เพิ่มเข้าห้องเสียง">▶</button>
        </div>
        <div class="track-meta">
          <div class="track-title">${escapeHtml(t.title)}</div>
          <div class="track-sub">
            <span class="source-tag ${escapeHtml(src)}">${escapeHtml(sourceLabel[src] || 'Music')}</span>
            <span>${escapeHtml(t.artist)}</span>
          </div>
        </div>
        <span class="track-duration">${escapeHtml(t.durationRaw || '')}</span>
        <button class="btn-add-track" type="button" data-idx="${idx}">+ เพิ่ม</button>
      </div>
    `;
    })
    .join('');

  resultsListEl.querySelectorAll('.btn-add-track, .btn-add-overlay').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = tracks[Number(btn.dataset.idx)];
      if (track) addTrackToRoom(track);
    });
  });

  // Pre-warm on hover so clicking "+ เพิ่ม" on any song starts playing faster
  const hoveredIds = new Set();
  resultsListEl.querySelectorAll('.track-row').forEach((row) => {
    row.addEventListener('mouseenter', () => {
      const track = tracks[Number(row.dataset.idx)];
      if (!track || hoveredIds.has(track.id)) return;
      hoveredIds.add(track.id);
      const room = getSelectedRoom();
      fetch('/api/prewarm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track, lowBandwidth: room ? room.lowBandwidth !== false : true }),
      }).catch(() => {});
    });
  });
}

// --- Optional Account Connections (Spotify / YouTube / YT Music) ---
async function refreshConnections() {
  try {
    const res = await fetch(`/api/connections?session=${encodeURIComponent(sessionId)}`);
    const data = await res.json();

    if (data.connected.spotify) {
      btnSpotify.textContent = `Spotify: ${data.connected.spotify.name} (ยกเลิก)`;
      btnSpotify.classList.add('connected');
      navSpotify.style.display = 'flex';
    } else {
      btnSpotify.textContent = 'เชื่อมต่อ Spotify';
      btnSpotify.classList.remove('connected');
      navSpotify.style.display = 'none';
    }

    if (data.connected.google) {
      btnGoogle.textContent = `YT Music: ${data.connected.google.name} (ยกเลิก)`;
      btnGoogle.classList.add('connected');
      navYoutube.style.display = 'flex';
    } else {
      btnGoogle.textContent = 'เชื่อมต่อ YT Music';
      btnGoogle.classList.remove('connected');
      navYoutube.style.display = 'none';
    }

    btnSpotify.onclick = async () => {
      if (data.connected.spotify) {
        await fetch('/api/connections/disconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: sessionId, provider: 'spotify' }),
        });
        refreshConnections();
        return;
      }
      if (!data.oauthConfigured.spotify) {
        showToast('ยังไม่ได้ตั้งค่า Spotify OAuth ใน .env (สามารถค้นหาหรือวางลิงก์ Spotify ได้เลยโดยไม่ต้องเชื่อมต่อ)');
        return;
      }
      window.location.href = `/auth/spotify?session=${encodeURIComponent(sessionId)}`;
    };

    btnGoogle.onclick = async () => {
      if (data.connected.google) {
        await fetch('/api/connections/disconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: sessionId, provider: 'google' }),
        });
        refreshConnections();
        return;
      }
      if (!data.oauthConfigured.google) {
        showToast('ยังไม่ได้ตั้งค่า YouTube OAuth ใน .env (สามารถค้นหาเพลงบน YT Music / YouTube ได้เลย)');
        return;
      }
      window.location.href = `/auth/google?session=${encodeURIComponent(sessionId)}`;
    };
  } catch {
    // Ignore if server not ready yet
  }
}

refreshConnections();
