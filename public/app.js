const state = { messages: [], selectedId: null, socket: null, reconnectDelay: 1000 };
const $ = (selector) => document.querySelector(selector);
const elements = {
  connection: $('#connection'), connectionText: $('#connectionText'), messageCount: $('#messageCount'),
  mailList: $('#mailList'), emptyState: $('#emptyState'), reader: $('#reader'), readerContent: $('#readerContent'),
  readerDate: $('#readerDate'), readerSubject: $('#readerSubject'), readerSender: $('#readerSender'),
  readerAddress: $('#readerAddress'), readerBody: $('#readerBody'), senderAvatar: $('#senderAvatar'),
  attachments: $('#attachments'), refreshButton: $('#refreshButton'), toast: $('#toast')
};

function displaySender(addresses) {
  const first = addresses?.[0];
  return first?.name || first?.address || '未知发件人';
}

function formatTime(value) {
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat('zh-CN', sameDay
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'short', day: 'numeric' }).format(date);
}

function formatFullDate(value) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(value));
}

function formatBytes(size) {
  if (!Number.isFinite(size) || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function mailNode(message) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `mail-item${message.id === state.selectedId ? ' active' : ''}`;
  const meta = document.createElement('div');
  meta.className = 'mail-meta';
  const sender = document.createElement('span');
  sender.className = 'mail-sender';
  sender.textContent = displaySender(message.from);
  const time = document.createElement('time');
  time.className = 'mail-time';
  time.dateTime = message.date;
  time.textContent = formatTime(message.date);
  meta.append(sender, time);
  const subject = document.createElement('p');
  subject.className = 'mail-subject';
  subject.textContent = message.subject;
  const preview = document.createElement('p');
  preview.className = 'mail-preview';
  preview.textContent = message.text.replace(/\s+/g, ' ').slice(0, 100);
  button.append(meta, subject, preview);
  button.addEventListener('click', () => selectMessage(message.id));
  return button;
}

function renderList() {
  elements.mailList.replaceChildren(...state.messages.map(mailNode));
  elements.emptyState.hidden = state.messages.length > 0;
  elements.messageCount.textContent = String(state.messages.length);
}

function selectMessage(id) {
  const message = state.messages.find((item) => item.id === id);
  if (!message) return;
  state.selectedId = id;
  elements.reader.classList.remove('empty');
  elements.readerContent.hidden = false;
  elements.readerDate.textContent = formatFullDate(message.date);
  elements.readerSubject.textContent = message.subject;
  elements.readerSender.textContent = displaySender(message.from);
  elements.readerAddress.textContent = message.from?.[0]?.address || '';
  elements.senderAvatar.textContent = displaySender(message.from).slice(0, 1).toUpperCase();
  elements.readerBody.textContent = message.text;
  const attachmentNodes = (message.attachments || []).map((attachment) => {
    const item = document.createElement('span');
    item.className = 'attachment';
    item.textContent = `${attachment.filename} ${formatBytes(attachment.size)}`.trim();
    return item;
  });
  elements.attachments.replaceChildren();
  elements.attachments.hidden = attachmentNodes.length === 0;
  if (attachmentNodes.length) {
    const title = document.createElement('div');
    title.className = 'attachments-title';
    title.textContent = '附件';
    elements.attachments.append(title, ...attachmentNodes);
  }
  renderList();
  if (window.innerWidth <= 800) elements.reader.scrollIntoView({ behavior: 'smooth' });
}

function updateStatus(status) {
  elements.connection.className = `connection ${status.state}`;
  elements.connectionText.textContent = status.message;
  elements.connection.title = status.message;
}

function showToast(subject) {
  elements.toast.textContent = `新邮件：${subject}`;
  elements.toast.classList.add('show');
  window.setTimeout(() => elements.toast.classList.remove('show'), 3200);
}

function applySnapshot(payload) {
  state.messages = payload.messages || [];
  updateStatus(payload.status);
  renderList();
}

function connectWebSocket() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  state.socket = new WebSocket(`${protocol}//${location.host}/ws`);
  state.socket.addEventListener('open', () => { state.reconnectDelay = 1000; });
  state.socket.addEventListener('message', (event) => {
    const payload = JSON.parse(event.data);
    if (payload.type === 'snapshot') applySnapshot(payload);
    if (payload.type === 'status') updateStatus(payload.status);
    if (payload.type === 'message') {
      state.messages = [payload.message, ...state.messages.filter((item) => item.id !== payload.message.id)].slice(0, 100);
      renderList();
      showToast(payload.message.subject);
    }
  });
  state.socket.addEventListener('close', () => {
    updateStatus({ state: 'error', message: '页面连接已断开，正在重连…' });
    window.setTimeout(connectWebSocket, state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 15000);
  });
}

async function refresh() {
  elements.refreshButton.classList.add('loading');
  try {
    const response = await fetch('/api/messages');
    if (!response.ok) throw new Error('请求失败');
    applySnapshot(await response.json());
  } finally {
    window.setTimeout(() => elements.refreshButton.classList.remove('loading'), 350);
  }
}

elements.refreshButton.addEventListener('click', () => refresh().catch(() => updateStatus({ state: 'error', message: '无法连接服务器' })));
refresh().catch(() => updateStatus({ state: 'error', message: '无法连接服务器' }));
connectWebSocket();
