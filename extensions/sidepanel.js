const SERVER = 'http://localhost:8080';
const WS_SERVER = 'ws://localhost:8080';

const userId = "user_" + Math.random().toString(36).substring(2, 9);

const AVATAR_COLORS = ['#7c6aff','#ff6a9c','#3ddc84','#ffaa3d','#4dc8ff','#ff7c4d'];
const members = new Map();

let ws = null;
let currentRoomId = null;

// ===== LOBBY =====

document.getElementById('create-btn').addEventListener('click', async () => {
    const btn = document.getElementById('create-btn');
    btn.disabled = true;
    btn.textContent = 'Создаём...';
    setLobbyError('');

    try {
        const res = await fetch(`${SERVER}/api/rooms`, { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        enterRoom(data.roomId);
    } catch (e) {
        setLobbyError('Не удалось подключиться к серверу');
        btn.disabled = false;
        btn.textContent = 'Создать комнату';
    }
});

document.getElementById('join-btn').addEventListener('click', () => {
    const input = document.getElementById('room-input');
    const roomId = input.value.trim();
    if (!roomId) {
        setLobbyError('Введите ID комнаты');
        return;
    }
    setLobbyError('');
    enterRoom(roomId);
});

document.getElementById('room-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('join-btn').click();
});

function setLobbyError(msg) {
    document.getElementById('lobby-error').textContent = msg;
}

// ===== ПЕРЕХОД В КОМНАТУ =====

function enterRoom(roomId) {
    currentRoomId = roomId;

    // Показываем чат, скрываем лобби
    document.getElementById('lobby').style.display = 'none';
    document.getElementById('chat-screen').classList.add('active');
    document.getElementById('room-id-display').textContent = roomId;

    connectWS(roomId);
}

function leaveRoom() {
    if (ws) {
        ws.close();
        ws = null;
    }
    currentRoomId = null;
    members.clear();
    renderMembers();

    document.getElementById('chat').innerHTML = '';
    document.getElementById('room-input').value = '';
    document.getElementById('chat-screen').classList.remove('active');
    document.getElementById('lobby').style.display = 'flex';

    const btn = document.getElementById('create-btn');
    btn.disabled = false;
    btn.textContent = 'Создать комнату';
}

document.getElementById('leave-btn').addEventListener('click', leaveRoom);

// Копирование ID по клику
document.getElementById('room-id-display').addEventListener('click', () => {
    if (!currentRoomId) return;
    navigator.clipboard.writeText(currentRoomId).then(() => {
        const el = document.getElementById('room-id-display');
        const original = el.textContent;
        el.textContent = 'скопировано!';
        el.style.color = 'var(--green)';
        setTimeout(() => {
            el.textContent = original;
            el.style.color = '';
        }, 1500);
    });
});

// ===== WEBSOCKET =====

function connectWS(roomId) {
    ws = new WebSocket(`${WS_SERVER}/ws/${roomId}?userId=${userId}`);

    ws.onopen = () => {
        setStatus(true);
        logSystem('Соединение установлено');
    };

    ws.onerror = () => {
        setStatus(false);
        logSystem('Ошибка подключения');
    };

    ws.onclose = () => {
        setStatus(false);
        logSystem('Соединение закрыто');
    };

    ws.onmessage = (event) => {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch (e) {
            console.error("Watch Together: не удалось распарсить сообщение", event.data);
            return;
        }

        if (data.userId && data.userId !== userId) {
            registerMember(data.userId);
        }

        if (data.action === 'chat') {
            if (data.userId !== userId) {
                addMessage(data.userId, data.text, 'other');
            }
            return;
        }

        if (['play', 'pause', 'seek'].includes(data.action)) {
            if (data.userId === userId) return;

            addEventPill(data.action, data.userId, data.time);

            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs[0]?.id) {
                    chrome.tabs.sendMessage(tabs[0].id, data, () => {
                        if (chrome.runtime.lastError) {
                            console.warn("Watch Together:", chrome.runtime.lastError.message);
                        }
                    });
                }
            });
        }
    };
}

// ===== СОБЫТИЯ ПЛЕЕРА =====

// Дедупликация исходящих событий
const lastSent = {};
const DEDUP_MS = 300;

