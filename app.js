const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const { useMultiFileAuthState } = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;

// ==================== CONFIGURATION CORS COMPLÈTE ====================
// Autoriser tous les domaines (option '*' pour développement)
app.use(cors({
    origin: '*',  // Autorise tous les domaines
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true
}));

// Pour les requêtes pré-flight OPTIONS
app.options('*', cors());

// Middleware classiques
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static('public'));

// ==================== VARIABLES GLOBALES ====================
let sock = null;
let isConnected = false;
let phoneConnected = null;
let webhookUrl = null;
let pendingMessages = [];
let autoReplyPing = true;  // Activer/désactiver la réponse automatique à "ping"

// Dossiers
const authDir = path.join(__dirname, 'auth');
const sessionsDir = path.join(__dirname, 'sessions');

if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });
if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });

// ==================== FONCTIONS ====================

// Sauvegarder la session
function saveSession(data) {
    const sessionFile = path.join(sessionsDir, 'session.json');
    fs.writeFileSync(sessionFile, JSON.stringify(data, null, 2));
}

// Charger la session
function loadSession() {
    const sessionFile = path.join(sessionsDir, 'session.json');
    if (fs.existsSync(sessionFile)) {
        return JSON.parse(fs.readFileSync(sessionFile));
    }
    return null;
}

// Démarrer le socket WhatsApp
async function startSocket() {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    
    sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('WhatsAppBot'),
        syncFullHistory: false,
        markOnlineOnConnect: true,
        patchMessageBeforeSending: (message) => {
            const requiresPatch = !!(
                message.buttonsMessage ||
                message.templateMessage ||
                message.listMessage
            );
            if (requiresPatch) {
                message = {
                    viewOnceMessage: {
                        message: {
                            messageContextInfo: {
                                deviceListMetadataVersion: 2,
                                deviceListMetadata: {},
                            },
                            ...message,
                        },
                    },
                };
            }
            return message;
        }
    });

    // Événement: mise à jour des credentials
    sock.ev.on('creds.update', saveCreds);

    // Événement: mise à jour de la connexion
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr && !isConnected) {
            console.log('QR Code généré (utilisation du pairing code recommandée)');
        }
        
        if (connection === 'open') {
            console.log('✅ WhatsApp connecté !');
            isConnected = true;
            phoneConnected = sock.user.id.split(':')[0];
            console.log(`📱 Connecté avec le numéro: ${phoneConnected}`);
        }
        
        if (connection === 'close') {
            console.log('❌ Connexion fermée');
            isConnected = false;
            phoneConnected = null;
            
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            
            if (shouldReconnect) {
                console.log('🔄 Reconnexion dans 5 secondes...');
                setTimeout(startSocket, 5000);
            } else {
                console.log('🔒 Déconnecté volontairement (logged out)');
            }
        }
    });

    // Événement: messages entrants (avec réponse automatique ping/pong)
    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        
        // Ignorer nos propres messages
        if (!msg.message || msg.key.fromMe) return;
        
        const sender = msg.key.remoteJid;
        let messageContent = '';
        
        // Extraire le contenu du message selon son type
        if (msg.message.conversation) {
            messageContent = msg.message.conversation;
        } else if (msg.message.extendedTextMessage?.text) {
            messageContent = msg.message.extendedTextMessage.text;
        } else if (msg.message.imageMessage?.caption) {
            messageContent = msg.message.imageMessage.caption;
        } else if (msg.message.videoMessage?.caption) {
            messageContent = msg.message.videoMessage.caption;
        } else {
            messageContent = '[Message non-textuel]';
        }
        
        console.log(`📩 Message de ${sender}: ${messageContent}`);
        
        // ========== RÉPONSE AUTOMATIQUE PING/PONG ==========
        if (autoReplyPing && messageContent.toLowerCase().trim() === 'ping') {
            console.log(`🏓 Réponse automatique "pong" à ${sender}`);
            await sock.sendMessage(sender, { 
                text: '🏓 pong',
                quoted: msg  // Cite le message original
            });
        }
        
        // Sauvegarder le message
        const messageData = {
            from: sender,
            content: messageContent,
            timestamp: Date.now(),
            timestampStr: new Date().toISOString(),
            isGroup: sender.includes('@g.us'),
            messageId: msg.key.id,
            hasQuoted: !!msg.message.extendedTextMessage?.contextInfo?.quotedMessage
        };
        pendingMessages.unshift(messageData);  // Ajouter au début
        
        // Garder seulement les 200 derniers messages
        if (pendingMessages.length > 200) pendingMessages.pop();
        
        // Envoyer au webhook si configuré
        if (webhookUrl) {
            try {
                const axios = require('axios');
                await axios.post(webhookUrl, messageData, {
                    headers: { 
                        'Content-Type': 'application/json',
                        'X-WhatsApp-Bot': 'Baileys-Server'
                    },
                    timeout: 5000
                });
                console.log(`📤 Message envoyé au webhook: ${webhookUrl}`);
            } catch (error) {
                console.error('❌ Erreur webhook:', error.message);
            }
        }
    });
    
    return sock;
}

