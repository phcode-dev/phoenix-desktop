/**
 * One time port of the credentials saved by the Tauri app (login, trial grant, signature salt) to the names
 * the Electron app uses, so that users moving from the Tauri app to the Electron app stay logged in.
 *
 * Windows and macOS only. Linux has always been on Electron names and is left as it is.
 *
 * | | Tauri entry | Electron entry |
 * | Windows credential target | `<user>.phcode_<KEY>` | `phcode_electron_<KEY>/<user>` |
 * | macOS keychain service / account | `phcode_<KEY>` / `<user>` | `phcode_electron_<KEY>` / `<user>` |
 *
 * It runs once: a marker file is written in the app data folder BEFORE anything is read. If the read hangs,
 * the app crashes or the user quits half way (Eg. at a macOS keychain prompt), the next start does not try
 * again, so we can never end up in a loop. The cost of a failed port is that the user logs in again.
 *
 * The Tauri entries are only read, never changed or removed. An Electron entry that already exists is kept.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MARKER_FILE = 'tauri-cred-port.json';
const TAURI_CRED_PREFIX = 'phcode_';
// The keys the app uses (src/phoenix/trust_ring.js). SAFE_KEY is the key that newer versions encrypt the
// credentials with, the credentials themselves are then in PhStore, which both shells share. The other three
// are the credentials that older versions kept in the keychain, the app takes them into PhStore at start.
// The `_TEST` variants and the version porter marker are not user data and are left out.
const KEYS_TO_PORT = ['SAFE_KEY', 'API_KEY', 'PROMO_GRANT_KEY', 'SIGNATURE_SALT_KEY'];
const POWERSHELL_TIMEOUT_MS = 20000;

function _tauriUserName() {
    // The Tauri app used the OS user name (whoami).
    try {
        const username = os.userInfo().username;
        if (username) {
            return username;
        }
    } catch (err) {
        // fall through to the env vars
    }
    return process.env.USER || process.env.USERNAME || 'unknown_user';
}

/**
 * Windows: reads the given credential targets with the exact target name and returns {target: value}.
 * The Tauri app stored the value as UTF-16. keytar cannot do this read: it always names the target
 * `<service>/<account>`, and its search call matches by prefix (`API_KEY` would also match `API_KEY_TEST`)
 * and reads the bytes as UTF-8. So we ask Windows directly through PowerShell.
 */
function _readWindowsCredentials(targets) {
    return new Promise((resolve) => {
        const quoted = targets.map(target => `'${target.replace(/'/g, "''")}'`).join(',');
        const script = [
            '$ErrorActionPreference = "Stop"',
            '$sig = \'[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] ' +
                'public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred); ' +
                '[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);\'',
            '$api = Add-Type -MemberDefinition $sig -Name Native -Namespace PhCredPort -PassThru',
            // CREDENTIALW: Flags(4) Type(4) TargetName(ptr) Comment(ptr) LastWritten(8) BlobSize(4) Blob(ptr)
            '$sizeOffset = 8 + 2 * [IntPtr]::Size + 8',
            '$blobOffset = $sizeOffset + [IntPtr]::Size',
            `foreach ($target in @(${quoted})) {`,
            '  $cred = [IntPtr]::Zero',
            '  if ($api::CredReadW($target, 1, 0, [ref]$cred)) {',
            '    try {',
            '      $size = [Runtime.InteropServices.Marshal]::ReadInt32($cred, $sizeOffset)',
            '      $blob = [Runtime.InteropServices.Marshal]::ReadIntPtr($cred, $blobOffset)',
            '      $bytes = New-Object byte[] $size',
            '      if ($size -gt 0) { [Runtime.InteropServices.Marshal]::Copy($blob, $bytes, 0, $size) }',
            '      [Console]::Out.WriteLine("FOUND`t" + $target + "`t" + [Convert]::ToBase64String($bytes))',
            '    } finally { $api::CredFree($cred) }',
            '  }',
            '}'
        ].join('\n');
        const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
            'WindowsPowerShell', 'v1.0', 'powershell.exe');
        // -EncodedCommand takes the script as base64 of UTF-16, so nothing in it needs shell quoting.
        const encoded = Buffer.from(script, 'utf16le').toString('base64');
        execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
            {timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024}, (err, stdout) => {
                const found = {};
                if (err) {
                    console.error('Tauri credential port: could not read the windows credentials:', err.message);
                    resolve(found);
                    return;
                }
                for (const line of `${stdout}`.split(/\r?\n/)) {
                    const parts = line.split('\t');
                    if (parts.length === 3 && parts[0] === 'FOUND') {
                        found[parts[1]] = Buffer.from(parts[2], 'base64').toString('utf16le');
                    }
                }
                resolve(found);
            });
    });
}

