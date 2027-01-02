const { app, BrowserWindow, protocol, Menu, ipcMain, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// Suppress Electron's noisy "Failed to load URL" stderr messages for subframe load failures
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, encoding, callback) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString();
    if (str.includes('electron: Failed to load URL:')) {
        return true; // Suppress this message
    }
    return originalStderrWrite(chunk, encoding, callback);
};

const { registerAppIpcHandlers, terminateAllProcesses, filterCliArgs, handleMacOpenFile, getStartupFlags,
    takeStartupOpenPaths } = require('./main-app-ipc');
const { registerFsIpcHandlers, getAppDataDir } = require('./main-fs-ipc');
const {
    registerCredIpcHandlers, portTauriCredentials, hasPendingKeychainCalls, waitForPendingKeychainCalls
} = require('./main-cred-ipc');
const { registerWindowIpcHandlers, setOnAllWindowsClosed } = require('./main-window-ipc');
const { assertTrusted } = require('./ipc-security');
const { getWindowOptions, trackWindowState } = require('./window-state');
const projectTabs = require('./project-tabs');
const tabSession = require('./tab-session');
const appUpdater = require('./app-updater');
const { gaMetricsURL, version, productName } = require('./config');

// Windows: Chromium marks a window that is covered by other windows (or shown on a locked or disconnected
// display) as hidden and stops rendering it. Linux has no such detection, and the WebView2 based Tauri app did
// not do this. A covered Phoenix window must keep its live preview, timers and tests running, so turn it off.
if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

// Handle --version / -v flag before any Electron initialization
if (process.argv.includes('-v') || process.argv.includes('--version')) {
    console.log(`${version}`);
    process.exit(0);
}

// Register custom schemes as privileged (must be done before app ready)
// This enables standard web features: fetch, localStorage, cookies, etc.
protocol.registerSchemesAsPrivileged([
    {
        scheme: 'phtauri',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true
        }
    },
    {
        // asset:// serves static files (extensions, themes, user assets) from appLocalData/assets/.
        // Needs standard+secure+corsEnabled so the phtauri:// app origin can XHR/fetch these files
        // (RequireJS text plugin, $.getJSON for requirejs-config.json/keymap.json/snippets.json, etc.).
        // Without these privileges Chromium blocks cross-origin requests to asset:// with a CORS error.
        // This matches Tauri's wry asset protocol, which is also CORS-enabled.
        scheme: 'asset',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true
        }
    }
]);

// Request single instance lock - only one instance of the app should run at a time
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    // Another instance is running, quit this one immediately
    app.quit();
    // Return value is ignored but this stops further module execution
    return;
}

const PHNODE_BIN_NAME = process.platform === 'win32' ? 'phnode.exe' : 'phnode';

function getPhNodePath() {
    if (!app.isPackaged) {
        return path.resolve(__dirname, 'bin', PHNODE_BIN_NAME);
    }
    // extraResources places files directly in resources/
    return path.join(process.resourcesPath, 'bin', PHNODE_BIN_NAME);
}

function getSrcNodePath() {
    if (!app.isPackaged) {
        // Dev: use phoenix repo's src-node
        return path.resolve(__dirname, '..', '..', 'phoenix', 'src-node');
    }
    // extraResources places files directly in resources/
    return path.join(process.resourcesPath, 'src-node');
}

// In-memory key-value store shared across all windows (mirrors Tauri's put_item/get_all_items)
// Used for multi-window storage synchronization - ONLY for use by storage.js
const sharedStorageMap = new Map();

// Hidden metrics window for Google Analytics
let metricsWindow = null;

async function createMetricsWindow() {
    metricsWindow = new BrowserWindow({
        show: false,
        width: 400,
        height: 300,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });
    metricsWindow.loadURL(gaMetricsURL);
    // uncomment line below if you want to open dev tools at app start
    // metricsWindow.webContents.openDevTools();
}

