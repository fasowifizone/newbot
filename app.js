const express = require('express');
const cors = require('cors');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors({ origin: '*' }));
app.use(express.json());

let client = null;
let isConnected = false;
let lastQR = null;
let phoneNumber = null;

// Démarrer WhatsApp
async function startClient() {
    client = new Client({
        authStrategy: new LocalAuth({ dataPath: './session' }),
        puppeteer: {
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        }
    });

    client.on('qr', (qr) => {
        console.log('QR RECU');
        lastQR = qr;
        qrcode.generate(qr, { small: true });
    });

    client.on('ready', () => {
        console.log('CONNECTE');
        isConnected = true;
        phoneNumber = client.info.wid.user;
        lastQR = null;
    });

    client.on('auth_failure', () => {
        console.log('AUTH FAIL');
        isConnected = false;
    });

    client.on('disconnected', () => {
        console.log('DECONNECTE');
        isConnected = false;
        setTimeout(startClient, 5000);
    });

    client.on('message', async (msg) => {
        if (!msg.fromMe && msg.body.toLowerCase() === 'ping') {
            await msg.reply('pong');
        }
    });

    await client.initialize();
}

// Routes
app.get('/', (req, res) => {
    res.json({ status: 'ok', connected: isConnected, phone: phoneNumber });
});

app.get('/api/qr', (req, res) => {
    if (lastQR) {
        res.json({ qr: lastQR });
    } else if (isConnected) {
        res.json({ connected: true, phone: phoneNumber });
    } else {
        res.json({ qr: null, waiting: true });
    }
});

app.post('/api/send', async (req, res) => {
    const { to, message } = req.body;
    if (!isConnected) return res.status(400).json({ error: 'Non connecté' });
    try {
        let recipient = to.includes('@') ? to : `${to}@c.us`;
        await client.sendMessage(recipient, message);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/reset', async (req, res) => {
    if (client) await client.destroy();
    isConnected = false;
    lastQR = null;
    setTimeout(startClient, 1000);
    res.json({ success: true });
});

startClient();
app.listen(PORT, () => console.log(`Serveur sur port ${PORT}`));
