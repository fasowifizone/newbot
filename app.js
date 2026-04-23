const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const app = express();
const PORT = process.env.PORT || 10000;

// ==================== CORS COMPLET ====================
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.options('*', cors());
app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ extended: true }));

// ==================== VARIABLES ====================
let client = null;
let isConnected = false;
let phoneConnected = null;
let webhookUrl = null;
let pendingMessages = [];
let currentQR = null;
let qrCallback = null;

// Dossier pour la session (reste connecté après redémarrage)
const sessionDir = path.join(__dirname, 'session');
if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

// ==================== FONCTION WHATSAPP ====================
async function startWhatsApp() {
    // Utilise LocalAuth pour garder la session
    client = new Client({
        authStrategy: new LocalAuth({
            dataPath: sessionDir,
            clientId: 'whatsapp-bot'
        }),
        puppeteer: {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--disable-gpu',
                '--window-size=1920,1080'
            ]
        },
        webVersionCache: {
            type: 'remote',
            remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html',
        }
    });

    // Événement: QR Code
    client.on('qr', (qr) => {
        console.log('📱 QR Code reçu - Scannez-le avec WhatsApp');
        qrcode.generate(qr, { small: true });
        currentQR = qr;
        
        // Notifier le callback si présent
        if (qrCallback) {
            qrCallback(qr);
            qrCallback = null;
        }
    });

    // Événement: WhatsApp prêt
    client.on('ready', () => {
        console.log('✅ WhatsApp connecté !');
        isConnected = true;
        phoneConnected = client.info.wid.user;
        currentQR = null;
        console.log(`📱 Connecté avec: ${phoneConnected}`);
    });

    // Événement: authentification échouée
    client.on('auth_failure', (msg) => {
        console.error('❌ Échec authentification:', msg);
        isConnected = false;
        phoneConnected = null;
    });

    // Événement: déconnexion
    client.on('disconnected', (reason) => {
        console.log('❌ Déconnecté:', reason);
        isConnected = false;
        phoneConnected = null;
        currentQR = null;
        
        // Reconnexion automatique après 5 secondes
        setTimeout(() => {
            console.log('🔄 Tentative de reconnexion...');
            client.initialize();
        }, 5000);
    });

    // Événement: message reçu
    client.on('message', async (msg) => {
        // Ignorer nos propres messages
        if (msg.fromMe) return;
        
        const sender = msg.from;
        const messageContent = msg.body || '[Message sans texte]';
        
        console.log(`📩 Message de ${sender}: ${messageContent}`);
        
        // Auto-réponse ping/pong
        if (messageContent.toLowerCase().trim() === 'ping') {
            await msg.reply('🏓 pong');
            console.log(`🏓 Réponse pong envoyé à ${sender}`);
        }
        
        // Sauvegarder le message
        const messageData = {
            from: sender,
            content: messageContent,
            timestamp: Date.now(),
            timestampStr: new Date().toISOString(),
            isGroup: msg.from.includes('@g.us'),
            messageId: msg.id.id,
            hasMedia: msg.hasMedia,
            fromMe: false
        };
        
        pendingMessages.unshift(messageData);
        if (pendingMessages.length > 200) pendingMessages.pop();
        
        // Webhook
        if (webhookUrl) {
            try {
                const axios = require('axios');
                await axios.post(webhookUrl, messageData, {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 5000
                });
                console.log(`📤 Message forwardé au webhook`);
            } catch (error) {
                console.error('❌ Webhook error:', error.message);
            }
        }
    });

    // Démarrer le client
    await client.initialize();
    return client;
}

// ==================== ROUTES API ====================

// Route racine
app.get('/', (req, res) => {
    res.json({
        status: 'active',
        service: 'WhatsApp Web.js API',
        connected: isConnected,
        phoneNumber: phoneConnected,
        version: '1.0.0',
        endpoints: {
            qr: 'GET /api/qr',
            status: 'GET /api/status',
            send: 'POST /api/send',
            sendMedia: 'POST /api/send/media',
            webhook: 'POST /api/webhook',
            messages: 'GET /api/messages',
            reset: 'POST /api/reset',
            logout: 'POST /api/logout'
        }
    });
});

// ROUTE 1: Récupérer le QR code
app.get('/api/qr', (req, res) => {
    if (currentQR) {
        res.json({ qr: currentQR, available: true, connected: false });
    } else if (isConnected) {
        res.json({ qr: null, available: false, connected: true, phoneNumber: phoneConnected });
    } else {
        res.json({ qr: null, available: false, connected: false, message: 'En attente de génération...' });
    }
});

// ROUTE 2: Statut
app.get('/api/status', (req, res) => {
    res.json({
        success: true,
        connected: isConnected,
        phoneNumber: phoneConnected,
        webhookConfigured: webhookUrl !== null,
        webhookUrl: webhookUrl || null,
        messagesCount: pendingMessages.length,
        uptime: process.uptime(),
        waitingForQR: !isConnected && currentQR !== null
    });
});

