const { ipcMain } = require('electron');
const crypto = require('crypto');
const { assertTrusted } = require('./ipc-security');
const { portTauriCredentialsOnce } = require('./tauri-cred-port');

// Per-window AES trust map (mirrors Tauri's WindowAesTrust)
// Uses webContents.id which persists across page reloads but changes when window is destroyed
const windowTrustMap = new Map(); // webContentsId -> { key, iv }

// Keytar for system keychain (libsecret on Linux, Keychain on macOS, Credential Vault on Windows)
let keytar = null;
// Keychain calls that have not returned yet, with the time each was started. A call returns within
// milliseconds, except on macOS while its keychain permission prompt is on screen: the call is held for as
// long as the prompt is, and the app cannot exit the normal way while one is out. See
// exitWithPendingKeychainCall in main.js.
const pendingKeychainCalls = new Map(); // call id -> start time in ms
let nextKeychainCallId = 0;

function trackKeychainCalls(keytarModule) {
    const tracked = {};
    for (const name of ['getPassword', 'setPassword', 'deletePassword']) {
        tracked[name] = (...args) => {
            const callId = nextKeychainCallId++;
            pendingKeychainCalls.set(callId, Date.now());
            return keytarModule[name](...args).finally(() => {
                pendingKeychainCalls.delete(callId);
            });
        };
    }
    return tracked;
}

function hasPendingKeychainCalls() {
    return pendingKeychainCalls.size > 0;
}

/**
 * Waits for the keychain calls that are out to return, each for at most maxAgeMs counted from when it was
 * started. A call that is older than that is taken to be held by a keychain prompt, so a quit that comes
 * while a prompt has been waiting for long does not wait at all.
 *
 * @param {number} maxAgeMs - how long a call may be out before it counts as held
 * @return {Promise<boolean>} true once every call has returned, false as soon as one is out for too long.
 */
