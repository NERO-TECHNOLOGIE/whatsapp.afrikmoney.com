import {
    makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    Browsers
} from '@itsliaaa/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import queueService from './QueueService.js';
import { useSQLiteAuthState, getStoredInstanceIds, clearStoredSession } from './SQLiteAuthState.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS  = 120000; // 2 min cap
const RECONNECT_MAX_ATTEMPTS  = 8;      // Fast retries (~6 min total) before slowing down
// After the fast retries, keep trying at this pace instead of giving up: a network outage
// on the server (2026-12-14, ~10 min of 408 "Connection was lost") otherwise left the bot
// offline until someone called /instances/init by hand.
const RECONNECT_SLOW_DELAY_MS = 15 * 60 * 1000;

// Statuts d'une instance qui ne progresse plus d'elle-même : un init la relance.
// 'reconnecting_slow' too: an init then retries now instead of waiting up to 15 min for the next try.
const STUCK_STATUSES = new Set(['failed', 'banned', 'replaced', 'disconnected', 'reconnecting_slow']);

// Codes that must NOT trigger a reconnect — reconnecting makes things worse
const NO_RECONNECT_CODES = new Set([
    DisconnectReason.loggedOut,        // 401 — session revoked
    DisconnectReason.forbidden,        // 403 — account banned/restricted
    DisconnectReason.connectionReplaced, // 440 — another device took the session
    // Not 500 (badSession): Baileys reports ANY stream:error it doesn't recognise as 500
    // — e.g. a stray <ack class="status" type="media"/> — so it is not proof of a corrupted
    // session. Clearing on it wiped a working link (2026-12-05 and 2026-12-11) and forced a
    // new QR scan. It now reconnects with backoff; a truly broken session ends at the
    // circuit breaker with its credentials kept, and an admin logout can clear it.
]);

// Last known-good WA-Web version (checked 2026-10-21) — used only if every
// remote lookup below fails. Baileys rejects a stale version with a 405
// "client_too_old" disconnect on every connection attempt (QR and pairing
// code alike), so this must track reality, not just compile.
const FALLBACK_WA_VERSION = [2, 3000, 1056665813]; // checked 2026-12-01

