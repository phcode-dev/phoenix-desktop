/**
 * The session of the project tabs: which folders are open in the tabs of which window. The shell writes it
 * while the app runs and opens the same windows and tabs at the next start (see project-tabs.js).
 *
 * The file, tab-session.json in the app data folder:
 *   { version: 1, windows: [{ bounds: { x, y, width, height }, isMaximized, active, tabs: [folder, ...] }] }
 * active is the position of the active tab in tabs. The window the user used last comes first.
 */

const fs = require('fs');
const path = require('path');
const { getAppDataDir } = require('./main-fs-ipc');

const SESSION_FILE = 'tab-session.json';
const SESSION_VERSION = 1;

function sessionFilePath() {
    return path.join(getAppDataDir(), SESSION_FILE);
}

function isFolder(fullPath) {
    try {
        return fs.statSync(fullPath).isDirectory();
    } catch (err) {
        return false;
    }
}

function pathKey(fullPath) {
    const resolved = path.resolve(fullPath);
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/**
 * Writes the session. The file is written beside its place and moved there, so that a crash while it is
 * written does not leave half a file.
 * @param {{windows: Object[]}} session
 */
function save(session) {
    try {
        const filePath = sessionFilePath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tempPath = `${filePath}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify({ version: SESSION_VERSION, windows: session.windows }, null, 2));
        fs.renameSync(tempPath, filePath);
    } catch (err) {
        console.warn('Could not save the session of the project tabs:', err.message);
    }
}

/**
 * Reads the session of the last run. Folders that are gone are left out, and a folder is kept once only: a
 * project is open in one tab at most. A window without a tab left is left out.
 * @return {{windows: Object[]}|null} null if there is nothing to open again
 */
function load() {
    let saved;
    try {
        saved = JSON.parse(fs.readFileSync(sessionFilePath(), 'utf8'));
    } catch (err) {
        return null;
    }
    if (!saved || saved.version !== SESSION_VERSION || !Array.isArray(saved.windows)) {
        return null;
    }
    const seen = new Set();
    const windows = [];
    for (const savedWindow of saved.windows) {
        if (!savedWindow || !Array.isArray(savedWindow.tabs)) {
            continue;
        }
        const tabs = [];
        let active = 0;
        savedWindow.tabs.forEach((folder, index) => {
            if (typeof folder !== 'string' || !folder || seen.has(pathKey(folder)) || !isFolder(folder)) {
                return;
            }
            seen.add(pathKey(folder));
            if (index === savedWindow.active) {
                active = tabs.length;
            }
            tabs.push(folder);
        });
        if (!tabs.length) {
            continue;
        }
        const bounds = savedWindow.bounds;
        const hasBounds = !!bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]));
        windows.push({
            bounds: hasBounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : null,
            isMaximized: !!savedWindow.isMaximized,
            active,
            tabs
        });
    }
    return windows.length ? { windows } : null;
}

module.exports = { save, load, sessionFilePath };
