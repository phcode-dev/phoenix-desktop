const { ipcMain, BrowserWindow, shell, clipboard } = require('electron');
const path = require('path');
const { cleanupWindowTrust, clearTrustOnNavigation } = require('./main-cred-ipc');
const { isTrustedOrigin, updateTrustStatus, cleanupTrust, assertTrusted } = require('./ipc-security');
const { DEFAULTS, trackWindowState } = require('./window-state');
const { openUrlInWindowsBrowser } = require('./windows-browser-launcher');
const projectTabs = require('./project-tabs');
const tabSession = require('./tab-session');

const PHOENIX_WINDOW_PREFIX = 'phcode-';
const PHOENIX_EXTENSION_WINDOW_PREFIX = 'extn-';
const MAX_WINDOWS = 30;

// Window registry: windowLabel -> BrowserWindow, or a tab of a project window (see project-tabs.js). A tab has
// the members of a window that the registry uses: webContents, isDestroyed(), close() and on('closed').
const windowRegistry = new Map();
// Reverse lookup: webContentsId -> windowLabel
const webContentsToLabel = new Map();

function getNextLabel(prefix) {
    for (let i = 1; i <= MAX_WINDOWS; i++) {
        const label = `${prefix}${i}`;
        if (!windowRegistry.has(label)) {
            return label;
        }
    }
    throw new Error(`No free window label available for prefix: ${prefix}`);
}

function getNextPhoenixWindowLabel() {
    return getNextLabel(PHOENIX_WINDOW_PREFIX);
}

function hasFreePhoenixWindowLabel() {
    for (let i = 1; i <= MAX_WINDOWS; i++) {
        if (!windowRegistry.has(`${PHOENIX_WINDOW_PREFIX}${i}`)) {
            return true;
        }
    }
    return false;
}

// Track close handlers per window
const windowCloseHandlers = new Map();

// Callback when all registered windows are closed
let onAllWindowsClosedCallback = null;

function registerWindow(win, label) {
    const webContents = win.webContents;
    const webContentsId = webContents.id;
    windowRegistry.set(label, win);
    webContentsToLabel.set(webContentsId, label);

    // Initial trust evaluation
    updateTrustStatus(webContents);

    // Clear AES trust before navigation starts (page reload/navigate)
    // This allows the new page to establish fresh trust with its own keys
    webContents.on('did-start-navigation', (event, url, isInPlace, isMainFrame) => {
        if (isMainFrame) {
            clearTrustOnNavigation(webContentsId, label);
        }
    });

    // Re-evaluate trust on navigation
    webContents.on('did-navigate', () => {
        updateTrustStatus(webContents);
    });
    webContents.on('did-navigate-in-page', () => {
        updateTrustStatus(webContents);
    });

    win.on('closed', () => {
        windowRegistry.delete(label);
        webContentsToLabel.delete(webContentsId);
        windowCloseHandlers.delete(webContentsId);
        // Clean up AES trust for closing window (mirrors Tauri's on_window_event CloseRequested handler)
        cleanupWindowTrust(webContentsId, label);
        // Clean up security trust
        cleanupTrust(webContentsId);
        // Notify if all registered windows are closed
        if (windowRegistry.size === 0 && onAllWindowsClosedCallback) {
            onAllWindowsClosedCallback();
        }
    });
}

function setupCloseHandler(win) {
    win.on('close', (event) => {
        const hasHandler = windowCloseHandlers.get(win.webContents.id);
        if (hasHandler && !win.forceClose) {
            event.preventDefault();
            win.webContents.send('close-requested');
        }
    });
}

// How many windows are in the label registry: project tabs, Phoenix windows and extension windows (the test
// runner is one). The app quits when the last of them is gone.
function registeredWindowCount() {
    return windowRegistry.size;
}