// Cache Baileys version — fetched once, reused on reconnects.
// The @itsliaaa/baileys fork's own version-lookup repo (fetchLatestBaileysVersion)
// has lagged behind WhatsApp's actual protocol before (confirmed 2026-10-21: it
// served 2.3000.1041589577 while WhatsApp already required 2.3000.1043857760,
// rejecting every connection with 405). WhiskeySockets/Baileys — the actively
// maintained upstream — is checked first since it tracks WhatsApp's rollouts
// more closely; the fork's own lookup is only a fallback.
let _waVersion = null;
async function fetchWhiskeySocketsVersion() {
    const res = await fetch('https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { version } = await res.json();
    return version;
}
async function getWAVersion() {
    if (!_waVersion) {
        // 1. Read straight from web.whatsapp.com (its service worker carries the live revision).
        // Both GitHub lookups lagged again on 2026-12-01 (still 2.3000.1043857760 while WhatsApp
        // required 2.3000.1056665813): every connection looped on 405 and no QR could be shown.
        try {
            const { version } = await fetchLatestWaWebVersion({});
            if (Array.isArray(version) && version.length === 3) {
                _waVersion = version;
                console.log(`[Manager] WA version cached (web.whatsapp.com): ${_waVersion.join('.')}`);
                return _waVersion;
            }
        } catch (err) {
            console.warn(`[Manager] web.whatsapp.com version lookup failed (${err.message}), falling back…`);
        }

        try {
            _waVersion = await fetchWhiskeySocketsVersion();
            console.log(`[Manager] WA version cached (WhiskeySockets): ${_waVersion.join('.')}`);
            return _waVersion;
        } catch (err) {
            console.warn(`[Manager] WhiskeySockets version lookup failed (${err.message}), falling back…`);
        }

        try {
            const { version } = await fetchLatestBaileysVersion();
            _waVersion = version;
        } catch (err) {
            console.warn(`[Manager] Fork version lookup also failed (${err.message}), using hardcoded fallback.`);
            _waVersion = FALLBACK_WA_VERSION;
        }
        console.log(`[Manager] WA version cached: ${_waVersion.join('.')}`);
    }
    return _waVersion;
}

class InstanceManager {
    constructor() {
        this.instances = new Map();
        this.maxInstances = 20;
        this._reconnectAttempts = new Map(); // instanceId -> attempt count
        this._reconnectTimers = new Map();   // instanceId -> timer ref (for cancellation)
    }

    /**
     * Auto-reconnect all instances that have credentials saved in bot.db.
     * Called once on server startup — no QR code needed.
     */
    async restorePersistedInstances() {
        const ids = getStoredInstanceIds();
        if (ids.length === 0) {
            console.log('[Manager] No persisted sessions found — waiting for first QR scan.');
            return;
        }
        console.log(`[Manager] Restoring ${ids.length} persisted session(s): ${ids.join(', ')}`);
        for (const id of ids) {
            await this.initInstance(id);
        }
    }

    /**
     * @param {string} id - Instance id (used as the login phone number unless phoneNumber is given).
     * @param {{ pairingCode?: boolean, phoneNumber?: string }} [options] - Pass pairingCode:true to
     *   link via an 8-character code typed into WhatsApp instead of scanning a QR. Only takes effect
     *   for a brand-new (unregistered) session — an already-linked instance ignores it.
     */
    async initInstance(id, options = {}) {
        const { pairingCode = false, phoneNumber = null } = options;

        if (this.instances.has(id)) {
            const inst = this.instances.get(id);
            if (inst.status === 'ready') {
                return { success: false, message: `Instance ${id} is already connected.` };
            }

            // Instance bloquée (échec après les tentatives, session reprise par un
            // autre appareil, compte restreint, déconnectée) : un nouvel appel à
            // init doit la relancer, sinon aucun QR / code n'est jamais produit.
            if (STUCK_STATUSES.has(inst.status)) {
                console.log(`[Manager] Instance ${id} is ${inst.status} — restarting it.`);
                await this.stopInstance(id);
                return this.initInstance(id, options);
            }

            // The instance is already running but in the other mode (e.g. it was
            // left waiting on a QR scan and the caller now asks for a pairing
            // code) — restart it with the requested mode instead of silently
            // keeping the old one, which is what made pairing-code requests
            // fail with "was not started with pairingCode:true" even right
            // after asking for it.
            if (!!pairingCode !== !!inst.usePairingCode) {
                console.log(`[Manager] Instance ${id} restarting to switch pairing mode (pairingCode: ${!!pairingCode})…`);
                await this.stopInstance(id);
            } else {
                return { success: true, message: `Instance ${id} is already initializing.` };
            }
        }

        if (this.instances.size >= this.maxInstances) {
            return { success: false, message: `Maximum instance limit (${this.maxInstances}) reached.` };
        }

        console.log(`[Manager] Initializing instance ${id}${pairingCode ? ' (pairing code)' : ''}…`);

        const instanceData = {
            id,
            sock: null,
            status: 'initializing',
            qr: null,
            pairingCode: null,
            usePairingCode: !!pairingCode,
            phoneNumber: (phoneNumber || id).replace(/\D/g, ''),
            ready: false
        };

        this.instances.set(id, instanceData);

        this.connectToWhatsApp(id).catch(err => {
            console.error(`[Instance ${id}] Fatal connection error:`, err);
            this.instances.delete(id);
        });

        return { success: true, message: `Instance ${id} initialization started.` };
    }

    async connectToWhatsApp(id) {
        const instanceData = this.instances.get(id);
        if (!instanceData) return; // Instance was stopped before timer fired

        // Close old socket cleanly — stops keep-alive timers from the previous connection
        // Detach first: closing it emits a 'close' that its own listener would
        // otherwise treat as a disconnect and schedule a second, competing reconnect.
        if (instanceData.sock) {
            const oldSock = instanceData.sock;
            instanceData.sock = null;
            try { oldSock.ev.removeAllListeners('connection.update'); } catch { /* ignore */ }
            try { oldSock.end(undefined); } catch { /* ignore */ }
        }

        const { state, saveCreds, clearSession } = useSQLiteAuthState(id);
        const version = await getWAVersion();

        const wantsPairingCode = instanceData.usePairingCode && !state.creds.registered;

        const sock = makeWASocket({
            version,
            logger,
            // Appear as Chrome on macOS — most common WA Web fingerprint
            browser: Browsers.macOS('Chrome'),
            // No point printing/showing a QR when the caller asked for a pairing code instead.
            printQRInTerminal: process.env.NODE_ENV !== 'production' && !wantsPairingCode,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            generateHighQualityLinkPreview: false,
            // Don't pull old message history on connect — bots don't need it
            // and it triggers rate-limiting flags on WhatsApp's side
            syncFullHistory: false,
            // Required callback: WA asks us to re-send a message for decryption retry.
            // Without this, WA logs errors server-side which can contribute to flags.
            getMessage: async () => undefined,
        });

        instanceData.sock = sock;

        // Pairing code must be requested once, right after the socket opens the
        // handshake, and only for a session that isn't linked yet — requesting it
        // on an already-registered session throws. A short delay lets the
        // websocket settle first (same requirement as Baileys' own QR flow).
        if (wantsPairingCode) {
            setTimeout(async () => {
                if (this.instances.get(id)?.sock !== sock) return; // superseded by a reconnect
                try {
                    const code = await sock.requestPairingCode(instanceData.phoneNumber);
                    instanceData.pairingCode = code;
                    instanceData.status = 'awaiting_pairing_code';
                    console.log(`[Instance ${id}] Pairing code ready: ${code} — enter it in WhatsApp > Appareils liés > Associer avec un numéro de téléphone.`);
                } catch (err) {
                    console.error(`[Instance ${id}] Failed to request pairing code:`, err.message);
                }
            }, 3000);
        }

        sock.ev.on('connection.update', (update) => {
            // Ignore events from a socket that has since been replaced.
            if (instanceData.sock !== sock) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !wantsPairingCode) {
                console.log(`[Instance ${id}] QR ready — scan at GET /instances/qr/${id}`);
                instanceData.qr = qr;
                instanceData.status = 'awaiting_scan';
            }

            if (connection === 'close') {
                const statusCode = (lastDisconnect?.error instanceof Boom)
                    ? lastDisconnect.error.output.statusCode
                    : null;

                instanceData.ready = false;
                instanceData.status = 'disconnected';

                // 405 = WhatsApp rejects our client version: forget it so the next attempt fetches the live one.
                if (statusCode === 405) _waVersion = null;

                // --- Cases that must NOT reconnect ---
                if (NO_RECONNECT_CODES.has(statusCode)) {
                    if (statusCode === DisconnectReason.forbidden) {
                        console.error(`[Instance ${id}] ⚠️  ACCOUNT BANNED/RESTRICTED (403) — not reconnecting.`);
                        instanceData.status = 'banned';
                    } else if (statusCode === DisconnectReason.connectionReplaced) {
                        console.warn(`[Instance ${id}] Session taken by another device (440) — not reconnecting to avoid ban.`);
                        instanceData.status = 'replaced';
                    } else {
                        // loggedOut (401)
                        console.log(`[Instance ${id}] Logged out — clearing session.`);
                        clearSession();
                        this.instances.delete(id);
                        this._reconnectAttempts.delete(id);
                    }
                    return;
                }

                // --- restartRequired: reconnect immediately, no backoff ---
                if (statusCode === DisconnectReason.restartRequired) {
                    console.log(`[Instance ${id}] Restart requested by WhatsApp — reconnecting now.`);
                    this.connectToWhatsApp(id);
                    return;
                }

                // --- Default: reconnect with exponential backoff, then slow retries ---
                const attempts = (this._reconnectAttempts.get(id) || 0) + 1;
                this._reconnectAttempts.set(id, attempts);
                const reason = lastDisconnect?.error?.message;
                const cause = `code: ${statusCode}${reason ? `, ${reason}` : ''}`;

                let delay;
                if (attempts > RECONNECT_MAX_ATTEMPTS) {
                    // Never give up on a transient error: retry every few minutes until it comes back.
                    delay = Math.round(RECONNECT_SLOW_DELAY_MS * (0.8 + Math.random() * 0.4));
                    console.warn(`[Instance ${id}] Still offline after ${attempts - 1} attempts — retrying in ${Math.round(delay / 60000)} min (${cause}).`);
                    instanceData.status = 'reconnecting_slow';
                } else {
                    // Exponential backoff with ±20% jitter to avoid thundering herd
                    const base = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (attempts - 1), RECONNECT_MAX_DELAY_MS);
                    const jitter = base * 0.2 * (Math.random() * 2 - 1);
                    delay = Math.round(base + jitter);
                    console.log(`[Instance ${id}] Reconnect ${attempts}/${RECONNECT_MAX_ATTEMPTS} in ${(delay / 1000).toFixed(1)}s (${cause})…`);
                    instanceData.status = `reconnecting_${attempts}`;
                }

                const timer = setTimeout(() => {
                    this._reconnectTimers.delete(id);
                    this.connectToWhatsApp(id);
                }, delay);
                this._reconnectTimers.set(id, timer);

            } else if (connection === 'open') {
                console.log(`[Instance ${id}] ✅ Connected.`);
                instanceData.ready = true;
                instanceData.status = 'ready';
                instanceData.qr = null;
                instanceData.pairingCode = null;
                this._reconnectAttempts.delete(id); // Reset circuit breaker on success
            }
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async m => {
            if (m.type === 'notify') {
                for (const msg of m.messages) {
                    const jid = msg.key.remoteJid || '';
                    // Statuses, broadcasts and channels are never handled: skip them here so the
                    // queue doesn't send read receipts for them either (it marks messages as read
                    // before the router, which already ignored them).
                    if (jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;
                    if (!msg.key.fromMe && !msg.message?.protocolMessage) {
                        try {
                            await queueService.processMessage(id, sock, msg);
                        } catch (err) {
                            console.error(`[Instance ${id}] Message handling error:`, err);
                        }
                    }
                }
            }
        });

        return sock;
    }

    getInstance(id) {
        return this.instances.get(id);
    }

    getAllInstances() {
        return Array.from(this.instances.values()).map(inst => ({
            id: inst.id,
            status: inst.status,
            ready: inst.ready,
            hasQr: !!inst.qr,
            hasPairingCode: !!inst.pairingCode
        }));
    }

    /**
     * Déconnecte réellement le compte : délie l'appareil côté WhatsApp quand la
     * session est active, puis efface la session enregistrée (bot.db) pour
     * qu'aucune reconnexion automatique n'ait lieu. Un nouvel init produira un
     * nouveau QR code / code de pairage.
     *
     * @returns {{ found: boolean, unlinked: boolean }}
     */
    async logoutInstance(id) {
        const instance = this.instances.get(id);
        const persisted = getStoredInstanceIds().includes(id);
        let unlinked = false;

        if (instance?.sock && instance.ready && typeof instance.sock.logout === 'function') {
            try {
                await instance.sock.logout();
                unlinked = true;
            } catch (err) {
                console.warn(`[Instance ${id}] Logout request failed (${err.message}) — clearing the local session anyway.`);
            }
        }

        await this.stopInstance(id);
        clearStoredSession(id);
        console.log(`[Instance ${id}] Logged out by admin — session cleared.`);

        return { found: !!instance || persisted, unlinked };
    }

    async stopInstance(id) {
        // Cancel any pending reconnect timer first
        const timer = this._reconnectTimers.get(id);
        if (timer) {
            clearTimeout(timer);
            this._reconnectTimers.delete(id);
        }
        this._reconnectAttempts.delete(id);

        const instance = this.instances.get(id);
        if (instance) {
            const sock = instance.sock;
            instance.sock = null; // its 'close' event is then ignored instead of scheduling a reconnect
            if (sock) {
                try { sock.end(undefined); } catch { /* ignore */ }
            }
            this.instances.delete(id);
            return true;
        }
        return false;
    }
}

export default new InstanceManager();
