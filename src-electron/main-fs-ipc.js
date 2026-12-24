/**
 * IPC handlers for electronFSAPI
 * Preload location: contextBridge.exposeInMainWorld('electronFSAPI', { ... })
 *
 * NOTE: This file is copied from phoenix-fs library. Do not modify without
 * updating the source library. Only add new Phoenix-specific handlers to main-window-ipc.js.
 */

const { app, ipcMain, dialog, BrowserWindow } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fsp = require('fs/promises');
const os = require('os');
const { identifier: APP_IDENTIFIER } = require('./config');
const { assertTrusted } = require('./ipc-security');

// Electron IPC only preserves Error.message when errors cross the IPC boundary (see
// https://github.com/electron/electron/issues/24427). To preserve error.code for FS
// operations, we catch errors and return them as plain objects {error: {code, message}}.
// The preload layer unwraps these back into proper Error objects.
function fsResult(promise) {
    return promise.catch(err => {
        return { __fsError: true, code: err.code, message: err.message };
    });
}

/**
 * Returns the app's local data directory path with trailing separator.
 * Matches Tauri's appLocalDataDir which uses the bundle identifier.
 * - Linux: ~/.local/share/{APP_IDENTIFIER}/
 * - macOS: ~/Library/Application Support/{APP_IDENTIFIER}/
 * - Windows: %LOCALAPPDATA%/{APP_IDENTIFIER}/
 */
function getAppDataDir() {
    const home = os.homedir();
    let appDataDir;
    switch (process.platform) {
        case 'darwin':
            appDataDir = path.join(home, 'Library', 'Application Support', APP_IDENTIFIER);
            break;
        case 'win32':
            appDataDir = path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), APP_IDENTIFIER);
            break;
        default:
            appDataDir = path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), APP_IDENTIFIER);
    }
    return appDataDir + path.sep;
}

// ---- Windows drive letters ----
// fsutil reads the drive letters assigned in windows without touching the drives, so it cannot stall on a
// disconnected network drive or a sleeping disk. Probing the drive letters is only the fallback.
const WINDOWS_DRIVES_CACHE_MS = 5000;
// fsutil can be slow to start the first time in a slow or busy machine (Eg. at boot). So if it has not answered
// in the soft timeout, we start probing the drive letters and answer with whichever comes first. fsutil is not
// waited upon, but it is left running till the hard timeout and its response is cached for the next calls.
const FSUTIL_SOFT_TIMEOUT_MS = 2000;
const FSUTIL_HARD_TIMEOUT_MS = 20000;
// when probing, we answer with the drive letters that responded within this time. If none has responded by then,
// we wait for the first one that does, but never longer than the hard timeout.
const DRIVE_PROBE_TIMEOUT_MS = 2000;
const DRIVE_PROBE_HARD_TIMEOUT_MS = 20000;
let _windowsDrivesCache = null; // {drives: ['C', 'D'], time: <ms>} from the last successful fsutil call
let _fsutilInFlight = null; // promise of the fsutil call that is running now, if any

function _getWindowsDrivesWithFsutil() {
    return new Promise((resolve, reject) => {
        const fsutilPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'fsutil.exe');
        execFile(fsutilPath, ['fsinfo', 'drives'], {timeout: FSUTIL_HARD_TIMEOUT_MS, windowsHide: true}, (err, stdout) => {
            if (err) {
                reject(err);
                return;
            }
            // output is like `Drives: C:\ D:\ E:\`. The label is localized and some windows versions separate
            // the drives with null chars instead of spaces, so we just pick every `<letter>:\`
            const drives = [];
            for (const match of `${stdout}`.matchAll(/([A-Za-z]):\\/g)) {
                const letter = match[1].toUpperCase();
                if (!drives.includes(letter)) {
                    drives.push(letter);
                }
            }
            if (!drives.length) {
                reject(new Error(`Could not read drive letters from fsutil output: ${stdout}`));
                return;
            }
            resolve(drives.sort());
        });
    });
}

function _getWindowsDrivesByProbing() {
    return new Promise(resolve => {
        const found = [];
        let pending = 26, timedOut = false, done = false;
        function finish() {
            if (!done) {
                done = true;
                clearTimeout(timer);
                clearTimeout(hardTimer);
                resolve(found.slice().sort());
            }
        }
        const hardTimer = setTimeout(finish, DRIVE_PROBE_HARD_TIMEOUT_MS);
        // All letters are checked in parallel. A slow letter (Eg. a disconnected network drive) is left out.
        const timer = setTimeout(() => {
            timedOut = true;
            if (found.length) {
                finish();
            }
        }, DRIVE_PROBE_TIMEOUT_MS);
        for (let i = 65; i <= 90; i++) { // A-Z
            const letter = String.fromCharCode(i);
            fsp.access(`${letter}:\\`).then(() => {
                if (!done) {
                    found.push(letter);
                }
            }, () => {
                // the drive doesn't exist or is not accessible
            }).then(() => {
                pending--;
                if (!pending || (timedOut && found.length)) {
                    finish();
                }
            });
        }
    });
}