async function waitForPendingKeychainCalls(maxAgeMs) {
    const POLL_INTERVAL_MS = 50;
    while (pendingKeychainCalls.size > 0) {
        const oldestStart = Math.min(...pendingKeychainCalls.values());
        if (Date.now() - oldestStart >= maxAgeMs) {
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    return true;
}

try {
    keytar = trackKeychainCalls(require('keytar'));
} catch (e) {
    console.warn('keytar not available, credential storage will not work');
}

const PHOENIX_CRED_PREFIX = 'phcode_electron_';
// USER is set in Linux and macOS, USERNAME in Windows.
const CRED_ACCOUNT_NAME = process.env.USER || process.env.USERNAME || 'user';

/**
 * Windows and macOS: copies the credentials saved by the Tauri app to the Electron names, once.
 * See tauri-cred-port.js. Does nothing in Linux.
 * @param {string} appDataDir app data folder, a marker file there records that the port was tried
 */
function portTauriCredentials(appDataDir) {
    return portTauriCredentialsOnce({
        keytar,
        electronPrefix: PHOENIX_CRED_PREFIX,
        accountName: CRED_ACCOUNT_NAME,
        appDataDir
    });
}

function registerCredIpcHandlers() {
    // Trust window AES key - can only be called once per page load
    ipcMain.handle('trust-window-aes-key', (event, key, iv) => {
        assertTrusted(event);
        const webContentsId = event.sender.id;

        if (windowTrustMap.has(webContentsId)) {
            throw new Error('Trust has already been established for this window.');
        }

        // Validate key (64 hex chars = 32 bytes for AES-256)
        if (!/^[0-9a-fA-F]{64}$/.test(key)) {
            throw new Error('Invalid AES key. Must be 64 hex characters.');
        }
        // Validate IV (24 hex chars = 12 bytes for AES-GCM)
        if (!/^[0-9a-fA-F]{24}$/.test(iv)) {
            throw new Error('Invalid IV. Must be 24 hex characters.');
        }

        windowTrustMap.set(webContentsId, { key, iv });
        // Lazy require to avoid circular dependency
        const { getWindowLabel } = require('./main-window-ipc');
        console.log(`AES trust established for window: ${getWindowLabel(webContentsId)} (webContentsId: ${webContentsId})`);
    });

    // Remove trust - requires matching key/iv
    ipcMain.handle('remove-trust-window-aes-key', (event, key, iv) => {
        assertTrusted(event);
        const webContentsId = event.sender.id;
        const stored = windowTrustMap.get(webContentsId);

        if (!stored) {
            // Match Tauri's error message
            throw new Error('No trust association found for this window.');
        }
        if (stored.key !== key || stored.iv !== iv) {
            throw new Error('Provided key and IV do not match.');
        }

        windowTrustMap.delete(webContentsId);
        const { getWindowLabel } = require('./main-window-ipc');
        console.log(`AES trust removed for window: ${getWindowLabel(webContentsId)} (webContentsId: ${webContentsId})`);
    });

    // Special marker for empty string credentials (keytar doesn't allow empty passwords)
    // Using a unique string that's unlikely to be a real credential value
    const EMPTY_CREDENTIAL_MARKER = '___PHCODE_EMPTY_CREDENTIAL_MARKER___';

    // Store credential in system keychain
    ipcMain.handle('store-credential', async (event, scopeName, secretVal) => {
        assertTrusted(event);
        if (!keytar) {
            throw new Error('keytar module not available.');
        }
        const service = PHOENIX_CRED_PREFIX + scopeName;
        // Handle empty strings by storing a special marker (keytar requires non-empty passwords)
        // Check for empty string, null, or undefined - all become the marker
        const isEmpty = secretVal === '' || secretVal === null || secretVal === undefined;
        const valueToStore = isEmpty ? EMPTY_CREDENTIAL_MARKER : secretVal;
        await keytar.setPassword(service, CRED_ACCOUNT_NAME, valueToStore);
    });

    // Get credential (encrypted with window's AES key)
    ipcMain.handle('get-credential', async (event, scopeName) => {
        assertTrusted(event);
        if (!keytar) {
            throw new Error('keytar module not available.');
        }

        const webContentsId = event.sender.id;
        const trustData = windowTrustMap.get(webContentsId);
        if (!trustData) {
            // Match Tauri's error message
            throw new Error('Trust needs to be first established for this window to get or set credentials.');
        }

        const service = PHOENIX_CRED_PREFIX + scopeName;
        const account = CRED_ACCOUNT_NAME;
        let credential = await keytar.getPassword(service, account);
        if (credential === null || credential === undefined) {
            return null;
        }

        // Convert empty credential marker back to empty string
        if (credential === EMPTY_CREDENTIAL_MARKER) {
            credential = '';
        }

        // Encrypt with AES-256-GCM (same as Tauri)
        const keyBytes = Buffer.from(trustData.key, 'hex');
        const ivBytes = Buffer.from(trustData.iv, 'hex');
        const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, ivBytes);
        let encrypted = cipher.update(credential, 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const authTag = cipher.getAuthTag().toString('hex');

        // For empty credentials, encrypted will be empty string, but authTag will still be present
        const result = encrypted + authTag;
        return result;
    });

    // Delete credential from system keychain
    ipcMain.handle('delete-credential', async (event, scopeName) => {
        assertTrusted(event);
        if (!keytar) {
            throw new Error('keytar module not available.');
        }
        const service = PHOENIX_CRED_PREFIX + scopeName;
        const deleted = await keytar.deletePassword(service, CRED_ACCOUNT_NAME);
        // Match Tauri's behavior: throw if credential didn't exist
        if (!deleted) {
            throw new Error('No matching entry found in secure storage');
        }
    });
}

// Clean up trust when window closes
function cleanupWindowTrust(webContentsId, windowLabel) {
    if (windowTrustMap.has(webContentsId)) {
        windowTrustMap.delete(webContentsId);
        console.log(`AES trust auto-removed for closed window: ${windowLabel} (webContentsId: ${webContentsId})`);
    }
}

// Clear trust on navigation (page reload) - allows fresh trust to be established after reload
function clearTrustOnNavigation(webContentsId, windowLabel) {
    if (windowTrustMap.has(webContentsId)) {
        windowTrustMap.delete(webContentsId);
        console.log(`AES trust cleared for navigation in window: ${windowLabel} (webContentsId: ${webContentsId})`);
    }
}

module.exports = {
    portTauriCredentials, registerCredIpcHandlers, cleanupWindowTrust, clearTrustOnNavigation,
    hasPendingKeychainCalls, waitForPendingKeychainCalls
};