/**
 * Windows and Linux have no native menu bar, Phoenix draws its own menus in the page.
 * macOS always has an application menu. Without the Edit menu roles, cut/copy/paste/select all key
 * shortcuts do not reach the page, and without the app and Window menus, hide/minimize shortcuts do not work.
 * So in macOS we keep a minimal native menu. The View menu is left out on purpose, its reload and devtools
 * shortcuts clash with Phoenix shortcuts.
 */
function setupApplicationMenu() {
    if (process.platform !== 'darwin') {
        Menu.setApplicationMenu(null);
        return;
    }
    const template = [
        {
            label: productName,
            submenu: [
                { role: 'about' },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                {
                    // Not the quit role: that would quit without asking the windows. Closing the windows
                    // lets each Phoenix window run its close handler (unsaved changes prompt), and the app
                    // quits when the last window is closed.
                    label: `Quit ${productName}`,
                    accelerator: 'Command+Q',
                    click: () => {
                        BrowserWindow.getAllWindows().forEach(win => {
                            if (!win.isDestroyed() && win !== metricsWindow) {
                                win.close();
                            }
                        });
                    }
                }
            ]
        },
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'pasteAndMatchStyle' },
                { role: 'delete' },
                { role: 'selectAll' }
            ]
        },
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                { role: 'togglefullscreen' },
                { type: 'separator' },
                { role: 'front' }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// The port normally takes a second or two, once. In macOS it can wait on a keychain prompt, the app should
// not sit without a window for that long, so after this time the window opens and the port carries on.
const CRED_PORT_MAX_WAIT_MS = 8000;

/**
 * Windows and macOS: ports the credentials of the Tauri app before the first window reads them, so a user
 * coming from the Tauri app starts logged in. Tried only once ever, see tauri-cred-port.js.
 */
async function portTauriCredentialsBeforeFirstWindow(appDataDir) {
    let timer;
    try {
        const port = portTauriCredentials(appDataDir).catch(err => {
            console.error('Tauri credential port failed:', err);
        });
        const timeout = new Promise(resolve => {
            timer = setTimeout(resolve, CRED_PORT_MAX_WAIT_MS);
        });
        await Promise.race([port, timeout]);
    } catch (err) {
        console.error('Tauri credential port failed:', err);
    } finally {
        clearTimeout(timer);
    }
}

async function createWindow() {
    // The app window holds project tabs (see project-tabs.js). Phoenix loads in its first tab with the label
    // 'main' (mirrors Tauri's window labeling). The window opens with the restored size and position.
    // With a session of the last run, its windows and tabs are opened again.
    const { host, restored } = await projectTabs.createFirstWindow(getWindowOptions(), { flags: getStartupFlags() });
    // Track window state for persistence
    trackWindowState(host.win);
    if (restored) {
        // What the app was started with goes where a request to open it goes while the app runs: a folder to
        // its tab or a new one, a file to the tab of its project or the active one.
        const openPaths = takeStartupOpenPaths();
        if (openPaths.length) {
            projectTabs.handleOpenRequest(openPaths, { args: [process.execPath, ...openPaths], cwd: '' })
                .catch(err => console.error('Could not open what the app was started with', err));
        }
    }
}

// The app is asked to quit (Cmd+Q, the dock menu, a log out): the session is kept as it is before the windows
// close one after the other.
app.on('before-quit', () => projectTabs.keepSessionAsItIs());

let isShuttingDown = false;
let pendingExitCode = 0;
let isForcingExit = false;
// At quit, a keychain call that is out gets this long, counted from when it was started, to return. A normal
// call takes milliseconds, so one that is older is held by a keychain prompt and the exit is forced.
const KEYCHAIN_CALL_MAX_WAIT_MS = 10000;

/**
 * Ends the app while a keychain call has not returned.
 *
 * macOS holds a keychain read for as long as its permission prompt is on screen. It asks when the entry
 * was saved by an app with another signature, Eg. a development build. The call sits in a worker thread of
 * Node, and Node waits for that thread when the app exits: app.exit() and process.exit() close the windows
 * and then never return, and the app stays in the dock without a window. Only a kill ends the process.
 * So we do what the normal exit does first (stop our processes, close the windows, write the web storage
 * to disk) and then kill ourselves. The exit code is lost, the process ends with the signal.
 */
