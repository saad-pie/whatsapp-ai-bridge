'use strict';

const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require('@whiskeysockets/baileys');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3080);
const QR_TOKEN = process.env.QR_TOKEN || 'changeme123';
const ALLOWED_NUMBER = (process.env.ALLOWED_NUMBER || '').replace(/\D/g, '');
const AUTH_DIR = process.env.AUTH_DIR || '/data/whatsapp-auth';
const KILO_URL = 'https://ai-gateway.kilo.ai/api/v1/chat/completions';
const KILO_MODEL = 'kilo-auto/free';
const MAX_HISTORY_MESSAGES = 6;
const MAX_CHATS = 100;
const REQUEST_TIMEOUT_MS = 25_000;

const app = express();
app.disable('x-powered-by');

let latestQr = null;
let connected = false;
let socket = null;
let stopping = false;

const histories = new Map();
const inFlight = new Set();

app.get('/', (_req, res) => res.status(200).type('text/plain').send('OK'));

function authorized(req, res, next) {
  const supplied = String(req.query.token || '');
  if (supplied !== QR_TOKEN) {
    return res.status(401).type('text/plain').send('Unauthorized');
  }
  next();
}

// The page itself is protected, and the QR image endpoint uses the same token.
app.get('/qr', authorized, (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.type('html').send(\`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp pairing</title>
<style>
body{font:16px system-ui,sans-serif;background:#101714;color:#e9fff1;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:420px;text-align:center;padding:24px}
img{width:min(82vw,340px);height:auto;background:#fff;padding:10px;border-radius:12px}
p{color:#b7c9be}
</style>
</head>
<body><main>
<h2>WhatsApp pairing</h2>
<img id="qr" alt="WhatsApp pairing QR code" hidden>
<p id="status">Waiting for WhatsApp QR…</p>
<script>
const token = new URLSearchParams(location.search).get('token');
const img = document.getElementById('qr');
const status = document.getElementById('status');
async function refresh() {
  try {
    const response = await fetch('/qr/image?token=' + encodeURIComponent(token) + '&t=' + Date.now(), {cache:'no-store'});
    if (response.status === 204) {
      img.hidden = true;
      status.textContent = 'WhatsApp is connected, or a QR code is not available yet.';
      return;
    }
    if (!response.ok) throw new Error('Could not load QR image.');
    const blob = await response.blob();
    if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
    img.dataset.url = URL.createObjectURL(blob);
    img.src = img.dataset.url;
    img.hidden = false;
    status.textContent = 'Scan in WhatsApp → Linked devices.';
  } catch (error) {
    status.textContent = error.message;
  }
}
refresh();
setInterval(refresh, 2500);
</script>
</main></body></html>\`);
});

app.get('/qr/image', authorized, async (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  if (!latestQr || connected) return res.status(204).end();
  try {
    const png = await QRCode.toBuffer(latestQr, { type: 'png', width: 360, margin: 1 });
    res.type('png').send(png);
  } catch (error) {
    console.error('QR rendering failed:', error.message);
    res.status(500).type('text/plain').send('QR rendering failed');
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('HTTP server listening on port ' + PORT);
});

function getText(message) {
  const content = message.message || {};
  return content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    '';
}

function numberFromJid(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function isAllowedNumber(message, remoteJid) {
  if (!ALLOWED_NUMBER) return false;
  const sender = message.key.participant || remoteJid;
  return numberFromJid(sender) === ALLOWED_NUMBER;
}

function addToHistory(chatId, role, content) {
  let history = histories.get(chatId);
  if (!history) {
    history = [];
    histories.set(chatId, history);
  }
  history.push({ role, content });
  if (history.length > MAX_HISTORY_MESSAGES) {
    history.splice(0, history.length - MAX_HISTORY_MESSAGES);
  }
  // Bound the number of retained chats as well as messages per chat.
  if (histories.size > MAX_CHATS) {
    histories.delete(histories.keys().next().value);
  }
}

async function askKilo(chatId, prompt) {
  const messages = [
    { role: 'system', content: 'You are a helpful assistant replying in WhatsApp. Keep answers clear and concise.' },
    ...(histories.get(chatId) || []),
    { role: 'user', content: prompt }
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(KILO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: KILO_MODEL,
        messages,
        stream: false,
        max_tokens: 600
      }),
      signal: controller.signal
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reason = result.error?.message || result.message || ('HTTP ' + response.status);
      throw new Error('Kilo gateway: ' + reason);
    }

    const answer = result.choices?.[0]?.message?.content;
    const text = Array.isArray(answer)
      ? answer.map(part => part.text || '').join('')
      : String(answer || '').trim();
    if (!text) throw new Error('Kilo returned an empty answer');
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

async function sendReply(sock, jid, text) {
  // WhatsApp text messages have a practical size limit; split long AI replies.
  const chunks = text.match(/[\s\S]{1,3500}/g) || [''];
  for (const chunk of chunks) {
    await sock.sendMessage(jid, { text: chunk });
  }
}

async function handleIncoming(sock, messages) {
  for (const message of messages) {
    // Ignore the bot's own messages and WhatsApp status broadcasts.
    if (!message.message || message.key.fromMe) continue;
    const jid = message.key.remoteJid;
    if (!jid || jid === 'status@broadcast') continue;

    const body = getText(message).trim();
    if (!body) continue;

    const prefixed = body.startsWith('!ai ');
    const allowedSender = isAllowedNumber(message, jid);
    if (!prefixed && !allowedSender) continue;

    const prompt = prefixed ? body.slice(4).trim() : body;
    if (!prompt) {
      await sock.sendMessage(jid, { text: 'Please add a prompt after !ai.' }).catch(() => {});
      continue;
    }

    const id = message.key.id;
    if (!id || inFlight.has(id)) continue;
    inFlight.add(id);

    try {
      addToHistory(jid, 'user', prompt);
      const answer = await askKilo(jid, prompt);
      addToHistory(jid, 'assistant', answer);
      await sendReply(sock, jid, answer);
    } catch (error) {
      console.error('AI message failed:', error.message);
      await sock.sendMessage(jid, {
        text: 'Sorry, the AI request failed or timed out. Please try again.'
      }).catch(() => {});
    } finally {
      inFlight.delete(id);
    }
  }
}

async function connectWhatsApp() {
  if (stopping) return;

  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const wa = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false
  });
  socket = wa;

  wa.ev.on('creds.update', saveCreds);
  wa.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (qr) {
      latestQr = qr;
      console.log('WhatsApp QR is ready at /qr?token=<QR_TOKEN>');
    }

    if (connection === 'open') {
      connected = true;
      latestQr = null;
      console.log('WhatsApp connected');
    }

    if (connection === 'close') {
      connected = false;
      latestQr = null;
      socket = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error('WhatsApp session logged out. Remove the persisted auth data and pair again.');
        return;
      }
      if (!stopping) {
        setTimeout(() => connectWhatsApp().catch(err => {
          console.error('WhatsApp reconnect failed:', err.message);
        }), 3000);
      }
    }
  });

  wa.ev.on('messages.upsert', ({ messages: incoming, type }) => {
    if (type === 'notify') {
      handleIncoming(wa, incoming).catch(err => console.error('Message handler error:', err.message));
    }
  });
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(signal + ' received; shutting down');
  try { socket?.end(undefined); } catch {}
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

connectWhatsApp().catch(error => {
  console.error('WhatsApp startup failed:', error);
  process.exitCode = 1;
});