// ROUTE 3: Envoyer un message texte
app.post('/api/send', async (req, res) => {
    try {
        const { to, message } = req.body;
        
        if (!isConnected) {
            return res.status(400).json({
                success: false,
                error: 'WhatsApp non connecté. Scannez le QR code d\'abord.'
            });
        }
        
        if (!to || !message) {
            return res.status(400).json({
                success: false,
                error: 'Les champs "to" et "message" sont requis'
            });
        }
        
        // Formater le numéro: ajouter @c.us si pas déjà présent
        let recipient = to;
        if (!recipient.includes('@') && !recipient.includes('g.us')) {
            recipient = `${recipient}@c.us`;
        }
        
        const result = await client.sendMessage(recipient, message);
        
        res.json({
            success: true,
            messageId: result.id.id,
            to: recipient,
            content: message,
            timestamp: Date.now()
        });
        
    } catch (error) {
        console.error('Erreur envoi:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 4: Envoyer un média (image, audio, document)
app.post('/api/send/media', async (req, res) => {
    try {
        const { to, type, url, caption, filePath } = req.body;
        
        if (!isConnected) {
            return res.status(400).json({
                success: false,
                error: 'WhatsApp non connecté'
            });
        }
        
        if (!to || !type) {
            return res.status(400).json({
                success: false,
                error: 'Les champs "to" et "type" (image/audio/video/document) sont requis'
            });
        }
        
        let recipient = to;
        if (!recipient.includes('@') && !recipient.includes('g.us')) {
            recipient = `${recipient}@c.us`;
        }
        
        let media;
        if (url) {
            media = await MessageMedia.fromUrl(url);
        } else if (filePath) {
            media = MessageMedia.fromFilePath(filePath);
        } else {
            return res.status(400).json({ error: 'URL ou filePath requis' });
        }
        
        const options = caption ? { caption } : {};
        const result = await client.sendMessage(recipient, media, options);
        
        res.json({
            success: true,
            messageId: result.id.id,
            to: recipient,
            type: type,
            timestamp: Date.now()
        });
        
    } catch (error) {
        console.error('Erreur envoi média:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 5: Configurer webhook
app.post('/api/webhook', (req, res) => {
    try {
        const { url } = req.body;
        
        if (!url) {
            return res.status(400).json({
                success: false,
                error: 'L\'URL du webhook est requise'
            });
        }
        
        webhookUrl = url;
        console.log(`🌐 Webhook configuré: ${webhookUrl}`);
        
        res.json({
            success: true,
            webhookUrl: webhookUrl,
            message: 'Webhook configuré'
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 6: Récupérer les messages
app.get('/api/messages', (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;
    
    res.json({
        success: true,
        total: pendingMessages.length,
        limit: limit,
        offset: offset,
        messages: pendingMessages.slice(offset, offset + limit)
    });
});

// ROUTE 7: Réinitialiser la session (supprimer les creds)
app.post('/api/reset', async (req, res) => {
    try {
        if (client) {
            await client.destroy();
            client = null;
        }
        
        isConnected = false;
        phoneConnected = null;
        currentQR = null;
        
        // Nettoyer le dossier session
        if (fs.existsSync(sessionDir)) {
            const files = fs.readdirSync(sessionDir);
            for (const file of files) {
                fs.rmSync(path.join(sessionDir, file), { recursive: true, force: true });
            }
        }
        
        console.log('🗑️ Session réinitialisée');
        
        // Redémarrer
        setTimeout(() => startWhatsApp(), 2000);
        
        res.json({
            success: true,
            message: 'Session réinitialisée. Redémarrage en cours...'
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 8: Déconnexion (sans supprimer la session)
app.post('/api/logout', async (req, res) => {
    try {
        if (client) {
            await client.logout();
        }
        isConnected = false;
        phoneConnected = null;
        
        res.json({
            success: true,
            message: 'Déconnecté. Redémarrez pour reconnecter.'
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 9: Tester le webhook
app.post('/api/webhook/test', async (req, res) => {
    if (!webhookUrl) {
        return res.status(400).json({
            success: false,
            error: 'Aucun webhook configuré'
        });
    }
    
    try {
        const testData = {
            test: true,
            message: 'Test webhook WhatsApp',
            timestamp: Date.now(),
            from: 'system'
        };
        
        const response = await axios.post(webhookUrl, testData, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 5000
        });
        
        res.json({
            success: true,
            message: 'Test envoyé',
            webhookResponse: response.data
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Route 404
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route non trouvée',
        availableEndpoints: [
            'GET  /',
            'GET  /api/qr',
            'GET  /api/status',
            'POST /api/send',
            'POST /api/send/media',
            'POST /api/webhook',
            'GET  /api/messages',
            'POST /api/reset',
            'POST /api/logout',
            'POST /api/webhook/test'
        ]
    });
});

// ==================== DÉMARRAGE ====================
startWhatsApp().catch(console.error);

app.listen(PORT, '0.0.0.0', () => {
    console.log(`
╔══════════════════════════════════════════════════════════════════╗
║     🚀 WhatsApp Web.js API - Démarrée ! 🚀                       ║
╠══════════════════════════════════════════════════════════════════╣
║  📍 API: http://localhost:${PORT}                                ║
║  🌐 CORS: ✅ TOUS DOMAINES AUTORISÉS                             ║
║  🏓 Auto-pong: ✅ Actif (ping → pong)                           ║
╠══════════════════════════════════════════════════════════════════╣
║  📡 Routes disponibles:                                          ║
║  GET    /api/qr          - Obtenir QR code                      ║
║  GET    /api/status      - Vérifier connexion                   ║
║  POST   /api/send        - Envoyer message texte                ║
║  POST   /api/send/media  - Envoyer image/document               ║
║  POST   /api/webhook     - Configurer webhook                   ║
║  GET    /api/messages    - Voir messages reçus                  ║
║  POST   /api/reset       - Réinitialiser session                ║
║  POST   /api/logout      - Déconnexion                          ║
╚══════════════════════════════════════════════════════════════════╝
    `);
});

// Gestion arrêt propre
process.on('SIGINT', async () => {
    console.log('\n🛑 Arrêt...');
    if (client) await client.destroy();
    process.exit(0);
});