// Runs fsutil and caches its response. Only one fsutil runs at a time, callers share the one in flight.
function _getWindowsDrivesWithFsutilCached() {
    if (!_fsutilInFlight) {
        _fsutilInFlight = _getWindowsDrivesWithFsutil().then(drives => {
            _windowsDrivesCache = {drives, time: Date.now()};
            return drives;
        }).finally(() => {
            _fsutilInFlight = null;
        });
        // it may fail after we stopped waiting for it at the soft timeout
        _fsutilInFlight.catch(() => {});
    }
    return _fsutilInFlight;
}

/**
 * Gets the windows drive letters as an array of upper case letters. Eg. ['C', 'D'].
 * The fsutil response is cached for up to 5 seconds.
 */
async function _getWindowsDriveLetters() {
    if (_windowsDrivesCache && (Date.now() - _windowsDrivesCache.time) < WINDOWS_DRIVES_CACHE_MS) {
        return [..._windowsDrivesCache.drives];
    }
    const fsutilPromise = _getWindowsDrivesWithFsutilCached();
    let softTimer, fsutilFailed = false;
    const softTimeout = new Promise(resolve => {
        softTimer = setTimeout(() => resolve(null), FSUTIL_SOFT_TIMEOUT_MS);
    });
    try {
        const drives = await Promise.race([fsutilPromise, softTimeout]);
        if (drives) {
            return [...drives];
        }
        console.error('fsutil is taking long to get windows drives, probing drive letters for now.');
    } catch (err) {
        fsutilFailed = true;
        console.error('Failed to get windows drives with fsutil, falling back to probing drive letters:', err);
    } finally {
        clearTimeout(softTimer);
    }
    const probePromise = _getWindowsDrivesByProbing();
    if (fsutilFailed) {
        return probePromise;
    }
    // fsutil is still running. Use its response if it lands before the probe is done.
    const drives = await Promise.race([probePromise, fsutilPromise.catch(() => probePromise)]);
    return [...drives];
}

const MOUNTVOL_TIMEOUT_MS = 10000;

/**
 * Lists the GUIDs of the volumes that have no drive letter and are not mounted into any folder, with
 * `mountvol`. Such volumes can only be reached with a volume GUID path: `\\?\Volume{GUID}\`.
 * mountvol prints each volume followed by its mount points, or by a (localized) message if it has none:
 *     \\?\Volume{5546ef49-64fd-4283-9665-20a241361d81}\
 *         C:\
 *     \\?\Volume{fec5e6ef-5d97-4c7f-bbd7-5e01dd707c28}\
 *         *** NO MOUNT POINTS ***
 * It works without elevation and took about 40ms.
 * @returns {Promise<string[]>} volume GUIDs without the braces
 */
function _getWindowsVolumesWithoutMountPoints() {
    return new Promise((resolve, reject) => {
        const mountvolPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mountvol.exe');
        execFile(mountvolPath, [], {windowsHide: true, timeout: MOUNTVOL_TIMEOUT_MS}, (err, stdout) => {
            if (err) {
                reject(err);
                return;
            }
            const volumes = [];
            let currentVolume = null;
            for (const line of String(stdout).split(/\r?\n/)) {
                const volumeMatch = /^\s*\\\\\?\\Volume\{([0-9a-fA-F-]+)\}\\\s*$/.exec(line);
                if (volumeMatch) {
                    currentVolume = {guid: volumeMatch[1], hasMountPoint: false};
                    volumes.push(currentVolume);
                } else if (currentVolume && /^\s+[A-Za-z]:\\/.test(line)) {
                    currentVolume.hasMountPoint = true;
                }
            }
            resolve(volumes.filter(volume => !volume.hasMountPoint).map(volume => volume.guid));
        });
    });
}

/**
 * The name and type of a directory entry for `readdir` with `withFileTypes`. The type comes from the directory
 * listing itself, so nothing else is read for the entry. Only for a symbolic link, we read what it points to, so
 * that a link to a directory can be used as a directory. A link whose target cannot be read is neither.
 * @param {string} dirPath
 * @param {fs.Dirent} dirent
 * @returns {Promise<{name: string, isFile: boolean, isDirectory: boolean, isSymbolicLink: boolean}>}
 */