async function exitWithPendingKeychainCall() {
    if (isForcingExit) {
        return;
    }
    isForcingExit = true;
    console.warn('A keychain call has not returned (a keychain prompt may be waiting), forcing the exit.');
    try {
        await terminateAllProcesses();
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
                win.destroy();
            }
        }
        session.defaultSession.flushStorageData();
        await session.defaultSession.cookies.flushStore();
        // flushStorageData only starts the write
        await new Promise(resolve => setTimeout(resolve, 500));
    } catch (err) {
        console.error('Error before the forced exit:', err);
    }
    process.kill(process.pid, 'SIGKILL');
}

async function gracefulShutdown(exitCode = 0) {
    // If non-zero exit code, always update (failure takes precedence)
    if (exitCode !== 0) {
        pendingExitCode = exitCode;
    }
    if (isShuttingDown) {
        return; // Already shutting down
    }
    isShuttingDown = true;
    // the app ends by a quit: the next start opens the session without asking
    tabSession.markRunning(false);
    console.log('Initiating graceful shutdown...');
    try {
        await terminateAllProcesses();
        if (!(await waitForPendingKeychainCalls(KEYCHAIN_CALL_MAX_WAIT_MS))) {
            await exitWithPendingKeychainCall();
            return;
        }
        // a view that is left over keeps the app from ending
        projectTabs.removeProblemViews();
        app.exit(pendingExitCode);
    } catch (err) {
        console.error('Error during shutdown:', err);
        app.exit(pendingExitCode || 1);
    }
}

// Register all IPC handlers
registerAppIpcHandlers();
registerFsIpcHandlers();
registerCredIpcHandlers();
registerWindowIpcHandlers();
projectTabs.registerStripIpcHandlers();
appUpdater.registerIpcHandlers();

// Quit when all registered Phoenix windows are closed (the metrics window and the updater page don't count).
// The shell is the one to know that the app is about to quit, so this is where a scheduled app update is
// installed: the updater page does it and the app ends when it is done.
setOnAllWindowsClosed(() => {
    appUpdater.installAtQuit()
        .catch(err => console.error('Error installing the update at quit:', err))
        .then(() => gracefulShutdown(0));
});

/**
 * IPC handlers for electronAPI
 * Preload location: contextBridge.exposeInMainWorld('electronAPI', { ... })
 */

// Set zoom factor on the webview (mirrors Tauri's zoom_window)
ipcMain.handle('zoom-window', (event, scaleFactor) => {
    assertTrusted(event);
    event.sender.setZoomFactor(scaleFactor);
    // the tab strip follows the zoom of the active tab
    const tab = projectTabs.tabOf(event.sender);
    if (tab) {
        projectTabs.setTabZoom(tab, scaleFactor);
    }
});

// In-memory storage for multi-window sync (mirrors Tauri's put_item/get_all_items)
ipcMain.handle('put-item', (event, key, value) => {
    assertTrusted(event);
    sharedStorageMap.set(key, value);
});

ipcMain.handle('get-all-items', (event) => {
    assertTrusted(event);
    return Object.fromEntries(sharedStorageMap);
});

// Toggle DevTools
ipcMain.handle('toggle-dev-tools', (event) => {
    assertTrusted(event);
    event.sender.toggleDevTools();
});

// Get path to phnode binary
ipcMain.handle('get-phnode-path', (event) => {
    assertTrusted(event);
    const phNodePath = getPhNodePath();
    if (!fs.existsSync(phNodePath)) {
        throw new Error(`phnode binary does not exist: ${phNodePath}`);
    }
    return phNodePath;
});

// Get path to src-node
ipcMain.handle('get-src-node-path', (event) => {
    assertTrusted(event);
    const srcNodePath = getSrcNodePath();
    if (!fs.existsSync(srcNodePath)) {
        throw new Error(`src-node path does not exist: ${srcNodePath}`);
    }
    return srcNodePath;
});