// ==================== ROUTES ====================

// Page d'accueil (interface EJS)
app.get('/', (req, res) => {
    res.render('index', {
        isConnected: isConnected,
        phoneNumber: phoneConnected,
        webhookUrl: webhookUrl || 'Non configuré',
        messages: pendingMessages.slice(0, 20),  // 20 derniers messages
        port: PORT,
        autoReplyPing: autoReplyPing
    });
});

// ROUTE 1: Envoyer un numéro et recevoir le pairing code
app.post('/api/pair', async (req, res) => {
    try {
        const { phoneNumber } = req.body;
        
        if (!phoneNumber) {
            return res.status(400).json({ 
                success: false, 
                error: 'Le numéro de téléphone est requis' 
            });
        }
        
        // Nettoyer le numéro (garder uniquement les chiffres)
        const cleanNumber = phoneNumber.toString().replace(/\D/g, '');
        
        if (!sock) {
            await startSocket();
            // Attendre que le socket soit prêt
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        
        console.log(`🔑 Génération du pairing code pour ${cleanNumber}`);
        
        // Générer le pairing code
        const code = await sock.requestPairingCode(cleanNumber);
        
        console.log(`✅ Pairing code généré: ${code}`);
        
        res.json({
            success: true,
            pairingCode: code,
            phoneNumber: cleanNumber,
            message: `Code à entrer dans WhatsApp: ${code}`,
            expiresIn: '60 secondes',
            instruction: 'Allez dans WhatsApp > Appareils liés > Lier avec un numéro de téléphone'
        });
        
    } catch (error) {
        console.error('❌ Erreur pairing code:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            details: 'Vérifiez que le socket est initialisé et que le numéro est valide'
        });
    }
});

// ROUTE 2: Vérifier si la liaison est faite
app.get('/api/status', (req, res) => {
    res.json({
        success: true,
        connected: isConnected,
        phoneNumber: phoneConnected,
        whatsappReady: sock !== null && isConnected,
        webhookConfigured: webhookUrl !== null,
        webhookUrl: webhookUrl,
        autoReplyPing: autoReplyPing,
        uptime: process.uptime(),
        messagesCount: pendingMessages.length
    });
});