function _getDirentType(dirPath, dirent) {
    const entryType = {
        name: dirent.name,
        isFile: dirent.isFile(),
        isDirectory: dirent.isDirectory(),
        isSymbolicLink: dirent.isSymbolicLink()
    };
    if (!entryType.isSymbolicLink) {
        return Promise.resolve(entryType);
    }
    return fsp.stat(path.join(dirPath, dirent.name))
        .then(targetStat => {
            entryType.isFile = targetStat.isFile();
            entryType.isDirectory = targetStat.isDirectory();
            return entryType;
        })
        .catch(() => entryType);
}

function registerFsIpcHandlers() {
    // Directory APIs
    ipcMain.handle('get-documents-dir', (event) => {
        assertTrusted(event);
        // Match Tauri's documentDir, which ends with a trailing slash.
        // Windows and macOS: ask the OS, as the Tauri app did. In Windows the Documents folder is a known
        // folder that can be moved (Eg. into OneDrive), so it is not always `<home>/Documents`.
        // Linux keeps `<home>/Documents`, which is what the Electron app has always used there.
        let documentsDir = path.join(os.homedir(), 'Documents');
        if (process.platform === 'win32' || process.platform === 'darwin') {
            try {
                documentsDir = app.getPath('documents');
            } catch (err) {
                console.error('Could not get the documents folder from the OS, using the default:', err);
            }
        }
        return documentsDir.endsWith(path.sep) ? documentsDir : documentsDir + path.sep;
    });

    ipcMain.handle('get-home-dir', (event) => {
        assertTrusted(event);
        // Match Tauri's homeDir which ends with a trailing slash
        const home = os.homedir();
        return home.endsWith(path.sep) ? home : home + path.sep;
    });

    ipcMain.handle('get-temp-dir', (event) => {
        assertTrusted(event);
        return os.tmpdir();
    });

    ipcMain.handle('get-app-data-dir', (event) => {
        assertTrusted(event);
        return getAppDataDir();
    });

    // Get Windows drive letters (returns null on non-Windows platforms)
    ipcMain.handle('get-windows-drives', async (event) => {
        assertTrusted(event);
        if (process.platform !== 'win32') {
            return null;
        }
        const drives = await _getWindowsDriveLetters();
        return drives.length > 0 ? drives : null;
    });

    ipcMain.handle('get-windows-volumes', async (event) => {
        assertTrusted(event);
        if (process.platform !== 'win32') {
            return [];
        }
        return _getWindowsVolumesWithoutMountPoints();
    });

    // Dialogs
    ipcMain.handle('show-open-dialog', async (event, options) => {
        assertTrusted(event);
        const win = BrowserWindow.fromWebContents(event.sender);
        const result = await dialog.showOpenDialog(win, options);
        return result.filePaths;
    });

    ipcMain.handle('show-save-dialog', async (event, options) => {
        assertTrusted(event);
        const win = BrowserWindow.fromWebContents(event.sender);
        const result = await dialog.showSaveDialog(win, options);
        return result.filePath;
    });

    // FS operations
    ipcMain.handle('fs-readdir', async (event, dirPath) => {
        assertTrusted(event);
        return fsResult(
            fsp.readdir(dirPath, { withFileTypes: true })
                .then(entries => Promise.all(entries.map(entry => _getDirentType(dirPath, entry))))
        );
    });

    ipcMain.handle('fs-stat', async (event, filePath) => {
        assertTrusted(event);
        return fsResult(
            fsp.stat(filePath).then(stats => ({
                isFile: stats.isFile(),
                isDirectory: stats.isDirectory(),
                isSymbolicLink: stats.isSymbolicLink(),
                size: stats.size,
                mode: stats.mode,
                ctimeMs: stats.ctimeMs,
                atimeMs: stats.atimeMs,
                mtimeMs: stats.mtimeMs,
                nlink: stats.nlink,
                dev: stats.dev
            }))
        );
    });

    ipcMain.handle('fs-mkdir', (event, dirPath, options) => {
        assertTrusted(event);
        return fsResult(fsp.mkdir(dirPath, options));
    });
    ipcMain.handle('fs-unlink', (event, filePath) => {
        assertTrusted(event);
        return fsResult(fsp.unlink(filePath));
    });
    ipcMain.handle('fs-rmdir', (event, dirPath, options) => {
        assertTrusted(event);
        return fsResult(fsp.rm(dirPath, options));
    });
    ipcMain.handle('fs-rename', (event, oldPath, newPath) => {
        assertTrusted(event);
        return fsResult(fsp.rename(oldPath, newPath));
    });
    ipcMain.handle('fs-read-file', (event, filePath) => {
        assertTrusted(event);
        return fsResult(fsp.readFile(filePath));
    });
    ipcMain.handle('fs-write-file', (event, filePath, data) => {
        assertTrusted(event);
        return fsResult(fsp.writeFile(filePath, Buffer.from(data)));
    });
}

module.exports = {
    registerFsIpcHandlers,
    getAppDataDir
};