/**
 * Reads the credentials the Tauri app saved. Returns {KEY: value} with only the keys that were found.
 */
async function _readTauriCredentials(keytar, userName) {
    const values = {};
    if (process.platform === 'win32') {
        const targetToKey = {};
        for (const key of KEYS_TO_PORT) {
            targetToKey[`${userName}.${TAURI_CRED_PREFIX}${key}`] = key;
        }
        const found = await _readWindowsCredentials(Object.keys(targetToKey));
        for (const target of Object.keys(found)) {
            values[targetToKey[target]] = found[target];
        }
        return values;
    }
    // macOS: same kind of keychain item as ours, only the service name differs. If this app is not signed
    // as the app that saved them, macOS asks the user to allow each read. One at a time, so the prompts
    // do not stack up.
    for (const key of KEYS_TO_PORT) {
        try {
            const value = await keytar.getPassword(TAURI_CRED_PREFIX + key, userName);
            if (value !== null && value !== undefined) {
                values[key] = value;
            }
        } catch (err) {
            // the user denied the keychain prompt, or the read failed
            console.error(`Tauri credential port: could not read ${key}:`, err.message);
        }
    }
    return values;
}

function _writeMarker(markerPath, marker) {
    fs.mkdirSync(path.dirname(markerPath), {recursive: true});
    fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2));
}

/**
 * Ports the Tauri credentials if that has never been tried in this app data folder.
 *
 * @param {object} options
 * @param {object} options.keytar the keytar module
 * @param {string} options.electronPrefix service prefix of the Electron entries
 * @param {string} options.accountName account name of the Electron entries
 * @param {string} options.appDataDir app data folder, the marker file is kept there
 * @returns {Promise<object|null>} the marker that was written, or null if nothing was done
 */
async function portTauriCredentialsOnce({keytar, electronPrefix, accountName, appDataDir}) {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
        return null;
    }
    if (!keytar || !appDataDir) {
        return null;
    }
    const markerPath = path.join(appDataDir, MARKER_FILE);
    if (fs.existsSync(markerPath)) {
        return null;
    }
    // The marker goes in first. Whatever happens after this line, we never try again.
    const marker = {state: 'started', startedAt: new Date().toISOString(), platform: process.platform};
    try {
        _writeMarker(markerPath, marker);
    } catch (err) {
        // Without the marker a failure could repeat at every start, so do nothing at all.
        console.error('Tauri credential port: could not write the marker file, skipping the port:', err.message);
        return null;
    }

    marker.ported = [];
    marker.keptExisting = [];
    marker.notFound = [];
    marker.failed = [];
    try {
        const tauriValues = await _readTauriCredentials(keytar, _tauriUserName());
        for (const key of KEYS_TO_PORT) {
            if (!Object.prototype.hasOwnProperty.call(tauriValues, key)) {
                marker.notFound.push(key);
                continue;
            }
            try {
                const service = electronPrefix + key;
                const existing = await keytar.getPassword(service, accountName);
                if (existing !== null && existing !== undefined) {
                    // the user already signed in with the Electron app, that is the newer one
                    marker.keptExisting.push(key);
                    continue;
                }
                await keytar.setPassword(service, accountName, tauriValues[key]);
                marker.ported.push(key);
            } catch (err) {
                console.error(`Tauri credential port: could not save ${key}:`, err.message);
                marker.failed.push(key);
            }
        }
        marker.state = 'done';
    } catch (err) {
        console.error('Tauri credential port failed:', err);
        marker.state = 'failed';
        marker.error = `${err && err.message}`;
    }
    marker.finishedAt = new Date().toISOString();
    try {
        // key names and counts only, never the values
        _writeMarker(markerPath, marker);
    } catch (err) {
        console.error('Tauri credential port: could not update the marker file:', err.message);
    }
    console.log(`Tauri credential port: ${marker.state}, ported ${marker.ported.length}, ` +
        `kept ${marker.keptExisting.length}, not found ${marker.notFound.length}, failed ${marker.failed.length}`);
    return marker;
}

module.exports = { portTauriCredentialsOnce, MARKER_FILE };
