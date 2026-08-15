import 'dotenv/config';

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { WebSocket, WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 10009);
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
const MAX_MESSAGES = 100;

if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
  console.error('缺少 GMAIL_USER 或 GMAIL_APP_PASSWORD，请检查 .env 文件。');
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const messages = [];
const knownUids = new Set();

let activeImapClient = null;
let stopping = false;
let connectionStatus = {
  state: 'connecting',
  message: '正在连接 Gmail…',
  updatedAt: new Date().toISOString()
};

app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/messages', (_request, response) => {
  response.json({ messages, status: connectionStatus });
});

app.get('/api/health', (_request, response) => {
  response.status(connectionStatus.state === 'connected' ? 200 : 503).json(connectionStatus);
});

wss.on('connection', (socket) => {
  send(socket, { type: 'snapshot', messages, status: connectionStatus });
});

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function broadcast(payload) {
  for (const socket of wss.clients) send(socket, payload);
}

function setStatus(state, message) {
  connectionStatus = { state, message, updatedAt: new Date().toISOString() };
  broadcast({ type: 'status', status: connectionStatus });
}

function normalizeAddresses(addressObject) {
  return (addressObject?.value || []).map(({ name, address }) => ({
    name: name || '',
    address: address || ''
  }));
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parseMessage(message) {
  const parsed = await simpleParser(message.source, {
    skipHtmlToText: false,
    skipTextToHtml: true
  });

  return {
    id: String(message.uid),
    messageId: parsed.messageId || '',
    subject: parsed.subject || '（无主题）',
    from: normalizeAddresses(parsed.from),
    to: normalizeAddresses(parsed.to),
    cc: normalizeAddresses(parsed.cc),
    date: (parsed.date || message.internalDate || new Date()).toISOString(),
    text: (parsed.text || htmlToText(parsed.html) || '（此邮件没有可显示的文本内容）').trim(),
    attachments: (parsed.attachments || []).map((attachment) => ({
      filename: attachment.filename || '未命名附件',
      contentType: attachment.contentType,
      size: attachment.size
    }))
  };
}

function addMessage(message, shouldBroadcast = true) {
  if (knownUids.has(message.id)) return;

  knownUids.add(message.id);
  messages.unshift(message);
  if (messages.length > MAX_MESSAGES) {
    for (const removed of messages.splice(MAX_MESSAGES)) knownUids.delete(removed.id);
  }
  if (shouldBroadcast) broadcast({ type: 'message', message });
}

async function loadRange(client, range, shouldBroadcast) {
  const fetched = [];
  for await (const item of client.fetch(range, {
    uid: true,
    source: true,
    internalDate: true
  })) {
    if (knownUids.has(String(item.uid))) continue;
    try {
      fetched.push(await parseMessage(item));
    } catch (error) {
      console.error(`解析邮件 UID ${item.uid} 失败：${error.message}`);
    }
  }

  fetched
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .forEach((message) => addMessage(message, shouldBroadcast));
}

async function runImapConnection() {
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    logger: false,
    socketTimeout: 5 * 60 * 1000
  });
  activeImapClient = client;

  let fetchQueue = Promise.resolve();
  let finishConnection;
  let failConnection;
  const ended = new Promise((resolve, reject) => {
    finishConnection = resolve;
    failConnection = reject;
  });

  client.once('close', finishConnection);
  client.once('error', failConnection);

  try {
    await client.connect();
    const mailbox = await client.mailboxOpen('INBOX');

    if (mailbox.exists > 0) {
      const first = Math.max(1, mailbox.exists - 19);
      await loadRange(client, `${first}:*`, false);
    }

    setStatus('connected', '已连接，正在实时接收邮件');

    client.on('exists', (event) => {
      if (event.count <= event.prevCount) return;
      const firstNewMessage = event.prevCount + 1;
      fetchQueue = fetchQueue
        .then(() => loadRange(client, `${firstNewMessage}:*`, true))
        .catch((error) => console.error(`读取新邮件失败：${error.message}`));
    });

    await ended;
  } finally {
    if (activeImapClient === client) activeImapClient = null;
    if (client.usable) await client.logout().catch(() => {});
  }
}

function isAuthenticationError(error) {
  return Boolean(error.authenticationFailed)
    || error.serverResponseCode === 'AUTHENTICATIONFAILED'
    || /auth|credentials|password|login/i.test(error.message);
}

async function keepImapConnected() {
  let retryDelay = 2_000;

  while (!stopping) {
    try {
      setStatus('connecting', '正在连接 Gmail…');
      await runImapConnection();
      retryDelay = 2_000;
    } catch (error) {
      if (stopping) break;
      const detail = isAuthenticationError(error)
        ? 'Gmail 登录失败，请检查应用专用密码'
        : `连接中断：${error.message}`;
      console.error(detail);
      setStatus('error', `${detail}，稍后自动重试`);
    }

    if (!stopping) {
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 60_000);
    }
  }
}

server.listen(PORT, HOST, () => {
  console.log(`Gmail 实时收件箱已启动：http://${HOST}:${PORT}`);
  keepImapConnected().catch((error) => {
    console.error(`邮件服务异常退出：${error.message}`);
    setStatus('error', '邮件服务异常退出');
  });
});

async function shutdown() {
  if (stopping) return;
  stopping = true;
  setStatus('offline', '服务已停止');
  if (activeImapClient?.usable) await activeImapClient.logout().catch(() => {});
  for (const socket of wss.clients) socket.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
