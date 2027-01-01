/**
 * The app updater, as the shell sees it.
 *
 * All of the update logic is in a page of Phoenix that is not the editor: desktop-updater.html (see
 * src/desktop-updater/updater.js in the phoenix repository). The shell loads that page once, hidden, when the
 * app starts and keeps it for as long as the app runs. It checks for updates, downloads and installs them on
 * its own. No project tab takes part, so tabs have nothing to coordinate.
 *
 * What the shell does for the page:
 * - It shows the state the page reports as a chip at the right end of the tab strip of every window. A click
 *   on the chip shows the page in that window, as a tab of its own that is not a project tab. Closing that tab
 *   (or picking a project tab) hides the page again. The page keeps running either way.
 * - It passes the commands of the editor on to the page (Help > Check for Updates).
 * - At quit it asks the page to install a scheduled update and waits for it. The last window stays open with
 *   only the updater page until the install is done, so that the user sees that something is going on.
 */
const { app, WebContentsView, ipcMain } = require('electron');
const path = require('path');
const { phoenixLoadURL } = require('./config');
const { updateTrustStatus, cleanupTrust, assertTrusted } = require('./ipc-security');
const shellStrings = require('./shell-strings');

// the page background of the dark theme of Phoenix, until the page has drawn itself
const PAGE_BG = '#2c2c2c';
// The install at quit has no time limit of its own (macOS unpacks and replaces the app, which takes a while).
// This only keeps a page that never answers from holding the quit for ever.
const INSTALL_AT_QUIT_MAX_WAIT_MS = 10 * 60 * 1000;
// "Restart and update now" closes the windows. If the user then cancels in an unsaved changes prompt and
// quits much later, that quit is an ordinary one and must not start the app again.
const RESTART_REQUEST_VALID_MS = 2 * 60 * 1000;
// the commands a Phoenix instance may send to the updater page
const COMMANDS_OF_THE_EDITOR = ['check', 'settings', 'updated'];

let view = null;
let pageReady = false;
// commands that came before the page was ready
let queuedCommands = [];
/** The state the page reported last. */
let state = { status: 'idle', chipText: '', tabTitle: '', percent: 0, installPending: false };
/** @type {Object|null} the project window (a Host of project-tabs.js) that shows the page */
let shownIn = null;
let restartRequestedAt = 0;
let quitInstallDone = null;

// required late: project-tabs.js requires this module too
function projectTabs() {
    return require('./project-tabs');
}

function isTestMode() {
    return process.env.PHOENIX_UPDATER_TEST === '1';
}

function updaterUrl() {
    const url = new URL('desktop-updater.html', phoenixLoadURL);
    const locale = shellStrings.getLocale();
    if (locale) {
        url.searchParams.set('locale', locale);
    }
    if (isTestMode()) {
        url.searchParams.set('updaterTest', 'true');
    }
    return url.href;
}

function isAlive() {
    return !!view && !view.webContents.isDestroyed();
}

function isUpdaterPage(webContents) {
    return isAlive() && view.webContents === webContents;
}

function sendCommand(command, data) {
    if (!isAlive()) {
        return;
    }
    if (!pageReady) {
        queuedCommands.push([command, data]);
        return;
    }
    view.webContents.send('updater-command', command, data);
}

function refreshStrips() {
    projectTabs().refreshAllStrips();
}

/** What the tab strip of a project window draws for the updater. */
function stripState(host) {
    const open = shownIn === host;
    return {
        // the chip is there while the page has something to tell, and while the page is shown
        visible: open || !!state.chipText,
        open,
        status: state.status,
        text: open ? (state.tabTitle || state.chipText) : state.chipText,
        percent: state.percent || 0
    };
}

function isShownIn(host) {
    return shownIn === host;
}

/** Sizes the page to the area below the tab strip. Called by the layout of the project window. */
function setBounds(host, bounds) {
    if (shownIn === host && isAlive()) {
        view.setBounds(bounds);
    }
}

/**
 * Shows the updater page in a project window, in front of its project tabs.
 * @param {Object} [host] default: the window the user used last
 */
function show(host) {
    host = host || projectTabs().getLastFocusedHost();
    if (!isAlive() || !host || host.win.isDestroyed()) {
        return;
    }
    if (shownIn && shownIn !== host) {
        hide();
    }
    const wasShown = shownIn === host;
    shownIn = host;
    // added last, so it is above the tabs
    host.win.contentView.addChildView(view);
    view.setVisible(true);
    projectTabs().layout(host);
    if (!wasShown) {
        sendCommand('shown');
    }
    if (host.win.isFocused()) {
        view.webContents.focus();
    }
    refreshStrips();
}

/** Takes the updater page off the window that shows it. The page keeps running. */
function hide() {
    const host = shownIn;
    if (!host) {
        return;
    }
    shownIn = null;
    if (isAlive()) {
        if (!host.win.isDestroyed()) {
            host.win.contentView.removeChildView(view);
        }
        sendCommand('hidden');
    }
    if (!host.win.isDestroyed()) {
        if (host.active && !host.active.destroyed && host.win.isFocused()) {
            host.active.webContents.focus();
        }
        refreshStrips();
    }
}

/** To be called before a project window goes away: the page must not go with it. */
function detachFrom(host) {
    if (shownIn === host) {
        hide();
    }
}