chrome.runtime.onMessage.addListener((request) => {
    console.log("Sidepanel: получено сообщение", request);
    if (request.action !== 'video_event') return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const now = Date.now();
    const key = request.type + '_' + Math.round((request.time ?? 0));

    if (lastSent[key] && now - lastSent[key] < DEDUP_MS) {
        console.log("Sidepanel: дубль пропущен", key);
        return;
    }
    lastSent[key] = now;

    ws.send(JSON.stringify({
        action: request.type,
        time: request.time ?? 0,
        userId
    }));
});

// ===== ЧАТ =====

function sendMessage() {
    const input = document.getElementById('message-input');
    const text = input.value.trim();
    if (!text) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        logSystem('Нет соединения');
        return;
    }

    ws.send(JSON.stringify({ action: 'chat', text, userId }));
    addMessage('вы', text, 'you');
    input.value = '';
}

document.getElementById('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendMessage();
});

document.getElementById('send-btn').addEventListener('click', sendMessage);

// ===== UI HELPERS =====

function setStatus(connected) {
    document.getElementById('status-dot').classList.toggle('disconnected', !connected);
}

function getTime() {
    const d = new Date();
    return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}

function escapeHtml(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function registerMember(uid) {
    if (members.has(uid)) return;
    const colorIndex = members.size % AVATAR_COLORS.length;
    members.set(uid, {
        color: AVATAR_COLORS[colorIndex],
        initial: uid.slice(-1).toUpperCase()
    });
    renderMembers();
}

function renderMembers() {
    const container = document.getElementById('members-avatars');
    const countEl = document.getElementById('members-count');
    container.innerHTML = '';

    members.forEach(({ color, initial }) => {
        const el = document.createElement('div');
        el.className = 'member-avatar';
        el.style.background = color;
        el.textContent = initial;
        container.appendChild(el);
    });

    const n = members.size;
    countEl.textContent = n === 0
        ? '0 участников'
        : n === 1 ? '1 участник'
            : n < 5 ? `${n} участника`
                : `${n} участников`;
}

function addMessage(author, text, type) {
    const chat = document.getElementById('chat');
    const div = document.createElement('div');
    div.className = 'msg';
    const authorClass = type === 'you' ? 'author-you' : type === 'system' ? 'author-system' : 'author-other';
    div.innerHTML = `
        <div class="msg-header">
            <span class="msg-author ${authorClass}">${escapeHtml(author)}</span>
            <span class="msg-time">${getTime()}</span>
        </div>
        <div class="msg-text ${type === 'system' ? 'system-text' : ''}">${escapeHtml(text)}</div>
    `;
    chat.appendChild(div);
    chat.scrollTop = chat.scrollHeight;
}

function logSystem(text) {
    addMessage('система', text, 'system');
}

function addEventPill(action, fromUserId, time) {
    const chat = document.getElementById('chat');
    const pill = document.createElement('div');
    pill.className = 'event-pill';

    const icons = {
        play: `<div class="event-pill-icon pill-play"><svg width="8" height="8" viewBox="0 0 8 8" fill="#3ddc84"><polygon points="1,1 7,4 1,7"/></svg></div>`,
        pause: `<div class="event-pill-icon pill-pause"><svg width="8" height="8" viewBox="0 0 8 8" fill="#ff5f5f"><rect x="1" y="1" width="2" height="6" rx="0.5"/><rect x="5" y="1" width="2" height="6" rx="0.5"/></svg></div>`,
        seek: `<div class="event-pill-icon pill-seek"><svg width="8" height="8" viewBox="0 0 8 8" fill="#7c6aff"><rect x="1" y="1" width="2" height="6" rx="0.5"/><polygon points="4,1 7,4 4,7"/></svg></div>`
    };

    const labels = {
        play: `${fromUserId} → play`,
        pause: `${fromUserId} → pause`,
        seek: `${fromUserId} → ${formatTime(time)}`
    };

    pill.innerHTML = `${icons[action]}<span class="event-pill-text">${escapeHtml(labels[action])}</span>`;
    chat.appendChild(pill);
    chat.scrollTop = chat.scrollHeight;
}

function formatTime(seconds) {
    if (!seconds) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}