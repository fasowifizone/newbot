const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const { useMultiFileAuthState } = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 10000;

// ==================== CORS COMPLET ====================
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true
}));
app.options('*', cors());

app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));

// ==================== VARIABLES ====================
let sock = null;
let isConnected = false;
let phoneConnected = null;
let webhookUrl = null;
let pendingMessages = [];

const authDir = path.join(__dirname, 'auth');
if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

// ==================== DÉMARRAGE WHATSAPP ====================
async function startWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    
    sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('WhatsAppBot'),
        markOnlineOnConnect: true,
        version: [2, 3000, 1015901307],
        keepAliveIntervalMs: 30000,
        patchMessageBeforeSending: (msg) => msg
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === 'open') {
            console.log('✅ WhatsApp connecté !');
            isConnected = true;
            phoneConnected = sock.user.id.split(':')[0];
            console.log(`📱 Connecté avec: ${phoneConnected}`);
        }
        
        if (connection === 'close') {
            console.log('❌ Connexion fermée');
            isConnected = false;
            phoneConnected = null;
            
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
        let messageContent = msg.message.conversation || 
                            msg.message.extendedTextMessage?.text || 
                            '[Type non supporté]';
        
        console.log(`📩 Message de ${sender}: ${messageContent}`);
        
        // Auto-réponse ping/pong
        if (messageContent.toLowerCase().trim() === 'ping') {
            await sock.sendMessage(sender, { text: '🏓 pong', quoted: msg });
            console.log(`🏓 Réponse pong envoyé à ${sender}`);
        }
        
        const messageData = {
            from: sender,
            content: messageContent,
            timestamp: Date.now(),
            timestampStr: new Date().toISOString(),
            isGroup: sender.includes('@g.us'),
            messageId: msg.key.id,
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
    
    return sock;
}

// ==================== ROUTES API ====================

// Racine - juste un statut simple (pas de HTML)
app.get('/', (req, res) => {
    res.json({
        status: 'active',
        service: 'WhatsApp Baileys API',
        connected: isConnected,
        phoneNumber: phoneConnected,
        version: '1.0.0',
        endpoints: {
            pair: 'POST /api/pair',
            status: 'GET /api/status',
            send: 'POST /api/send',
            webhook: 'POST /api/webhook',
            messages: 'GET /api/messages',
            reset: 'POST /api/reset',
            autoreply: 'POST /api/autoreply/ping',
            webhookTest: 'POST /api/webhook/test'
        }
    });
});

// ROUTE 1: Pairing code
app.post('/api/pair', async (req, res) => {
    try {
        const { phoneNumber } = req.body;
        
        if (!phoneNumber) {
            return res.status(400).json({ 
                success: false, 
                error: 'Le numéro de téléphone est requis' 
            });
        }
        
        const cleanNumber = phoneNumber.toString().replace(/\D/g, '');
        
        if (!sock) {
            await startWhatsApp();
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        
        const code = await sock.requestPairingCode(cleanNumber);
        console.log(`🔑 Pairing code généré pour ${cleanNumber}: ${code}`);
        
        res.json({
            success: true,
            pairingCode: code,
            phoneNumber: cleanNumber,
            expiresIn: '60 secondes'
        });
        
    } catch (error) {
        console.error('Erreur pairing:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 2: Statut
app.get('/api/status', (req, res) => {
    res.json({
        success: true,
        connected: isConnected,
        phoneNumber: phoneConnected,
        whatsappReady: sock !== null && isConnected,
        webhookConfigured: webhookUrl !== null,
        webhookUrl: webhookUrl,
        messagesCount: pendingMessages.length,
        uptime: process.uptime(),
        timestamp: Date.now()
    });
});

// ROUTE 3: Envoyer message
app.post('/api/send', async (req, res) => {
    try {
        const { to, message, quotedMessageId = null } = req.body;
        
        if (!isConnected) {
            return res.status(400).json({
                success: false,
                error: 'WhatsApp non connecté. Utilisez /api/pair d\'abord.'
            });
        }
        
        if (!to || !message) {
            return res.status(400).json({
                success: false,
                error: 'Les champs "to" et "message" sont requis'
            });
        }
        
        let recipient = to;
        if (!recipient.includes('@') && !recipient.includes('g.us')) {
            recipient = `${recipient}@s.whatsapp.net`;
        }
        
        const result = await sock.sendMessage(recipient, { text: message });
        
        res.json({
            success: true,
            messageId: result.key.id,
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

// ROUTE 4: Configurer webhook
app.post('/api/webhook', (req, res) => {
    try {
        let { url } = req.body;
        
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

// ROUTE 5: Récupérer messages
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

// ROUTE 6: Reset session
app.post('/api/reset', async (req, res) => {
    try {
        if (sock) {
            sock.end(new Error('Reset requested'));
            sock = null;
        }
        
        isConnected = false;
        phoneConnected = null;
        
        if (fs.existsSync(authDir)) {
            const files = fs.readdirSync(authDir);
            for (const file of files) {
                fs.unlinkSync(path.join(authDir, file));
            }
            console.log('🗑️ Auth dossier nettoyé');
        }
        
        res.json({
            success: true,
            message: 'Session réinitialisée. Redémarrage nécessaire.'
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 7: Activer/désactiver auto-reply ping
app.post('/api/autoreply/ping', (req, res) => {
    // L'auto-reply est toujours actif dans cette version
    // On garde la route pour compatibilité
    res.json({
        success: true,
        autoReplyPing: true,
        message: 'Auto-réponse ping/pong toujours active'
    });
});

// ROUTE 8: Tester webhook
app.post('/api/webhook/test', async (req, res) => {
    if (!webhookUrl) {
        return res.status(400).json({
            success: false,
            error: 'Aucun webhook configuré'
        });
    }
    
    try {
        const axios = require('axios');
        const testData = {
            test: true,
            message: 'Test webhook',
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

// Route 404 - API seulement
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route non trouvée',
        availableEndpoints: [
            'GET  /',
            'POST /api/pair',
            'GET  /api/status',
            'POST /api/send',
            'POST /api/webhook',
            'GET  /api/messages',
            'POST /api/reset',
            'POST /api/autoreply/ping',
            'POST /api/webhook/test'
        ]
    });
});

// ==================== DÉMARRAGE ====================
startWhatsApp().catch(console.error);

app.listen(PORT, '0.0.0.0', () => {
    console.log(`
╔══════════════════════════════════════════════════════════╗
║     🚀 WhatsApp Baileys API - Démarrée ! 🚀             ║
╠══════════════════════════════════════════════════════════╣
║  📍 API: http://localhost:${PORT}                        ║
║  🌐 CORS: ✅ TOUS DOMAINES AUTORISÉS                     ║
║  🏓 Auto-pong: ✅ Actif (ping → pong)                   ║
╠══════════════════════════════════════════════════════════╣
║  POST   /api/pair      - Obtenir pairing code           ║
║  GET    /api/status    - Vérifier connexion             ║
║  POST   /api/send      - Envoyer message                ║
║  POST   /api/webhook   - Configurer webhook             ║
║  GET    /api/messages  - Voir messages reçus            ║
║  POST   /api/reset     - Réinitialiser                  ║
╚══════════════════════════════════════════════════════════╝
    `);
});

// Gestion arrêt propre
process.on('SIGINT', async () => {
    console.log('\n🛑 Arrêt...');
    if (sock) sock.end(new Error('Server shutdown'));
    process.exit(0);
});