// Health metrics forwarding to hidden metrics window (no assertTrusted needed - metrics come from Phoenix windows)
ipcMain.on('send-health-metric', (event, payload) => {
    if (metricsWindow && !metricsWindow.isDestroyed()) {
        metricsWindow.webContents.send('health-metric', payload);
    }
});

/**
 * App updater IPC handlers
 * These provide low-level APIs for the update-electron.js extension in Phoenix
 */

// Get app version from config
ipcMain.handle('get-app-version', (event) => {
    assertTrusted(event);
    return version;
});

// Check if app is packaged (production build)
ipcMain.handle('is-packaged', (event) => {
    assertTrusted(event);
    return app.isPackaged;
});

// Path to the running Electron binary. On Linux AppImages this is the
// FUSE-mounted binary (/tmp/.mount_*/...), not the .AppImage file —
// use 'get-installed-app-path' if you need the user-visible install path.
ipcMain.handle('get-executable-path', (event) => {
    assertTrusted(event);
    return process.execPath;
});

// Path of the installed app, or null if not running from an installed build.
// - Linux AppImage: process.env.APPIMAGE (set by AppRun to the .AppImage path)
// - Other / dev / unpacked: null (auto-update not supported yet)
ipcMain.handle('get-installed-app-path', (event) => {
    assertTrusted(event);
    if (!app.isPackaged) {
        return null;
    }
    if (process.platform === 'linux') {
        return process.env.APPIMAGE || null;
    }
    return null;
});

// Kept for a Phoenix from before the updater page (app-updater.js): its updater, which ran in every window,
// shared this flag between windows. Nothing else uses it. Remove once no supported Phoenix calls it.
let updateScheduledByOldPhoenix = false;
ipcMain.handle('set-update-scheduled', (event, scheduled) => {
    assertTrusted(event);
    updateScheduledByOldPhoenix = scheduled;
});
ipcMain.handle('get-update-scheduled', (event) => {
    assertTrusted(event);
    return updateScheduledByOldPhoenix;
});

// Handle quit request from renderer
app.on('quit-requested', (exitCode) => {
    gracefulShutdown(exitCode);
});

function sendSingleInstanceEventToWindows(payload) {
    BrowserWindow.getAllWindows().forEach(win => {
        // the page of a project window is its tab strip, Phoenix is in its tabs
        if (!win.isDestroyed() && !projectTabs.isHostWindow(win)) {
            win.webContents.send('single-instance', payload);
        }
    });
    // For the project tabs the shell decides where each file and folder opens, see handleOpenRequest.
    const args = (payload && payload.args) || [];
    const openPaths = args.slice(1).filter(arg => typeof arg === 'string' && arg && !arg.startsWith('-'))
        .map(arg => path.resolve((payload && payload.cwd) || process.cwd(), arg));
    projectTabs.handleOpenRequest(openPaths, payload)
        .catch(err => console.error('Could not handle the request to open', err));
}

// macOS: Finder "Open With", a double click on a file of ours, or a file dropped on the dock icon.
// The event can come before the app is ready, so this is registered here and not in whenReady.
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    handleMacOpenFile(filePath, sendSingleInstanceEventToWindows);
});

// Handle second instance attempts - forward args to existing windows
app.on('second-instance', (event, commandLine, workingDirectory) => {
    // Forward to all windows via IPC
    // Window focusing is handled by the renderer's singleInstanceHandler
    // Filter out internal electron args (executable and main.js script)
    const filteredArgs = filterCliArgs(commandLine);
    sendSingleInstanceEventToWindows({
        args: filteredArgs,
        cwd: workingDirectory
    });
});