function registerWindowIpcHandlers() {
    // Get all window labels (mirrors Tauri's _get_window_labels)
    ipcMain.handle('get-window-labels', (event) => {
        assertTrusted(event);
        return Array.from(windowRegistry.keys());
    });

    // Get current window's label
    ipcMain.handle('get-current-window-label', (event) => {
        assertTrusted(event);
        return webContentsToLabel.get(event.sender.id) || null;
    });

    // Create new window (mirrors openURLInPhoenixWindow for Electron)
    ipcMain.handle('create-phoenix-window', async (event, url, options) => {
        assertTrusted(event);
        const { windowTitle, fullscreen, resizable, height, minHeight, width, minWidth, isExtension } = options || {};

        const prefix = isExtension ? PHOENIX_EXTENSION_WINDOW_PREFIX : PHOENIX_WINDOW_PREFIX;
        const label = getNextLabel(prefix);

        // Resolve relative URLs based on the sender's current URL
        let resolvedUrl = url;
        if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('file://')) {
            const senderUrl = event.sender.getURL();
            if (senderUrl) {
                resolvedUrl = new URL(url, senderUrl).href;
            }
        }

        // With project tabs, a new Phoenix editor opens as a tab in the window of the caller. Other pages (the
        // test runner, extension windows) stay windows.
        const callerTab = projectTabs.tabOf(event.sender);
        if (callerTab && !isExtension && projectTabs.isPhoenixEditorUrl(resolvedUrl)) {
            // a project is open in one tab only
            const existing = projectTabs.findTabWithProjectOfUrl(resolvedUrl);
            if (existing) {
                projectTabs.focusTab(existing);
                return existing.label;
            }
            if (!(await projectTabs.canOpenOneMoreTab(callerTab.host))) {
                throw new Error('The project tab limit is reached');
            }
            return projectTabs.addTab(callerTab.host, { url: resolvedUrl }).label;
        }

        console.log(`Creating window ${label} with URL ${resolvedUrl}, isTrustedOrigin=${isTrustedOrigin(resolvedUrl)}`);

        const webPreferences = {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        };

        // Only inject preload for Phoenix windows with trusted URLs
        if (isTrustedOrigin(resolvedUrl)) {
            webPreferences.preload = path.join(__dirname, 'preload.js');
        }

        let windowConfig;
        if (isExtension) {
            // Extensions manage their own sizing
            windowConfig = {
                width: width || 800,
                height: height || 600,
                minWidth: minWidth,
                minHeight: minHeight
            };
        } else {
            // Phoenix windows: use defaults and ensure dimensions are at least the minimums
            const actualMinWidth = Math.max(minWidth || DEFAULTS.minWidth, DEFAULTS.minWidth);
            const actualMinHeight = Math.max(minHeight || DEFAULTS.minHeight, DEFAULTS.minHeight);
            windowConfig = {
                width: Math.max(width || DEFAULTS.width, actualMinWidth),
                height: Math.max(height || DEFAULTS.height, actualMinHeight),
                minWidth: actualMinWidth,
                minHeight: actualMinHeight
            };
        }

        if (fullscreen) {
            // only set when asked: an explicit `fullscreen: false` disables the fullscreen button in macOS
            windowConfig.fullscreen = true;
        }

        const win = new BrowserWindow({
            ...windowConfig,
            acceptFirstMouse: true,
            resizable: resizable !== false,
            title: windowTitle || label,
            webPreferences
        });

        // uncomment line below if you want to open dev tools at app start
        // win.webContents.openDevTools();

        // Track window state for Phoenix windows (not extensions)
        if (!isExtension) {
            trackWindowState(win);
        }

        registerWindow(win, label);
        await win.loadURL(resolvedUrl);

        return label;
    });

    // Close current window
    ipcMain.handle('close-window', async (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.requestCloseTab(tab, { fromPage: true });
            return;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.close();
        }
    });

    // Close a window by its label
    ipcMain.handle('close-window-by-label', async (event, label) => {
        assertTrusted(event);
        const win = windowRegistry.get(label);
        if (win && !win.isDestroyed()) {
            win.close();
            return true;
        }
        return false;
    });

    // Focus current window and bring to front
    ipcMain.handle('focus-window', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.focusTab(tab);
            return;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            if (win.isMinimized()) {
                win.restore();
            }
            win.moveTop();
            win.show();
            win.focus();
        }
    });

    // Inter-window event system (mirrors Tauri's event system)
    // Send event to a specific window by label
    ipcMain.handle('emit-to-window', (event, targetLabel, eventName, payload) => {
        assertTrusted(event);
        const targetWin = windowRegistry.get(targetLabel);
        if (targetWin && !targetWin.isDestroyed()) {
            targetWin.webContents.send('window-event', { eventName, payload });
            return true;
        }
        return false;
    });

    // Broadcast event to all windows
    ipcMain.handle('emit-to-all-windows', (event, eventName, payload) => {
        assertTrusted(event);
        const senderLabel = webContentsToLabel.get(event.sender.id);
        for (const [label, win] of windowRegistry) {
            if (!win.isDestroyed() && label !== senderLabel) {
                win.webContents.send('window-event', { eventName, payload });
            }
        }
    });

    // Get process ID
    ipcMain.handle('get-process-id', (event) => {
        assertTrusted(event);
        return process.pid;
    });

    // Get platform architecture
    ipcMain.handle('get-platform-arch', (event) => {
        assertTrusted(event);
        return process.arch;
    });

    // Get current working directory
    ipcMain.handle('get-cwd', (event) => {
        assertTrusted(event);
        return process.cwd();
    });

    // Fullscreen APIs
    ipcMain.handle('is-fullscreen', (event) => {
        assertTrusted(event);
        const win = BrowserWindow.fromWebContents(event.sender);
        return win ? win.isFullScreen() : false;
    });

    ipcMain.handle('set-fullscreen', (event, enable) => {
        assertTrusted(event);
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.setFullScreen(enable);
        }
    });

    // Window title APIs
    ipcMain.handle('set-window-title', (event, title) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            // the window shows the title of its active tab
            tab.windowTitle = String(title || '');
            if (tab.host.active === tab) {
                projectTabs.setWindowTitleFromActiveTab(tab.host);
            }
            projectTabs.sendState(tab.host);
            return;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.setTitle(title);
        }
    });

    ipcMain.handle('get-window-title', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            return tab.windowTitle;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        return win ? win.getTitle() : '';
    });

    // Clipboard APIs
    ipcMain.handle('clipboard-read-text', (event) => {
        assertTrusted(event);
        return clipboard.readText();
    });

    ipcMain.handle('clipboard-write-text', (event, text) => {
        assertTrusted(event);
        clipboard.writeText(text);
    });

    // Read file paths from clipboard (platform-specific)
    ipcMain.handle('clipboard-read-files', (event) => {
        assertTrusted(event);
        const formats = clipboard.availableFormats();

        // Windows: FileNameW format contains file paths
        if (process.platform === 'win32' && formats.includes('FileNameW')) {
            const buffer = clipboard.readBuffer('FileNameW');
            // FileNameW is null-terminated UTF-16LE string
            const paths = buffer.toString('utf16le').split('\0').filter(p => p.length > 0);
            return paths;
        }

        // macOS: public.file-url format
        if (process.platform === 'darwin') {
            // Try reading as file URLs
            const text = clipboard.read('public.file-url');
            if (text) {
                // Convert file:// URLs to paths (handle both \n and \r\n line endings)
                const paths = text.split(/\r?\n/)
                    .filter(url => url.startsWith('file://'))
                    .map(url => decodeURIComponent(url.replace('file://', '')));
                if (paths.length > 0) {
                    return paths;
                }
            }
        }

        // Linux: text/uri-list format (uses \r\n line endings per RFC 2483)
        if (process.platform === 'linux' && formats.includes('text/uri-list')) {
            const text = clipboard.read('text/uri-list');
            if (text) {
                const paths = text.split(/\r?\n/)
                    .filter(url => url.startsWith('file://'))
                    .map(url => decodeURIComponent(url.replace('file://', '')));
                if (paths.length > 0) {
                    return paths;
                }
            }
        }

        return null;
    });

    // Shell APIs
    ipcMain.handle('move-to-trash', async (event, platformPath) => {
        assertTrusted(event);
        await shell.trashItem(platformPath);
    });

    ipcMain.handle('show-in-folder', (event, platformPath) => {
        assertTrusted(event);
        shell.showItemInFolder(platformPath);
    });

    ipcMain.handle('open-external', async (event, url) => {
        assertTrusted(event);
        await shell.openExternal(url);
    });

    // Windows-only: open a URL in the browser the user picked (Chrome, Firefox or Edge) and not in the default
    // browser. Resolves to the browser that was started, or 'default' if that browser was not found and the
    // default browser was used. See windows-browser-launcher.js for how the browser is found and why the
    // shell does this in Windows.
    ipcMain.handle('open-url-in-browser-win', (event, url, browser) => {
        assertTrusted(event);
        if (process.platform !== 'win32') {
            throw new Error('open-url-in-browser-win is only supported on Windows');
        }
        return openUrlInWindowsBrowser(url, browser, (urlToOpen) => shell.openExternal(urlToOpen));
    });

    // files are dragged over the page of a project tab: its tab strip is told, so that it takes a drop too
    ipcMain.on('os-file-drag', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab && tab.host && !tab.host.win.isDestroyed() && tab.host.stripReady) {
            tab.host.win.webContents.send('tab-strip-file-drag');
        }
    });

    // Phoenix listens for requests to open files (a second start of the app, "Open With")
    ipcMain.on('single-instance-listening', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.openRequestsTakenBy(tab);
        }
    });

    // Register close handler for current window
    ipcMain.handle('register-close-handler', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            tab.hasCloseHandler = true;
            return;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            windowCloseHandlers.set(win.webContents.id, true);
            setupCloseHandler(win);
        }
    });

    // Allow close after handler approves
    ipcMain.handle('allow-close', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.destroyTab(tab);
            return;
        }
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.forceClose = true;
            win.close();
        }
    });

    // The page was asked to close (close-requested) and the user cancelled, Eg. in the unsaved changes prompt.
    // A project window that was closing stops asking its other tabs. Nothing to do for a normal window.
    // File > Quit of a project tab: every tab of every window is closed, after a question if there are several
    ipcMain.handle('quit-all-project-tabs', async (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        return tab ? projectTabs.quitAll(tab.host) : false;
    });

    ipcMain.handle('cancel-close', (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.cancelWindowClose(tab.host);
            // its Phoenix is asked afresh at the next close
            tab.closeAskedAt = 0;
            // a tab that was closing out of sight stays after all
            projectTabs.restoreHiddenTab(tab);
        }
    });

    // Tells the shell which project a tab has open, for the tab strip and to open a project in one tab only.
    // info: { projectPath: platform path, projectName, hasUnsavedChanges, aiStatus, aiResult, strings, locale,
    // reopenLastTabsAndWindows }, each one optional. Nothing to do for a normal window.
    ipcMain.handle('set-tab-info', (event, info) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (!tab || !info) {
            return;
        }
        if (typeof info.projectPath === 'string') {
            tab.projectPath = info.projectPath || null;
        }
        if (typeof info.projectName === 'string') {
            tab.projectName = info.projectName || null;
        }
        if (typeof info.hasUnsavedChanges === 'boolean') {
            tab.hasUnsavedChanges = info.hasUnsavedChanges;
            if (info.hasUnsavedChanges) {
                // it was closing out of sight: its unsaved changes prompt must be seen
                projectTabs.restoreHiddenTab(tab);
            }
        }
        if (typeof info.aiStatus === 'string' || typeof info.aiResult === 'string') {
            // what the AI of the tab is doing, and how a turn of it just ended, for the mark on its tab
            projectTabs.setAiStatus(tab, info.aiStatus, info.aiResult);
        }
        if (typeof info.defaultProjectPath === 'string' && info.defaultProjectPath) {
            // what the + button of the tab strip opens
            projectTabs.setDefaultProjectPath(info.defaultProjectPath);
        }
        if (typeof info.reopenLastTabsAndWindows === 'boolean') {
            // the setting of the user; the shell keeps it, as it decides at start before any Phoenix runs
            tabSession.setReopenWanted(info.reopenLastTabsAndWindows);
        }
        if (info.strings) {
            // the text of the tab strip and its menus, in the language of Phoenix
            projectTabs.setStrings(info.strings, info.locale);
        }
        projectTabs.sendState(tab.host);
    });

    // true if this page is a tab of a project window
    ipcMain.handle('is-project-tab', (event) => {
        assertTrusted(event);
        return !!projectTabs.tabOf(event.sender);
    });

    // Opens a folder in a new project tab of the caller's window, or shows the tab that already has it.
    // Resolves to the label of that tab, or null if the caller is not a tab or the tab limit said no.
    ipcMain.handle('open-project-tab', async (event, projectPath) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (!tab || typeof projectPath !== 'string' || !projectPath) {
            return null;
        }
        const opened = await projectTabs.openProjectInTab(tab.host, projectPath);
        return opened ? opened.label : null;
    });

    // Resolves to the label of another tab, in any window, that has the folder open, or null.
    // options.show: also show that tab.
    ipcMain.handle('find-other-project-tab', (event, projectPath, options) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (!tab || typeof projectPath !== 'string' || !projectPath) {
            return null;
        }
        const other = projectTabs.findTabWithProject(projectPath, tab);
        if (other && options && options.show) {
            projectTabs.focusTab(other);
        }
        return other ? other.label : null;
    });

    // Opens a folder in a new project window, or shows the tab that already has it. Resolves to the label of
    // that tab, or null if the caller is not a tab or the tab limit said no.
    // options.allowDuplicate: open the window even if a tab has the folder open.
    ipcMain.handle('open-project-window', async (event, projectPath, options) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (!tab || typeof projectPath !== 'string' || !projectPath) {
            return null;
        }
        const allowDuplicate = !!(options && options.allowDuplicate);
        const opened = await projectTabs.openProjectInNewWindow(tab.host, projectPath, allowDuplicate);
        return opened ? opened.label : null;
    });

    // Shows another project tab of the caller's window. which: 'next', 'previous' (both wrap around) or the
    // position of the tab in the strip, counted from 0.
    // A new tab with the default project, as the + button of the strip.
    ipcMain.handle('new-project-tab', async (event) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (!tab) {
            return null;
        }
        const opened = await projectTabs.openDefaultProjectInTab(tab.host);
        return opened ? opened.label : null;
    });

    ipcMain.handle('activate-project-tab', (event, which) => {
        assertTrusted(event);
        const tab = projectTabs.tabOf(event.sender);
        if (tab) {
            projectTabs.activateRelative(tab.host, which);
        }
    });

    // Capture a region of the current window as PNG
    // rect is optional {x, y, width, height} — if omitted, captures the full visible page
    ipcMain.handle('capture-page', async (event, rect) => {
        assertTrusted(event);
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win) {
            throw new Error('No window found for capture');
        }
        const nativeImage = await event.sender.capturePage(rect);
        return nativeImage.toPNG();
    });
}

function getWindowLabel(webContentsId) {
    return webContentsToLabel.get(webContentsId) || 'unknown';
}

function setOnAllWindowsClosed(callback) {
    onAllWindowsClosedCallback = callback;
}

module.exports = {
    registerWindowIpcHandlers, registerWindow, getWindowLabel, setOnAllWindowsClosed, registeredWindowCount,
    getNextPhoenixWindowLabel, hasFreePhoenixWindowLabel
};
