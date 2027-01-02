/**
 * The session of the project tabs: which folders are open in the tabs of which window. The shell writes it
 * while the app runs and opens the same windows and tabs at the next start (see project-tabs.js).
 *
 * The file, tab-session.json in the app data folder:
 *   { version: 1, running, reopen, defaultProject,
 *     windows: [{ bounds: { x, y, width, height }, isMaximized, active, tabs: [folder, ...] }] }
 * active is the position of the active tab in tabs. The window the user used last comes first.
 * running is true while the app runs: a start that finds it true follows a run that did not end by a quit.
 * reopen is the setting of the user (reopenLastTabsAndWindows in Phoenix, which sends it to the shell).
 */

const fs = require('fs');
const path = require('path');
const { getAppDataDir } = require('./main-fs-ipc');

const SESSION_FILE = 'tab-session.json';
const SESSION_COPY_FILE = 'tab-session.last.json';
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

// What the file holds beside the windows: if the app is running (a start that finds this set knows that the
// last run ended without a quit), and if the user wants the session opened again at all.
let isRunning = false;
let reopenWanted = true;
let lastWindows = [];
let defaultProject = null;

function write() {
    try {
        const filePath = sessionFilePath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tempPath = `${filePath}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify({ version: SESSION_VERSION, running: isRunning,
            reopen: reopenWanted, defaultProject, windows: lastWindows }, null, 2));
        fs.renameSync(tempPath, filePath);
    } catch (err) {
        console.warn('Could not save the session of the project tabs:', err.message);
    }
}

/**
 * Writes the session. It is written to a temporary file that then takes the place of the old one, so a start
 * that is killed does not leave half a file.
 * @param {{windows: Object[]}} session
 */
function save(session) {
    lastWindows = session.windows;
    write();
}

/**
 * Marks the app as running, or as ended by a quit. A run that ends any other way (a crash, a kill, a power
 * cut) leaves the mark, and the next start sees it.
 * @param {boolean} running
 */
function markRunning(running) {
    if (isRunning !== running) {
        isRunning = running;
        write();
    }
}

/**
 * @param {boolean} wanted false: the next start opens one window as a first start does. The session is
 *     still kept, so that the setting can be turned on again.
 */
function setReopenWanted(wanted) {
    if (reopenWanted !== !!wanted) {
        reopenWanted = !!wanted;
        write();
    }
}

/**
 * @param {string|null} folder the default project of Phoenix. A start that does not open the session again
 *     opens this one, and not the project Phoenix had open last.
 */
function setDefaultProject(folder) {
    const value = (typeof folder === 'string' && path.isAbsolute(folder)) ? folder : null;
    if (defaultProject !== value) {
        defaultProject = value;
        write();
    }
}

/** Keeps the session as it is on disk beside the file, for a start that does not open it again. */
function keepCopy() {
    try {
        fs.copyFileSync(sessionFilePath(), path.join(getAppDataDir(), SESSION_COPY_FILE));
    } catch (err) {
        console.warn('Could not keep a copy of the session of the project tabs:', err.message);
    }
}

/**
 * Reads what the last run left.
 * @return {{session: ({windows: Object[]}|null), endedUnexpectedly: boolean, reopenWanted: boolean,
 *     defaultProject: (string|null)}} session is null if there is nothing to open again
 */
function load() {
    let saved = null;
    try {
        saved = JSON.parse(fs.readFileSync(sessionFilePath(), 'utf8'));
    } catch (err) {
        // no session yet
    }
    const valid = !!saved && saved.version === SESSION_VERSION && Array.isArray(saved.windows);
    if (valid) {
        reopenWanted = saved.reopen !== false;
        lastWindows = saved.windows;
        defaultProject = (typeof saved.defaultProject === 'string' && saved.defaultProject) || null;
    }
    // as the last run wrote it, like the folders of the tabs
    const defaultOfLastRun = valid && typeof saved.defaultProject === 'string' ? saved.defaultProject : null;
    return { session: valid ? windowsToOpen(saved) : null, endedUnexpectedly: valid && saved.running === true,
        reopenWanted, defaultProject: defaultOfLastRun && isFolder(defaultOfLastRun) ? defaultOfLastRun : null };
}

/**
 * Folders that are gone are left out, and a folder is kept once only: a project is open in one tab at most.
 * A window without a tab left is left out.
 * @return {{windows: Object[]}|null} null if there is nothing to open again
 */
function windowsToOpen(saved) {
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

module.exports = { save, load, markRunning, setReopenWanted, setDefaultProject, keepCopy, sessionFilePath };
