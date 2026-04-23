const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const { useMultiFileAuthState } = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors({ origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.options('*', cors());
app.use(bodyParser.json());

let sock = null;
let isConnected = false;
let phoneConnected = null;
let webhookUrl = null;
let pendingMessages = [];
let currentQR = null;

const authDir = path.join(__dirname, 'auth');
if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

async function startWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    
    sock = makeWASocket({
        auth: state,
        printQRInTerminal: true,
        browser: Browsers.ubuntu('WhatsAppBot'),
        markOnlineOnConnect: true,
        version: [2, 3000, 1015901307],
        keepAliveIntervalMs: 30000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        // QR code reçu
        if (qr) {
            currentQR = qr;
            console.log('📱 QR Code reçu - Scannez-le avec WhatsApp');
            qrcode.generate(qr, { small: true });
        }
        
        if (connection === 'open') {
            console.log('✅ WhatsApp connecté !');
            isConnected = true;
            phoneConnected = sock.user.id.split(':')[0];
            currentQR = null;
        }
        
        if (connection === 'close') {
            console.log('❌ Connexion fermée');
            isConnected = false;
            phoneConnected = null;
            currentQR = null;
            
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode !== DisconnectReason.loggedOut) {
                console.log('🔄 Reconnexion dans 8 secondes...');
                setTimeout(startWhatsApp, 8000);
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;
        
        const sender = msg.key.remoteJid;
        let messageContent = msg.message.conversation || msg.message.extendedTextMessage?.text || '[Non textuel]';
        
        console.log(`📩 Message de ${sender}: ${messageContent}`);
        
        if (messageContent.toLowerCase().trim() === 'ping') {
            await sock.sendMessage(sender, { text: '🏓 pong', quoted: msg });
        }
        
        const messageData = {
            from: sender,
            content: messageContent,
            timestamp: Date.now(),
            isGroup: sender.includes('@g.us')
        };
        pendingMessages.unshift(messageData);
        if (pendingMessages.length > 200) pendingMessages.pop();
        
        if (webhookUrl) {
            try {
                const axios = require('axios');
                await axios.post(webhookUrl, messageData, { timeout: 5000 });
            } catch (error) {
                console.error('Webhook error:', error.message);
            }
        }
    });
    
    return sock;
}

// Routes API
app.get('/', (req, res) => {
    res.json({
        status: 'active',
        connected: isConnected,
        phoneNumber: phoneConnected,
        qrAvailable: currentQR !== null,
        endpoints: {
            qr: 'GET /api/qr',
            status: 'GET /api/status',
            send: 'POST /api/send',
            webhook: 'POST /api/webhook',
            messages: 'GET /api/messages'
        }
    });
});

// Route pour récupérer le QR code (facilite le scan depuis le client)
app.get('/api/qr', (req, res) => {
    if (currentQR) {
        res.json({ qr: currentQR, available: true });
    } else if (isConnected) {
        res.json({ qr: null, available: false, connected: true });
    } else {
        res.json({ qr: null, available: false, connected: false, message: 'En attente de QR...' });
    }
});

app.get('/api/status', (req, res) => {
    res.json({
        connected: isConnected,
        phoneNumber: phoneConnected,
        webhookConfigured: !!webhookUrl,
        webhookUrl: webhookUrl,
        messagesCount: pendingMessages.length,
        waitingForQR: !isConnected && currentQR !== null
    });
});

app.post('/api/send', async (req, res) => {
    try {
        const { to, message } = req.body;
        if (!isConnected) return res.status(400).json({ error: 'WhatsApp non connecté' });
        if (!to || !message) return res.status(400).json({ error: 'Destinataire et message requis' });
        
        let recipient = to.includes('@') ? to : `${to}@s.whatsapp.net`;
        const result = await sock.sendMessage(recipient, { text: message });
        res.json({ success: true, messageId: result.key.id });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/webhook', (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'URL requise' });
    webhookUrl = url;
    res.json({ success: true, webhookUrl: url });
});

app.get('/api/messages', (req, res) => {
    res.json({ messages: pendingMessages.slice(0, 50) });
});

app.post('/api/reset', async (req, res) => {
    try {
        if (sock) sock.end(new Error('Reset'));
        sock = null;
        isConnected = false;
        phoneConnected = null;
        if (fs.existsSync(authDir)) {
            const files = fs.readdirSync(authDir);
            for (const file of files) fs.unlinkSync(path.join(authDir, file));
        }
        res.json({ success: true });
        setTimeout(startWhatsApp, 1000);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

startWhatsApp().catch(console.error);

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 API démarrée sur port ${PORT}`);
});