app.whenReady().then(async () => {
    setupApplicationMenu();

    // Register phtauri:// protocol for serving Phoenix files
    // In dev: serves from ../phoenix/ (URL includes /src/ prefix from config.json)
    // In packaged: serves from resources/phoenix-dist (URL has no /src/ prefix)
    const phoenixBasePath = app.isPackaged
        ? path.join(process.resourcesPath, 'phoenix-dist')
        : path.resolve(__dirname, '..', '..', 'phoenix');

    protocol.handle('phtauri', (request) => {
        try {
            const url = new URL(request.url);
            let requestedPath = decodeURIComponent(url.pathname);

            // Serve index.html for directory requests
            if (requestedPath.endsWith('/')) {
                requestedPath += 'index.html';
            }

            const filePath = path.join(phoenixBasePath, requestedPath);
            const normalizedFilePath = path.normalize(filePath);

            // Security: Ensure path is under phoenix base (prevent directory traversal)
            if (!normalizedFilePath.startsWith(phoenixBasePath)) {
                console.error('phtauri access denied - path not under phoenix base:', requestedPath);
                return new Response('Access denied', { status: 403 });
            }

            return net.fetch(pathToFileURL(normalizedFilePath).href);
        } catch (err) {
            console.error('phtauri protocol error:', err);
            return new Response('Not found', { status: 404 });
        }
    });

    // Register asset:// protocol for serving local files from appLocalData/assets/
    const appDataDir = getAppDataDir();
    const assetsDir = path.join(appDataDir, 'assets');

    protocol.handle('asset', async (request) => {
        try {
            const url = new URL(request.url);
            // Decode the path from URL encoding
            let requestedPath = decodeURIComponent(url.pathname);
            // On Windows, URL pathname has extra leading / before drive letter (e.g., /C:/...)
            if (/^\/[A-Z]:/i.test(requestedPath)) {
                requestedPath = requestedPath.substring(1);
            }
            const normalizedRequested = path.normalize(requestedPath);
            const normalizedAssetsDir = path.normalize(assetsDir);

            // Security: Ensure path is under assets directory (prevent directory traversal)
            if (!normalizedRequested.startsWith(normalizedAssetsDir)) {
                console.error('Asset access denied - path not under assets dir:', requestedPath);
                return new Response('Access denied', { status: 403, headers: { 'Access-Control-Allow-Origin': '*' } });
            }

            const response = await net.fetch(pathToFileURL(normalizedRequested).href);
            // Mirror Tauri's wry asset protocol: allow the phtauri:// app origin to XHR/fetch these files.
            const headers = new Headers(response.headers);
            headers.set('Access-Control-Allow-Origin', '*');
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        } catch (err) {
            console.error('Asset protocol error:', err);
            return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
        }
    });

    await portTauriCredentialsBeforeFirstWindow(appDataDir);
    await createMetricsWindow();
    await createWindow();
    appUpdater.start();
});

app.on('window-all-closed', () => {
    gracefulShutdown(0);
});

// A quit that Electron runs by itself (Cmd+Q, the dock menu, a log out) ends the app once the windows are
// closed, without coming through gracefulShutdown's exit. It must not reach the normal exit either while a
// keychain call is out: hold the quit, give the call its time to return, then exit or force the exit.
app.on('will-quit', (event) => {
    tabSession.markRunning(false);
    if (!hasPendingKeychainCalls()) {
        return;
    }
    event.preventDefault();
    waitForPendingKeychainCalls(KEYCHAIN_CALL_MAX_WAIT_MS).then((allReturned) => {
        if (allReturned) {
            app.exit(pendingExitCode);
            return;
        }
        return exitWithPendingKeychainCall();
    }).catch((err) => {
        console.error('Error while waiting for keychain calls at quit:', err);
        app.exit(pendingExitCode || 1);
    });
});

// macOS: When dock icon is clicked and no windows are open, create a new window.
// Currently this won't fire because window-all-closed quits the app. If macOS support
// is added and we want apps to stay running with no windows, change window-all-closed
// to not quit on macOS (process.platform !== 'darwin').
app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});

// Handle process termination signals (exit 128+signal per Unix convention)
process.on('SIGINT', () => gracefulShutdown(130));   // 128 + 2
process.on('SIGTERM', () => gracefulShutdown(143));  // 128 + 15