/**
 * The last project tab of a window is gone. true if the window has to stay: it is the last window of the app
 * and an update is waiting, so it shows the updater page while the update is installed.
 * @param {Object} host
 * @param {boolean} isLastWindowOfApp nothing else is open: no other tab, window or extension window
 */
function holdWindowForInstall(host, isLastWindowOfApp) {
    if (!isLastWindowOfApp || !isAlive() || !pageReady || !state.installPending || host.win.isDestroyed()) {
        return false;
    }
    show(host);
    return true;
}

/**
 * The app is quitting: every window that counts is closed. Asks the page to install a scheduled update and
 * waits for it. Never rejects.
 * @returns {Promise<void>}
 */
function installAtQuit() {
    if (!isAlive() || !pageReady || !state.installPending) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        let finished = false;
        const done = (result) => {
            if (finished) {
                return;
            }
            finished = true;
            quitInstallDone = null;
            clearTimeout(timer);
            const restart = !!(result && result.installed) && restartRequestedAt &&
                (Date.now() - restartRequestedAt) < RESTART_REQUEST_VALID_MS;
            // macOS: the new app is in the place of the old one. Windows: the installer starts the app when it
            // is done. Linux: the installer runs in a terminal, the user starts the app.
            if (restart && process.platform === 'darwin') {
                app.relaunch();
            }
            resolve();
        };
        const timer = setTimeout(() => {
            console.error('The updater page did not answer at quit, quitting without it.');
            done();
        }, INSTALL_AT_QUIT_MAX_WAIT_MS);
        quitInstallDone = done;
        view.webContents.once('destroyed', () => done());
        view.webContents.once('render-process-gone', () => done());
        console.log('Asking the updater page to install the update before the app quits');
        view.webContents.send('updater-command', 'install-at-quit');
    });
}

/** Loads the updater page, hidden. Called once, when the first window is there. */
function start() {
    if (view) {
        return;
    }
    view = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            // it works while it is not on screen
            backgroundThrottling: false
        }
    });
    view.setBackgroundColor(PAGE_BG);
    const webContents = view.webContents;
    const webContentsId = webContents.id;
    webContents.on('did-navigate', () => updateTrustStatus(webContents));
    // the page never leaves its url and never opens windows: links go to the browser from the page itself
    webContents.on('will-navigate', event => event.preventDefault());
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    webContents.once('destroyed', () => {
        cleanupTrust(webContentsId);
        pageReady = false;
    });
    webContents.on('render-process-gone', (event, details) => {
        console.error(`The updater page is gone: ${details && details.reason}`);
        pageReady = false;
        state = { status: 'idle', chipText: '', tabTitle: '', percent: 0, installPending: false };
        hide();
        refreshStrips();
    });
    webContents.loadURL(updaterUrl()).catch(err => {
        // a Phoenix from before the updater page does not have it: it updates by itself, as it did
        console.error('The updater page could not be loaded:', err && err.message);
    });
}

function registerIpcHandlers() {
    // ---- from a Phoenix instance ----
    ipcMain.handle('updater-command', (event, command, data) => {
        assertTrusted(event);
        if (!COMMANDS_OF_THE_EDITOR.includes(command)) {
            return;
        }
        if (command === 'check') {
            // the answer is shown in the window that asked
            const tab = projectTabs().tabOf(event.sender);
            show(tab ? tab.host : undefined);
        }
        sendCommand(command, data);
    });

    // ---- from the updater page only ----
    const fromUpdaterPage = (event) => {
        assertTrusted(event);
        return isUpdaterPage(event.sender);
    };
    ipcMain.handle('updater-ready', (event) => {
        if (!fromUpdaterPage(event)) {
            return;
        }
        pageReady = true;
        const commands = queuedCommands;
        queuedCommands = [];
        for (const [command, data] of commands) {
            sendCommand(command, data);
        }
        if (shownIn) {
            sendCommand('shown');
        }
    });
    ipcMain.handle('updater-set-state', (event, newState) => {
        if (!fromUpdaterPage(event) || !newState) {
            return;
        }
        state = {
            status: String(newState.status || 'idle'),
            chipText: String(newState.chipText || ''),
            tabTitle: String(newState.tabTitle || ''),
            percent: Math.max(0, Math.min(100, Number(newState.percent) || 0)),
            installPending: !!newState.installPending
        };
        refreshStrips();
    });
    ipcMain.handle('updater-show', (event) => {
        if (fromUpdaterPage(event)) {
            show(shownIn || undefined);
        }
    });
    ipcMain.handle('updater-hide', (event) => {
        if (fromUpdaterPage(event)) {
            hide();
        }
    });
    ipcMain.handle('updater-quit-done', (event, result) => {
        if (fromUpdaterPage(event) && quitInstallDone) {
            quitInstallDone(result);
        }
    });
    // "Restart and update now": the windows close as on File > Quit (each tab still asks about its unsaved
    // changes), the update is installed when the last one is gone, and the app starts again.
    ipcMain.handle('updater-restart-now', (event) => {
        if (!fromUpdaterPage(event)) {
            return;
        }
        restartRequestedAt = Date.now();
        projectTabs().closeAllWindows();
    });
}

module.exports = {
    start,
    registerIpcHandlers,
    stripState,
    isShownIn,
    setBounds,
    show,
    hide,
    detachFrom,
    holdWindowForInstall,
    installAtQuit,
    // for the scripted checks in test-tabs
    getView: () => view,
    getState: () => state
};