// ROUTE 3: Envoyer un message
app.post('/api/send', async (req, res) => {
    try {
        const { to, message, type = 'text', quotedMessageId = null } = req.body;
        
        if (!isConnected) {
            return res.status(400).json({
                success: false,
                error: 'WhatsApp non connecté. Utilisez /api/pair d\'abord.',
                hint: 'Vérifiez /api/status pour voir l\'état de la connexion'
            });
        }
        
        if (!to || !message) {
            return res.status(400).json({
                success: false,
                error: 'Les champs "to" et "message" sont requis'
            });
        }
        
        // Formater le numéro: ajouter @s.whatsapp.net si pas déjà présent
        let recipient = to;
        if (!recipient.includes('@') && !recipient.includes('g.us')) {
            recipient = `${recipient}@s.whatsapp.net`;
        }
        
        // Envoyer le message
        let result;
        if (type === 'text') {
            result = await sock.sendMessage(recipient, { text: message });
        } else if (type === 'reply' && quotedMessageId) {
            result = await sock.sendMessage(recipient, { 
                text: message,
                quoted: { key: { id: quotedMessageId } }
            });
        } else {
            result = await sock.sendMessage(recipient, { text: message });
        }
        
        console.log(`📤 Message envoyé à ${recipient}: ${message}`);
        
        res.json({
            success: true,
            messageId: result.key.id,
            to: recipient,
            content: message,
            timestamp: Date.now(),
            timestampStr: new Date().toISOString()
        });
        
    } catch (error) {
        console.error('❌ Erreur envoi message:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 4: Configurer le webhook
app.post('/api/webhook', (req, res) => {
    try {
        const { url } = req.body;
        
        if (!url) {
            return res.status(400).json({
                success: false,
                error: 'L\'URL du webhook est requise'
            });
        }
        
        // Validation simple de l'URL
        const urlPattern = /^https?:\/\/.+/i;
        if (!urlPattern.test(url)) {
            return res.status(400).json({
                success: false,
                error: 'URL invalide. Doit commencer par http:// ou https://'
            });
        }
        
        webhookUrl = url;
        console.log(`🌐 Webhook configuré: ${webhookUrl}`);
        
        res.json({
            success: true,
            webhookUrl: webhookUrl,
            message: 'Webhook configuré avec succès',
            timestamp: Date.now()
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 5: Récupérer les messages reçus
app.get('/api/messages', (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;
    
    const messages = pendingMessages.slice(offset, offset + limit);
    
    res.json({
        success: true,
        total: pendingMessages.length,
        limit: limit,
        offset: offset,
        messages: messages,
        timestamp: Date.now()
    });
});

// ROUTE 6: Réinitialiser la connexion
app.post('/api/reset', async (req, res) => {
    try {
        if (sock) {
            sock.end(new Error('Reset requested by user'));
            sock = null;
        }
        
        isConnected = false;
        phoneConnected = null;
        
        // Nettoyer le dossier auth
        if (fs.existsSync(authDir)) {
            const files = fs.readdirSync(authDir);
            for (const file of files) {
                fs.unlinkSync(path.join(authDir, file));
            }
            console.log('🗑️ Dossier auth nettoyé');
        }
        
        res.json({
            success: true,
            message: 'Session réinitialisée. Redémarrez le serveur pour reconnecter.',
            timestamp: Date.now()
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 7: Activer/désactiver la réponse automatique ping/pong
app.post('/api/autoreply/ping', (req, res) => {
    try {
        const { enabled } = req.body;
        
        if (typeof enabled !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Le champ "enabled" doit être un booléen (true/false)'
            });
        }
        
        autoReplyPing = enabled;
        console.log(`🔊 Réponse automatique ping/pong: ${enabled ? 'ACTIVÉE' : 'DÉSACTIVÉE'}`);
        
        res.json({
            success: true,
            autoReplyPing: autoReplyPing,
            message: `Réponse automatique ${enabled ? 'activée' : 'désactivée'}`
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ROUTE 8: Tester le webhook (envoyer un message test)
app.post('/api/webhook/test', async (req, res) => {
    try {
        if (!webhookUrl) {
            return res.status(400).json({
                success: false,
                error: 'Aucun webhook configuré. Utilisez POST /api/webhook d\'abord.'
            });
        }
        
        const testData = {
            test: true,
            message: 'Ceci est un message de test',
            timestamp: Date.now(),
            timestampStr: new Date().toISOString(),
            from: 'system'
        };
        
        const axios = require('axios');
        const response = await axios.post(webhookUrl, testData, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 5000
        });
        
        res.json({
            success: true,
            message: 'Webhook test envoyé avec succès',
            webhookResponse: response.data,
            statusCode: response.status
        });
        
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message,
            details: error.response?.data || 'Aucune réponse du webhook'
        });
    }
});

// Route 9: Toutes les origines CORS (route de test)
app.options('/api/*', cors());

// Route 404
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route non trouvée',
        availableRoutes: [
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

async function init() {
    await startSocket();
    
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`
╔══════════════════════════════════════════════════════════════════╗
║     🌟 Serveur WhatsApp Baileys démarré ! 🌟                     ║
╠══════════════════════════════════════════════════════════════════╣
║  📍 Interface Web: http://localhost:${PORT}                       ║
║  🔌 API Base:      http://localhost:${PORT}/api                   ║
╠══════════════════════════════════════════════════════════════════╣
║  🌐 CORS:          ✅ TOUS LES DOMAINES AUTORISÉS                 ║
║  🏓 Auto-reply:    ✅ ping → pong (actif par défaut)             ║
╠══════════════════════════════════════════════════════════════════╣
║  📡 Routes disponibles:                                          ║
║  POST   /api/pair            - Obtenir pairing code              ║
║  GET    /api/status          - Vérifier connexion                ║
║  POST   /api/send            - Envoyer message                   ║
║  POST   /api/webhook         - Configurer webhook                ║
║  GET    /api/messages        - Voir messages reçus               ║
║  POST   /api/reset           - Réinitialiser session             ║
║  POST   /api/autoreply/ping  - Activer/désactiver ping/pong      ║
║  POST   /api/webhook/test    - Tester le webhook                 ║
╚══════════════════════════════════════════════════════════════════╝
        `);
    });
}

init().catch(console.error);

// Gestion propre de l'arrêt
process.on('SIGINT', async () => {
    console.log('\n🛑 Arrêt du serveur...');
    if (sock) {
        sock.end(new Error('Server shutdown'));
    }
    process.exit(0);
});
