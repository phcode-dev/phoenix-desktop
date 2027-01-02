/**
 * Project tabs: one window holds several Phoenix instances, each in its own tab.
 * Design and decisions: docs/project-tabs.md in the Phoenix Pro repository
 *
 * A project window is a BrowserWindow with no OS title bar. Its own page is the tab strip
 * (tab-strip/strip.html). Each tab is a WebContentsView laid over the page below the strip, with the same
 * preload as a normal Phoenix window. Only the active tab's view is visible.
 *
 * The strip is the window's own page and not a view, because the window controls overlay tells only the
 * window's page where the minimise/maximise/close buttons are (project-tabs.md, section 11, run 2).
 *
 * Every tab keeps the label it would have had as a window ('main', 'phcode-1', ...), so Phoenix sees the same
 * instances as before. main-window-ipc.js keeps the registry of labels and asks this module what a "window"
 * call means when it comes from a tab.
 *
 * This is the only layout of the desktop app: the app window always has the strip, also with one project open.
 */

const { app, BrowserWindow, WebContentsView, ipcMain, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { DEFAULTS } = require('./window-state');
const { phoenixLoadURL, productName } = require('./config');
const shellStrings = require('./shell-strings');
const { pickWhatToOpen } = require('./open-paths');
const tabSession = require('./tab-session');

// the height of Google Chrome's tab bar; the same value as --ptab-strip-h in tab-strip/strip.css
const STRIP_HEIGHT = 41;
// The strip is dark in the light theme too (project-tabs.md, section 7).
const STRIP_BG = '#111111';
const CAPTION_SYMBOL_COLOR = '#e0e0e0';
const TAB_BG = '#1d1f21';
// Phoenix reads the project to open from this query parameter (see CLI_ARGS_QUERY_PARAM in shell.js of phoenix).
const CLI_ARGS_QUERY_PARAM = 'CLI_ARGS';

// Up to this many tabs open without a memory check. Above it a new tab opens only if the machine has free
// memory, else the user is warned. The hard limit is MAX_WINDOWS in main-window-ipc.js.
const TABS_WITHOUT_MEMORY_CHECK = 5;
// A loaded tab measured 0.4 GB in Linux and 0.65 GB in Windows.
const FREE_MEMORY_NEEDED_FOR_TAB_MB = 1024;

// A tab whose page crashed is loaded again, unless its last crash was less than this ago.
const TAB_CRASH_RELOAD_MIN_GAP_MS = 30000;
const TAB_CRASH_RELOAD_DELAY_MS = 200;
// When a force close is offered for a tab: a page that does not react within this time is taken as stuck, and
// the user is told that it does not respond.
const TAB_STUCK_WAIT_MS = 1000;

// When a window is closed, its tabs are asked one after the other. A tab that shows an unsaved changes prompt
// holds the sequence. Phoenix tells us of a cancel with 'cancel-close'. A Phoenix build that does not, leaves
// the sequence waiting, so an answer that comes later than this is not taken as part of the window close.
const WINDOW_CLOSE_ANSWER_MAX_WAIT_MS = 15000;
// How long a window must keep the focus before its page gets the keyboard (see the focus handler of a window).
const KEYBOARD_TO_PAGE_DELAY_MS = 100;
// A tab that was closed leaves the strip at once and finishes its close out of sight (see hideClosingTab).
// How long it gets for that, before the shell ends it.
const HIDDEN_CLOSE_MAX_WAIT_MS = 10000;
// how long a page gets to show that it still reacts, when it did not finish its close in that time
const HIDDEN_CLOSE_PROBE_MS = 2000;
// A tab that was asked to close and is still there: if the user closes it again after this time, a force close
// is offered. Sooner than this a second click is a double click, or impatience, and does nothing.
const FORCE_CLOSE_OFFER_AFTER_MS = 4000;
// The two waits of a close as they are in use. The scripted checks (test-tabs) shorten them for their steps
// with a page that never answers, which would else spend most of their time in these waits.
const closeWaits = { tabStuckMs: TAB_STUCK_WAIT_MS, hiddenCloseMaxMs: HIDDEN_CLOSE_MAX_WAIT_MS,
    forceOfferAfterMs: FORCE_CLOSE_OFFER_AFTER_MS };

// User visible text of the shell, in the language of Phoenix. See shell-strings.js.
const STRINGS = shellStrings.STRINGS;
// What the AI of a tab is doing right now, as Phoenix reports it with 'set-tab-info'. '' is nothing.
// 'waiting': it needs an answer of the user.
const AI_STATUSES = ['', 'working', 'waiting'];
// How a turn of the AI of a tab ended. Phoenix reports it once; it is kept until the tab is looked at.
const AI_RESULTS = ['done', 'error'];
// the texts that the tab strip page shows as tooltips
const STRIP_PAGE_STRINGS = ['ALL_TABS', 'NEW_TAB', 'WINDOW_MINIMIZE', 'WINDOW_MAXIMIZE', 'WINDOW_CLOSE'];

/** @type {Set<Host>} */
const hosts = new Set();
/** @type {Map<number, Host>} webContents id of the view with the card of a tab that hangs or crashed -> its window */
const problemViewHosts = new Map();
/** @type {Map<number, Tab>} webContents id of a tab view -> tab */
const tabsByWebContentsId = new Map();
/** Tabs that left the strip and still finish their close, see hideClosingTab. */
const hiddenClosingTabs = new Set();
/** @type {Host|null} */
let lastFocusedHost = null;

/**
 * How the window buttons are made.
 * - macOS ('mac'): the traffic lights of the OS stay.
 * - Windows ('overlay'): the native buttons as an overlay, the only way to keep the Snap Layouts flyout.
 * - Linux ('drawn'): the strip draws them as in the design.
 */
function captionMode() {
    if (process.platform === 'darwin') {
        return 'mac';
    }
    return process.platform === 'win32' ? 'overlay' : 'drawn';
}

function windowIpc() {
    // required late: main-window-ipc.js requires this module too
    return require('./main-window-ipc');
}

// required late: app-updater.js requires this module too
function appUpdater() {
    return require('./app-updater');
}

function samePath(a, b) {
    if (!a || !b) {
        return false;
    }
    const left = path.resolve(a), right = path.resolve(b);
    return process.platform === 'win32' || process.platform === 'darwin'
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}

/**
 * "• index.html (myProject) — Phoenix Code" style titles are built in DocumentCommandHandlers.js of phoenix as
 * "<project> — <file or app name>". Used only until the tab reports its project with 'set-tab-info'.
 */
function projectNameFromWindowTitle(title) {
    if (!title) {
        return null;
    }
    let text = title.replace(/^•\s*/, '').replace(/^\[Read Only\] - /, '');
    const dash = text.search(/ [—-] /);
    if (dash > 0) {
        text = text.slice(0, dash);
    }
    return text.trim() || null;
}

/**
 * One tab: a Phoenix instance in a view. It has the few members of a BrowserWindow that the label registry of
 * main-window-ipc.js uses (webContents, isDestroyed, close, on('closed')), so a tab is registered as a window is.
 */
class Tab {
    constructor(host, label, view, projectPath) {
        this.host = host;
        this.label = label;
        this.view = view;
        this.webContents = view.webContents;
        this.webContentsId = view.webContents.id;
        this.projectPath = projectPath || null;
        this.projectName = projectPath ? path.basename(projectPath) : null;
        this.windowTitle = '';
        this.hasCloseHandler = false;
        // when its page last crashed, 0 if never
        this.lastCrashAt = 0;
        // 'hung': its page does not respond. 'crashed': its page crashed and was not loaded again. See
        // "A tab that hangs or crashed".
        this.problem = '';
        // the user chose to wait for the page that hangs: the card is not shown again for this hang
        this.problemCardHidden = false;
        // true while the page that hangs is ended so that the project can be loaded again
        this.reloadsAfterKill = false;
        // true while a close request checks if the page is stuck, or asks the user about it
        // reported by Phoenix with 'set-tab-info'
        this.hasUnsavedChanges = false;
        // one of AI_STATUSES, and one of AI_RESULTS or '', see setAiStatus
        this.aiStatus = '';
        this.aiResult = '';
        // true once the user agreed that a close stops what its AI is doing
        this.aiStopConfirmed = false;
        this.destroyed = false;
        // true from when the tab left the strip until its Phoenix has finished its close (see hideClosingTab)
        this.closingHidden = false;
        // true once the tab was put back from a close out of sight: it is not taken out of sight again
        this.wasPutBack = false;
        // when its Phoenix was asked to close, while that close is neither done nor cancelled; else 0
        this.closeAskedAt = 0;
        this.forceCloseOffered = false;
        // A tab of the last session that was not looked at yet: the url that is loaded when it is. Phoenix runs
        // in the tab only from then on. null for a tab that is loaded.
        this.lazyUrl = null;
        // true once Phoenix in the tab listens for requests to open files (see sendOpenRequestToTab)
        this.takesOpenRequests = false;
        // requests to open files that came before that
        this._openRequestsHeld = [];
        this._hiddenCloseTimer = null;
        this._hiddenAtIndex = 0;
        this._closedListeners = [];
    }

    get title() {
        return this.projectName || projectNameFromWindowTitle(this.windowTitle) || productName;
    }

    isDestroyed() {
        return this.destroyed;
    }

    /** Asks the tab to close, as the close button of a window does. */
    close() {
        requestCloseTab(this);
    }

    on(eventName, listener) {
        if (eventName === 'closed') {
            this._closedListeners.push(listener);
        }
        return this;
    }
}

/**
 * @typedef {Object} Host
 * @property {BrowserWindow} win
 * @property {Tab[]} tabs in strip order
 * @property {Tab|null} active
 * @property {boolean} stripReady
 * @property {number} closingAskedAt 0, or when a tab was last asked to close as part of closing the window
 */

function tabOf(webContents) {
    return (webContents && tabsByWebContentsId.get(webContents.id)) || null;
}

function hostOfStrip(webContents) {
    for (const host of hosts) {
        if (!host.win.isDestroyed() && host.win.webContents === webContents) {
            return host;
        }
    }
    return null;
}

function allTabs() {
    const tabs = [];
    for (const host of hosts) {
        tabs.push(...host.tabs);
    }
    return tabs;
}

function isHostWindow(win) {
    for (const host of hosts) {
        if (host.win === win) {
            return true;
        }
    }
    return false;
}

/** The strip is STRIP_HEIGHT at zoom 1 and grows and shrinks with the zoom of Phoenix (see applyZoom). */
function stripHeightOf(host) {
    return Math.round(STRIP_HEIGHT * (host.zoom || 1));
}

/**
 * Phoenix zooms its own page (View > Zoom). The strip follows the zoom of the active tab, so that the strip
 * and the app below it keep the proportions of the design at every zoom.
 */
function applyZoom(host) {
    if (host.win.isDestroyed()) {
        return;
    }
    const wanted = host.active && host.active.zoomFactor;
    const zoom = Math.min(3, Math.max(0.3, Number(wanted) || host.zoom || 1));
    if (zoom === host.zoom) {
        return;
    }
    host.zoom = zoom;
    host.win.webContents.setZoomFactor(zoom);
    const stripHeight = stripHeightOf(host);
    if (process.platform === 'win32' && captionMode() === 'overlay') {
        host.win.setTitleBarOverlay({ color: STRIP_BG, symbolColor: CAPTION_SYMBOL_COLOR, height: stripHeight });
    } else if (process.platform === 'darwin') {
        host.win.setWindowButtonPosition({ x: Math.round(13 * zoom), y: Math.round((stripHeight - 12) / 2) });
    }
    layout(host);
}

/** To be called when Phoenix in a tab set its zoom. */
function setTabZoom(tab, zoomFactor) {
    tab.zoomFactor = zoomFactor;
    if (tab.host.active === tab) {
        applyZoom(tab.host);
    }
}

function layout(host) {
    if (host.win.isDestroyed()) {
        return;
    }
    let [width, height] = host.win.getContentSize();
    // The size the strip page reported is what is on screen. On Linux (Wayland) getContentSize() can still
    // give the size from before a maximize when the resize event arrives, which left the tab smaller than
    // the window.
    if (host.pageSize && host.pageSize.zoom === (host.zoom || 1)) {
        const pageWidth = Math.round(host.pageSize.width * host.pageSize.zoom);
        const pageHeight = Math.round(host.pageSize.height * host.pageSize.zoom);
        // a pixel or two of difference is rounding at a zoom, more means getContentSize() is out of date
        if (Math.abs(pageWidth - width) > 2 || Math.abs(pageHeight - height) > 2) {
            width = pageWidth;
            height = pageHeight;
        }
    }
    const stripHeight = stripHeightOf(host);
    const bounds = { x: 0, y: stripHeight, width, height: Math.max(0, height - stripHeight) };
    for (const tab of host.tabs) {
        tab.view.setBounds(bounds);
    }
    if (host.problemView) {
        host.problemView.setBounds(bounds);
    }
    // the updater page, while this window shows it, covers the tabs
    appUpdater().setBounds(host, bounds);
}

/**
 * Takes the translated text of the shell from a Phoenix instance, and shows it in every window.
 * @param {Object<string, string>} strings
 * @param {string} [locale] the language of Phoenix
 */
function setStrings(strings, locale) {
    if (shellStrings.setStrings(strings, locale)) {
        hosts.forEach(sendState);
    }
}

function refreshAllStrips() {
    hosts.forEach(sendState);
}

// true for the tab that the user has before them: the one shown in the window that has the focus
function isInFront(tab) {
    const host = tab.host;
    return !!host && host.active === tab && !host.win.isDestroyed() && host.win.isFocused() &&
        !appUpdater().isShownIn(host);
}

/**
 * What the AI of a tab is doing, for the mark on its tab in the strip.
 * @param {Tab} tab
 * @param {string} [status] one of AI_STATUSES
 * @param {string} [result] one of AI_RESULTS: a turn just ended. Kept until the tab is looked at.
 */
function setAiStatus(tab, status, result) {
    if (AI_STATUSES.includes(status)) {
        if (tab.aiStatus !== status) {
            // what the user agreed to stop is not what runs now
            tab.aiStopConfirmed = false;
        }
        tab.aiStatus = status;
    }
    if (AI_RESULTS.includes(result) && !isInFront(tab)) {
        // 'error' is not replaced by a later 'done': it is what the user must see
        tab.aiResult = tab.aiResult === 'error' ? 'error' : result;
    }
}

// What the strip tells of the AI of a tab: 'waiting', 'error', 'done', 'working' or ''. What needs the user
// comes first, then what is done, then what still works. The tab in front tells only that its AI works: what
// the AI wants of the user is on screen in the tab itself, and how a turn ended is seen there.
function aiStateToTell(tab) {
    if (isInFront(tab)) {
        return tab.aiStatus === 'working' ? 'working' : '';
    }
    if (tab.aiStatus === 'waiting') {
        return 'waiting';
    }
    return tab.aiResult || tab.aiStatus;
}

// the mark of the tab in the strip
function shownAiStatus(tab) {
    const state = aiStateToTell(tab);
    return (state === 'waiting' || state === 'error') ? 'attention' : state;
}

const AI_STATUS_STRINGS = { working: 'TAB_AI_WORKING', waiting: 'TAB_AI_WAITING', error: 'TAB_AI_ERROR',
    done: 'TAB_AI_DONE' };

// the text that tells the AI status of a tab, '' if the strip shows none for it
function aiStatusText(tab) {
    const state = aiStateToTell(tab);
    return state ? STRINGS[AI_STATUS_STRINGS[state]] : '';
}

function tabTooltip(tab) {
    return [problemText(tab) || aiStatusText(tab), tab.hasUnsavedChanges ? STRINGS.TAB_UNSAVED_CHANGES : '', tab.projectPath || tab.title]
        .filter(Boolean).join('\n');
}

function sendState(host) {
    // whatever the strip shows anew may have changed the session too
    sessionChanged();
    if (host.problemView || tabWithProblemCard(host)) {
        // the card over a tab that hangs or crashed follows what the strip shows
        showProblemCard(host);
    }
    if (host.win.isDestroyed() || !host.stripReady) {
        return;
    }
    host.win.webContents.send('tab-strip-state', {
        tabs: host.tabs.map(tab => ({
            id: tab.label,
            title: tab.title,
            tooltip: tabTooltip(tab),
            // while the updater page is shown no project tab is the one on screen
            active: tab === host.active && !appUpdater().isShownIn(host),
            // unsaved changes: the strip draws a dot in place of the close button
            dirty: tab.hasUnsavedChanges,
            // 'working', 'attention' or 'done': the strip draws it in the place of the folder icon
            ai: tab.problem ? '' : shownAiStatus(tab),
            // 'hung' or 'crashed': drawn in the place of the folder icon too, and before the state of the AI,
            // which is stuck or gone with the page
            problem: tab.problem
        })),
        strings: Object.fromEntries(STRIP_PAGE_STRINGS.map(key => [key, STRINGS[key]])),
        // the updater chip at the right end of the strip, see app-updater.js
        updater: appUpdater().stripState(host),
        // true while the window only waits for the install of an update at quit: nothing can be opened in it
        closing: !!host.heldForInstall,
        platform: process.platform,
        captionMode: captionMode(),
        fullscreen: host.win.isFullScreen(),
        maximized: host.win.isMaximized()
    });
}

function setWindowTitleFromActiveTab(host) {
    if (host.win.isDestroyed()) {
        return;
    }
    const tab = host.active;
    host.win.setTitle((tab && (tab.windowTitle || tab.title)) || productName);
}

/**
 * @param {Host} host
 * @param {Tab} tab
 * @param {boolean} [keepUpdaterPage] the tab was not picked by the user (it takes the place of a closed one):
 *     the updater page stays in front if it is shown
 */
function activate(host, tab, keepUpdaterPage) {
    if (tab.destroyed || tab.closingHidden || tab.host !== host) {
        return;
    }
    host.active = tab;
    if (isInFront(tab)) {
        // how the last turn of its AI ended is seen now
        tab.aiResult = '';
    }
    if (tab.lazyUrl) {
        // a tab of the last session that is looked at for the first time
        const url = tab.lazyUrl;
        tab.lazyUrl = null;
        tab.webContents.loadURL(url);
    }
    for (const other of host.tabs) {
        other.view.setVisible(other === tab);
    }
    const updaterStays = !!keepUpdaterPage && appUpdater().isShownIn(host);
    if (!updaterStays) {
        // a project tab is picked: the updater page gives way (it keeps running, and stays as a chip)
        appUpdater().detachFrom(host);
    }
    setWindowTitleFromActiveTab(host);
    applyZoom(host);
    if (host.win.isFocused() && !updaterStays) {
        tab.webContents.focus();
    }
    sendState(host);
}

/**
 * @param {Host} host
 * @param {string|number} which 'next', 'previous' (both wrap around) or the position in the strip from 0
 */
function activateRelative(host, which) {
    const count = host.tabs.length;
    if (!count) {
        return;
    }
    const current = Math.max(0, host.tabs.indexOf(host.active));
    let index;
    if (which === 'next') {
        index = (current + 1) % count;
    } else if (which === 'previous') {
        index = (current - 1 + count) % count;
    } else if (Number.isInteger(which) && which >= 0 && which < count) {
        index = which;
    } else {
        return;
    }
    cancelWindowClose(host);
    activate(host, host.tabs[index]);
    host.tabs[index].webContents.focus();
}

function focusTab(tab) {
    const win = tab.host.win;
    if (win.isDestroyed() || tab.closingHidden) {
        return;
    }
    activate(tab.host, tab);
    if (win.isMinimized()) {
        win.restore();
    }
    win.moveTop();
    win.show();
    win.focus();
    tab.webContents.focus();
}

function hostWindowOptions(bounds) {
    const options = {
        width: DEFAULTS.width,
        height: DEFAULTS.height,
        ...bounds,
        minWidth: DEFAULTS.minWidth,
        minHeight: DEFAULTS.minHeight,
        title: productName,
        backgroundColor: STRIP_BG,
        // macOS: the click that activates an inactive window also reaches the page, as in the Tauri app.
        acceptFirstMouse: true,
        webPreferences: {
            preload: path.join(__dirname, 'tab-strip', 'strip-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            // Background tabs must keep working (AI tasks, terminals, live preview, tests). With throttling on, a
            // tab hidden for a minute gets one timer tick a minute. The setting is per window, not per view.
            backgroundThrottling: false
        },
        icon: app.isPackaged
            ? path.join(process.resourcesPath, 'icon.png')
            : path.join(__dirname, '..', 'src-tauri', 'icons', 'icon.png')
    };
    const mode = captionMode();
    if (mode === 'drawn') {
        options.frame = false;
    } else {
        options.titleBarStyle = 'hidden';
        if (mode === 'overlay') {
            options.titleBarOverlay = { color: STRIP_BG, symbolColor: CAPTION_SYMBOL_COLOR, height: STRIP_HEIGHT };
        } else {
            // centres the 12px lights in the strip, 13px from the left as in the design
            options.trafficLightPosition = { x: 13, y: Math.round((STRIP_HEIGHT - 12) / 2) };
        }
    }
    return options;
}

/**
 * Creates a project window without tabs. The caller adds the first tab.
 * @param {Object} [bounds] x, y, width, height
 * @return {Host}
 */
function createHost(bounds) {
    const win = new BrowserWindow(hostWindowOptions(bounds));
    /** @type {Host} */
    const host = { win, tabs: [], active: null, stripReady: false, closingAskedAt: 0 };
    hosts.add(host);
    lastFocusedHost = host;

    win.loadFile(path.join(__dirname, 'tab-strip', 'strip.html'));
    win.webContents.on('did-finish-load', () => {
        host.stripReady = true;
        // a zoom that was set while the strip was loading
        win.webContents.setZoomFactor(host.zoom || 1);
        sendState(host);
    });
    // the strip never navigates and never opens windows
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    win.on('resize', () => layout(host));
    // where the window is belongs to the session
    win.on('resize', sessionChanged);
    win.on('move', sessionChanged);
    for (const eventName of ['maximize', 'unmaximize', 'restore', 'show', 'enter-full-screen', 'leave-full-screen']) {
        win.on(eventName, () => layout(host));
    }
    for (const eventName of ['enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize']) {
        win.on(eventName, () => {
            layout(host);
            sendState(host);
        });
    }
    win.on('focus', () => {
        lastFocusedHost = host;
        if (host.active && (host.active.aiStatus || host.active.aiResult)) {
            // the user is back at the tab: what its AI had to tell is seen
            host.active.aiResult = '';
            sendState(host);
        }
        // The strip does not keep the keyboard: it goes to the page that is shown. Not at once: on Linux, giving
        // a page the keyboard also asks the system to bring its window to the front, and that request lands
        // later. Two windows that get the focus right after each other (as when a session with two windows
        // opens) then took it from each other without end, and their pages got no time to run. So only a window
        // that still has the focus a moment later passes the keyboard on.
        clearTimeout(host._keyboardToPageTimer);
        host._keyboardToPageTimer = setTimeout(() => {
            if (win.isDestroyed() || !win.isFocused()) {
                return;
            }
            const updaterView = appUpdater().isShownIn(host) && appUpdater().getView();
            if (updaterView && !updaterView.webContents.isDestroyed()) {
                updaterView.webContents.focus();
            } else if (host.problemCardOf && host.problemView && !host.problemView.webContents.isDestroyed()) {
                // the card over a tab that hangs or crashed takes the keys
                host.problemView.webContents.focus();
            } else if (host.active && !host.active.destroyed && !host.active.webContents.isDestroyed()) {
                host.active.webContents.focus();
            }
        }, KEYBOARD_TO_PAGE_DELAY_MS);
    });
    win.on('blur', () => {
        clearTimeout(host._keyboardToPageTimer);
        if (host.active && host.active.aiStatus) {
            // the user left: the tab now tells if its AI waits for them
            sendState(host);
        }
    });
    win.on('close', (event) => {
        if (host.heldForInstall) {
            // it shows the install of the update, and goes away with the app when that is done
            event.preventDefault();
            return;
        }
        if (host.tabs.length === 0) {
            // the updater page lives on without this window
            appUpdater().detachFrom(host);
            return;
        }
        // The window goes away with its last tab. Each tab is asked, so that it can prompt for unsaved changes.
        event.preventDefault();
        if (!host.closingAskedAt && tabsWithBusyAi(host.tabs).length) {
            // An AI is at work in some tabs: the user is asked first, once for the window. "Yes" closes the
            // window again, and this time there is nothing left to ask.
            if (!host.askingToStopAi) {
                host.askingToStopAi = true;
                confirmStopOfAi(win, host.tabs).then(agreed => {
                    host.askingToStopAi = false;
                    if (agreed && !win.isDestroyed()) {
                        win.close();
                    }
                }).catch(err => {
                    host.askingToStopAi = false;
                    console.error('Error asking to stop the AI of the tabs of a window:', err);
                });
            }
            return;
        }
        const anotherStays = Array.from(hosts).some(other => other !== host && !other.closingAskedAt &&
            !other.win.isDestroyed() && other.tabs.length > 0);
        if (!anotherStays) {
            // the app ends with this window: what is open now is what the next start opens again
            keepSessionAsItIs();
        }
        askNextTabToClose(host);
    });
    win.on('closed', () => {
        clearTimeout(host._keyboardToPageTimer);
        appUpdater().detachFrom(host);
        removeProblemView(host);
        hosts.delete(host);
        sessionChanged();
        if (lastFocusedHost === host) {
            lastFocusedHost = hosts.values().next().value || null;
        }
        // Not expected with tabs left, the close handler above holds the window. Covers a destroyed window.
        for (const tab of [...host.tabs]) {
            destroyTab(tab);
        }
    });
    return host;
}

function phoenixUrlForProject(projectPath, moreArgs = []) {
    const url = new URL(phoenixLoadURL);
    if (projectPath) {
        // Phoenix reads this as its command line: [executable, folder to open, ...]
        url.searchParams.set(CLI_ARGS_QUERY_PARAM,
            encodeURIComponent(JSON.stringify(['phoenix', projectPath, ...moreArgs])));
    }
    return url.href;
}

function projectPathFromPhoenixUrl(url) {
    try {
        const value = new URL(url).searchParams.get(CLI_ARGS_QUERY_PARAM);
        const args = value && JSON.parse(decodeURIComponent(value));
        return (Array.isArray(args) && typeof args[1] === 'string' && args[1]) || null;
    } catch (err) {
        return null;
    }
}

/**
 * true if the url is the Phoenix editor itself and not another page of the app (the test runner, a page an
 * extension opens). Only the editor goes in a tab.
 */
function isPhoenixEditorUrl(url) {
    try {
        const target = new URL(url), editor = new URL(phoenixLoadURL);
        const editorPath = editor.pathname.replace(/index\.html$/, '');
        const targetPath = target.pathname.replace(/index\.html$/, '');
        return target.origin === editor.origin && target.protocol === editor.protocol && targetPath === editorPath;
    } catch (err) {
        return false;
    }
}

/**
 * Adds a tab to a project window and starts loading Phoenix in it.
 * @param {Host} host
 * @param {Object} options
 * @param {string} [options.url] the Phoenix url to load. Default: the editor, with projectPath if given.
 * @param {string} [options.projectPath] platform path of the folder to open
 * @param {string} [options.label] 'main' for the first tab of the app, else the next free 'phcode-N'
 * @param {boolean} [options.activate=true]
 * @param {boolean} [options.lazy] do not load Phoenix before the tab is made the active one. It is not made
 *     the active one here.
 * @return {Tab}
 */
function addTab(host, options = {}) {
    const { registerWindow, getNextPhoenixWindowLabel } = windowIpc();
    const label = options.label || getNextPhoenixWindowLabel();
    const url = options.url || phoenixUrlForProject(options.projectPath);
    const view = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false
        }
    });
    view.setBackgroundColor(TAB_BG);
    const tab = new Tab(host, label, view, options.projectPath || projectPathFromPhoenixUrl(url));
    tabsByWebContentsId.set(tab.webContentsId, tab);
    host.tabs.push(tab);
    registerWindow(tab, label);

    // A view that is gone without us closing it (not expected) must not stay in the strip.
    view.webContents.once('destroyed', () => destroyTab(tab));
    view.webContents.on('render-process-gone', (event, details) => onTabRendererGone(tab, details));
    view.webContents.on('unresponsive', () => setTabProblem(tab, 'hung'));
    view.webContents.on('responsive', () => {
        if (tab.problem === 'hung') {
            setTabProblem(tab, '');
        }
    });
    // a page that is loaded again listens again only once its Phoenix has started
    view.webContents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) {
            tab.takesOpenRequests = false;
            // a new page takes the place of the one that hung or crashed
            setTabProblem(tab, '');
        }
    });

    view.setVisible(false);
    host.win.contentView.addChildView(view);
    layout(host);
    if (options.lazy) {
        tab.lazyUrl = url;
        sendState(host);
        return tab;
    }
    view.webContents.loadURL(url);
    if (options.activate !== false || !host.active) {
        activate(host, tab);
    } else {
        sendState(host);
    }
    return tab;
}

/**
 * Moves a tab with its running Phoenix instance to another project window. The window it leaves closes if
 * that was its last tab.
 * @param {Tab} tab
 * @param {Host} target
 */
function moveTabToHost(tab, target) {
    const from = tab.host;
    if (tab.destroyed || tab.closingHidden || from === target || target.win.isDestroyed()) {
        return;
    }
    const index = from.tabs.indexOf(tab);
    from.tabs.splice(index, 1);
    from.win.contentView.removeChildView(tab.view);
    cancelWindowClose(from);
    if (from.active === tab) {
        from.active = null;
    }

    tab.host = target;
    target.tabs.push(tab);
    target.win.contentView.addChildView(tab.view);
    layout(target);
    activate(target, tab);
    target.win.focus();
    tab.webContents.focus();

    if (from.tabs.length === 0) {
        // no tab is left to ask, see the 'close' handler of the window
        from.win.destroy();
    } else if (!from.active) {
        activate(from, from.tabs[Math.min(index, from.tabs.length - 1)]);
    } else {
        sendState(from);
    }
}

/**
 * Moves a tab to a new project window, which opens a little off the window the tab leaves.
 * @param {Tab} tab
 * @return {Host|null} the new window, or null if the tab is the only one of its window
 */
function moveTabToNewWindow(tab) {
    const from = tab.host;
    if (tab.destroyed || from.tabs.length < 2) {
        return null;
    }
    const bounds = from.win.getNormalBounds();
    const target = createHost({ x: bounds.x + 40, y: bounds.y + 40, width: bounds.width, height: bounds.height });
    moveTabToHost(tab, target);
    return target;
}

/**
 * The renderer of a tab crashed or was killed. Its Phoenix instance is lost, with any unsaved changes, and
 * the shell has stopped its node process (main-app-ipc.js). The project is loaded again in the same tab. A tab
 * that crashes again right after is left as it is, so that a project that cannot load does not reload for
 * ever; the user can close it.
 */
function onTabRendererGone(tab, details) {
    if (tab.destroyed || (details && details.reason === 'clean-exit')) {
        return;
    }
    console.error(`The page of project tab ${tab.label} is gone: ${details && details.reason}`);
    // there is no page to ask before a close, and nothing unsaved left in it
    tab.hasCloseHandler = false;
    tab.hasUnsavedChanges = false;
    tab.aiStatus = '';
    tab.aiResult = '';
    tab.closeAskedAt = 0;
    // requests that were held stay held: they go to the page that is loaded next
    tab.takesOpenRequests = false;
    const now = Date.now();
    // a page that hung and was ended so that its project loads again did not crash
    const endedToReload = tab.reloadsAfterKill;
    tab.reloadsAfterKill = false;
    const crashedAgain = !endedToReload && tab.lastCrashAt && (now - tab.lastCrashAt) < TAB_CRASH_RELOAD_MIN_GAP_MS;
    if (!endedToReload) {
        tab.lastCrashAt = now;
    }
    if (crashedAgain) {
        // it is left as it is, and says so: the user can load it again, or close it
        setTabProblem(tab, 'crashed');
        return;
    }
    setTabProblem(tab, '');
    if (tab.host) {
        sendState(tab.host);
    }
    // not from inside this event: a reload here takes the whole app down
    setTimeout(() => {
        if (!tab.destroyed && !tab.webContents.isDestroyed()) {
            tab.webContents.reload();
        }
    }, TAB_CRASH_RELOAD_DELAY_MS);
}

// ---- A tab that hangs or crashed ----
//
// A page that does not respond, and one that crashed and was not loaded again, cannot tell the user anything.
// The shell does: a mark on the tab in the place of its folder icon, and a card over the tab while it is the
// one shown, in a view of its own (tab-strip/problem.html) that each window makes when it first needs one.
// "Not responding" is what Chromium tells: a page that does not take input for a while. It ends by itself
// when the page responds again.

const PROBLEM_KINDS = ['', 'hung', 'crashed'];

function problemText(tab) {
    if (tab.problem === 'hung') {
        return STRINGS.TAB_NOT_RESPONDING;
    }
    return tab.problem === 'crashed' ? STRINGS.TAB_CRASHED : '';
}

/**
 * @param {Tab} tab
 * @param {string} problem one of PROBLEM_KINDS
 */
function setTabProblem(tab, problem) {
    if (tab.destroyed || tab.closingHidden || !PROBLEM_KINDS.includes(problem) || tab.problem === problem) {
        return;
    }
    tab.problem = problem;
    tab.problemCardHidden = false;
    if (tab.host) {
        sendState(tab.host);
    }
}

function problemCardState(tab) {
    if (tab.problem === 'crashed') {
        return {
            kind: 'crashed',
            title: STRINGS.TAB_CRASHED_TITLE.replace('{0}', tab.title),
            message: STRINGS.TAB_CRASHED_MESSAGE,
            buttons: [{ action: 'close', text: STRINGS.CLOSE_TAB },
                { action: 'reload', text: STRINGS.TAB_RELOAD_PROJECT, primary: true }]
        };
    }
    return {
        kind: 'hung',
        title: STRINGS.TAB_NOT_RESPONDING_TITLE.replace('{0}', tab.title),
        message: STRINGS.TAB_HUNG_MESSAGE,
        buttons: [{ action: 'wait', text: STRINGS.WAIT },
            { action: 'reload', text: STRINGS.TAB_RELOAD_PROJECT, primary: true }]
    };
}

/** The tab of the window whose card is to be on screen, null if none. */
function tabWithProblemCard(host) {
    const tab = host.active;
    const shown = tab && !tab.destroyed && tab.problem && !tab.problemCardHidden && !appUpdater().isShownIn(host);
    return shown ? tab : null;
}

/**
 * Shows the card over the tab that is shown in the window if that tab hangs or crashed, and takes it away
 * if not. sendState() calls it, so it follows whatever the strip shows.
 */
function showProblemCard(host) {
    if (host.win.isDestroyed()) {
        return;
    }
    const tab = tabWithProblemCard(host);
    const view = host.problemView;
    if (!tab) {
        if (view && host.problemCardOf) {
            host.problemCardOf = null;
            view.setVisible(false);
            if (host.active && !host.active.destroyed && host.win.isFocused() && !appUpdater().isShownIn(host)) {
                host.active.webContents.focus();
            }
        }
        return;
    }
    if (!view) {
        createProblemView(host);
        return;
    }
    if (!host.problemViewReady) {
        // it shows the card once its page is there
        return;
    }
    view.webContents.send('tab-problem-state', { ...problemCardState(tab), lang: shellStrings.getLocale() });
    if (host.problemCardOf !== tab) {
        host.problemCardOf = tab;
        // above the tabs, also above those that were added after it
        host.win.contentView.addChildView(view);
        layout(host);
        view.setVisible(true);
        if (host.win.isFocused()) {
            view.webContents.focus();
        }
    }
}

/**
 * Ends the view with the card of a window. A window does that for its page, not for a view: one that is
 * left over when the app quits keeps it from ending. So it goes with the last tab of its window, with the
 * window, and before the app exits.
 */
function removeProblemView(host) {
    const view = host.problemView;
    if (!view) {
        return;
    }
    host.problemView = null;
    host.problemViewReady = false;
    host.problemCardOf = null;
    if (!host.win.isDestroyed()) {
        host.win.contentView.removeChildView(view);
    }
    if (!view.webContents.isDestroyed()) {
        // a window does this for its page, a view does not
        view.webContents.close();
    }
}

function createProblemView(host) {
    const view = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'tab-strip', 'problem-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    // see-through: a page that hangs stays visible, dimmed, around the card
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    host.problemView = view;
    host.problemViewReady = false;
    host.problemCardOf = null;
    // the id is read now: the view has no webContents any more when that one tells it is destroyed
    const webContentsId = view.webContents.id;
    problemViewHosts.set(webContentsId, host);
    view.webContents.once('destroyed', () => problemViewHosts.delete(webContentsId));
    view.webContents.once('did-finish-load', () => {
        if (host.problemView === view) {
            host.problemViewReady = true;
            showProblemCard(host);
        }
    });
    view.webContents.loadFile(path.join(__dirname, 'tab-strip', 'problem.html'));
}

/**
 * Loads the project of a tab again in the tab, as the user asked on its card. A page that hangs is ended
 * first: it would not leave by itself. Unsaved changes of the tab are lost.
 */
function reloadTabWithProblem(tab) {
    if (tab.destroyed || tab.webContents.isDestroyed()) {
        return;
    }
    if (tab.problem === 'hung' && !tab.webContents.isCrashed()) {
        // onTabRendererGone loads the project again
        tab.reloadsAfterKill = true;
        tab.webContents.forcefullyCrashRenderer();
        return;
    }
    tab.lastCrashAt = 0;
    tab.webContents.reload();
}

/** What the user picked on the card over a tab. action: 'wait', 'reload' or 'close'. */
function onProblemCardAction(host, action) {
    const tab = host.problemCardOf;
    if (!tab || tab.destroyed || !tab.problem) {
        return;
    }
    if (action === 'wait' && tab.problem === 'hung') {
        // the mark stays on the tab for as long as its page hangs
        tab.problemCardHidden = true;
        showProblemCard(host);
    } else if (action === 'reload') {
        reloadTabWithProblem(tab);
    } else if (action === 'close' && tab.problem === 'crashed') {
        requestCloseTab(tab);
    }
}

/**
 * Removes the tab and its Phoenix instance without asking it. The window closes with its last tab.
 */
function destroyTab(tab) {
    if (tab.destroyed) {
        return;
    }
    tab.destroyed = true;
    const host = tab.host;
    tabsByWebContentsId.delete(tab.webContentsId);
    if (tab.closingHidden) {
        // it left the strip and the window when it was closed: only its page is left to end
        clearTimeout(tab._hiddenCloseTimer);
        tab.closingHidden = false;
        hiddenClosingTabs.delete(tab);
        if (!tab.webContents.isDestroyed()) {
            tab.webContents.close();
        }
        for (const listener of tab._closedListeners) {
            listener();
        }
        return;
    }
    const index = host.tabs.indexOf(tab);
    host.tabs.splice(index, 1);
    if (!host.win.isDestroyed()) {
        host.win.contentView.removeChildView(tab.view);
    }
    if (!tab.webContents.isDestroyed()) {
        // a window does this for its page, a view does not
        tab.webContents.close();
    }
    // Tabs that still finish their close out of sight must not outlive their window, and must not count as an
    // open instance when the last tab of the app goes (the label registry is asked below).
    const noTabLeftInApp = allTabs().length === 0;
    for (const hidden of Array.from(hiddenClosingTabs)) {
        if (noTabLeftInApp || (hidden.host === host && host.tabs.length === 0)) {
            destroyTab(hidden);
        }
    }
    const wasClosingWindow = host.closingAskedAt &&
        (Date.now() - host.closingAskedAt) < WINDOW_CLOSE_ANSWER_MAX_WAIT_MS;
    host.closingAskedAt = 0;

    if (host.tabs.length === 0) {
        host.active = null;
        // no tab is left to show a card for, and the window may stay for a while (see below)
        removeProblemView(host);
        // This tab is still in the label registry (it leaves it below). If it is the only entry, nothing else
        // is open and the app is about to quit: with an update waiting, the window stays and shows the updater
        // page until the update is installed. The shell ends the app after that (see main.js).
        const isLastWindowOfApp = windowIpc().registeredWindowCount() <= 1;
        if (appUpdater().holdWindowForInstall(host, isLastWindowOfApp)) {
            host.heldForInstall = true;
            sendState(host);
        } else if (!host.win.isDestroyed()) {
            appUpdater().detachFrom(host);
            host.win.destroy();
        }
    } else {
        if (host.active === tab) {
            host.active = null;
            // While the window closes, or when it is gone, a tab that was never loaded is not shown: that would
            // load it.
            const next = (wasClosingWindow || host.win.isDestroyed()) ? host.tabs.find(candidate => !candidate.lazyUrl)
                : host.tabs[Math.min(index, host.tabs.length - 1)];
            if (next) {
                activate(host, next, true);
            } else {
                sendState(host);
            }
        } else {
            sendState(host);
        }
        if (wasClosingWindow) {
            askNextTabToClose(host);
        }
    }
    // last: the label registry starts the app shutdown when its last entry goes
    for (const listener of tab._closedListeners) {
        listener();
    }
}

/**
 * Closes a tab the way a window is closed: Phoenix is asked first if it registered a close handler, and it
 * answers with allow-close (or quits the app if it is the last instance).
 */
// The tabs whose AI a close would stop, and for which the user has not agreed to that yet: its turn runs, or
// it waits for an answer of the user.
function tabsWithBusyAi(tabs) {
    return tabs.filter(tab => tab.aiStatus && !tab.aiStopConfirmed && !tab.destroyed && !tab.closingHidden);
}

/**
 * Asks the user, once for all the tabs given, if the AI that is at work in them may be stopped by a close.
 * @param {Electron.BrowserWindow} win the window that shows the question
 * @param {Tab[]} tabs the tabs that are about to close
 * @return {Promise<boolean>} false if the user said no. true also if no AI is at work in the tabs.
 */
async function confirmStopOfAi(win, tabs) {
    const busy = tabsWithBusyAi(tabs);
    if (!busy.length) {
        return true;
    }
    const answer = await dialog.showMessageBox(win, {
        type: 'question', title: productName,
        message: busy.length === 1 ? STRINGS.AI_STOP_TITLE.replace('{0}', busy[0].title)
            : STRINGS.AI_STOP_TITLE_MANY.replace('{0}', busy.length),
        detail: STRINGS.AI_STOP_MESSAGE,
        buttons: [STRINGS.CANCEL, STRINGS.AI_STOP_CONFIRM], defaultId: 0, cancelId: 0
    });
    if (answer.response !== 1) {
        return false;
    }
    for (const tab of busy) {
        tab.aiStopConfirmed = true;
    }
    return true;
}

/**
 * Closes tabs of a window as the user asked. If an AI is at work in some of them the user is asked first,
 * once for all of them; "Cancel" closes none.
 * @param {Host} host
 * @param {Tab[]} tabs
 * @param {Object} [options] as for requestCloseTab
 */
function closeTabs(host, tabs, options) {
    if (!tabsWithBusyAi(tabs).length) {
        tabs.forEach(tab => requestCloseTab(tab, options));
        return;
    }
    if (host.askingToStopAi) {
        // the question is on screen
        return;
    }
    host.askingToStopAi = true;
    confirmStopOfAi(host.win, tabs).then(agreed => {
        host.askingToStopAi = false;
        if (agreed) {
            tabs.forEach(tab => requestCloseTab(tab, options));
        }
    }).catch(err => {
        host.askingToStopAi = false;
        console.error('Error asking to stop the AI of a tab:', err);
    });
}

function requestCloseTab(tab, options) {
    if (tab.destroyed || tab.closingHidden) {
        return;
    }
    if (tab.host && !tab.host.closingAskedAt && tabsWithBusyAi([tab]).length) {
        // its AI is at work: the user is asked first. A window that closes has asked for all its tabs.
        closeTabs(tab.host, [tab], options);
        return;
    }
    if (tab.hasCloseHandler && !tab.webContents.isDestroyed() && !tab.webContents.isCrashed()) {
        if (tab.closeAskedAt) {
            closeAgain(tab, !!(options && options.fromPage));
            return;
        }
        tab.closeAskedAt = Date.now();
        if (closesOutOfSight(tab)) {
            // Nothing to ask the user: the tab goes now, and its Phoenix finishes the close out of sight.
            hideClosingTab(tab);
            tab.webContents.send('close-requested');
            return;
        }
        if ((tab.hasUnsavedChanges || tab.wasPutBack) && tab.host && tab.host.active !== tab) {
            // shown, so that its unsaved changes prompt can be seen
            activate(tab.host, tab);
        }
        tab.webContents.send('close-requested');
        return;
    }
    destroyTab(tab);
}

/**
 * A close of a tab whose Phoenix was asked already and has neither closed nor cancelled: it shows a prompt,
 * or its close does not get done. It is not asked again: Phoenix is at it, and a second request made an older
 * Phoenix ask the shell to close the tab, which asked Phoenix, without end. If the user closes the tab again
 * after a while, they want it gone: a force close is offered, with its question about unsaved changes.
 * @param {boolean} fromPage true if the page asked, not the user: nothing is offered then
 */
function closeAgain(tab, fromPage) {
    if (tab.host && tab.host.active !== tab) {
        // shown, so that its prompt can be seen
        activate(tab.host, tab);
    }
    const waited = Date.now() - tab.closeAskedAt;
    if (fromPage || waited < closeWaits.forceOfferAfterMs) {
        return;
    }
    offerForceClose(tab).catch(err => console.error('Error offering to force close a tab:', err));
}

/**
 * Whether a close of the tab takes it out of the strip at once (see hideClosingTab): not if it has unsaved
 * changes, is the last tab of its window, or its window is closing. And not a second time: a tab that was put
 * back had something to show that the shell did not know of, so from then on it stays in sight while it closes.
 * Without this it would leave and come back at every click on its close button, for as long as that lasts.
 */
function closesOutOfSight(tab) {
    const host = tab.host;
    return !tab.hasUnsavedChanges && !tab.wasPutBack && host.tabs.length > 1 && !host.closingAskedAt;
}

/**
 * Takes a tab that is closing out of the strip and the window at once, while its Phoenix still saves its state
 * and stops its node process. A busy page (one that is still starting, most of all) takes a second or two for
 * that, and the tab stayed in the strip that long after its close button was clicked. Only for a tab without
 * unsaved changes that is not the last one of its window: a prompt must be seen, and the last tab closes the
 * window. The page is ended when it answers with allow-close, or after HIDDEN_CLOSE_MAX_WAIT_MS.
 */
function hideClosingTab(tab) {
    const host = tab.host;
    const index = host.tabs.indexOf(tab);
    host.tabs.splice(index, 1);
    tab.closingHidden = true;
    tab._hiddenAtIndex = index;
    hiddenClosingTabs.add(tab);
    if (!host.win.isDestroyed()) {
        host.win.contentView.removeChildView(tab.view);
    }
    if (host.active === tab) {
        host.active = null;
        activate(host, host.tabs[Math.min(index, host.tabs.length - 1)], true);
    } else {
        sendState(host);
    }
    tab._hiddenCloseTimer = setTimeout(() => {
        endOrRestoreHiddenTab(tab).catch(err => console.error('Error ending a tab that closed out of sight:', err));
    }, closeWaits.hiddenCloseMaxMs);
}

/**
 * A tab that closes out of sight did not finish in time. A page that is stuck is ended. One that still reacts
 * is waiting for the user: it shows a prompt the shell did not know of (Eg. unsaved changes that came between
 * its last report and the click), so it is put back for the prompt to be seen.
 */
async function endOrRestoreHiddenTab(tab) {
    let reacts = tab.hasUnsavedChanges;
    if (!reacts && !tab.webContents.isDestroyed() && !tab.webContents.isCrashed()) {
        reacts = await Promise.race([
            tab.webContents.executeJavaScript('1').then(() => true, () => false),
            new Promise(resolve => setTimeout(() => resolve(false), HIDDEN_CLOSE_PROBE_MS))
        ]);
    }
    if (tab.destroyed || !tab.closingHidden) {
        return;
    }
    if (reacts) {
        restoreHiddenTab(tab);
    } else {
        destroyTab(tab);
    }
}

/**
 * Puts a tab that was closing out of sight back in its window. Its Phoenix did not go on with the close: it
 * has unsaved changes after all (they came between the last report and the click), or it cancelled the close.
 */
function restoreHiddenTab(tab) {
    if (tab.destroyed || !tab.closingHidden) {
        return;
    }
    clearTimeout(tab._hiddenCloseTimer);
    const host = tab.host;
    if (host.win.isDestroyed()) {
        destroyTab(tab);
        return;
    }
    tab.closingHidden = false;
    tab.wasPutBack = true;
    hiddenClosingTabs.delete(tab);
    host.tabs.splice(Math.min(tab._hiddenAtIndex, host.tabs.length), 0, tab);
    host.win.contentView.addChildView(tab.view);
    layout(host);
    activate(host, tab);
}

/**
 * The user closed a tab again that was asked to close a while ago and is still there (see closeAgain): they
 * are offered to force close it. Nothing is shown before that second close, as the tab may just show a prompt
 * that waits for them. A page that does not react at all is stuck, and the question says so.
 */
async function offerForceClose(tab) {
    if (tab.forceCloseOffered) {
        return;
    }
    tab.forceCloseOffered = true;
    try {
        const reacts = await Promise.race([
            tab.webContents.executeJavaScript('1').then(() => true, () => true),
            new Promise(resolve => setTimeout(() => resolve(false), closeWaits.tabStuckMs))
        ]);
        if (tab.destroyed || tab.webContents.isDestroyed() || tab.webContents.isCrashed()) {
            return;
        }
        if (reacts) {
            await forceCloseTab(tab);
            return;
        }
        const answer = await dialog.showMessageBox(tab.host.win, {
            type: 'warning', title: productName,
            message: STRINGS.TAB_NOT_RESPONDING_TITLE.replace('{0}', tab.title),
            detail: STRINGS.TAB_NOT_RESPONDING_MESSAGE,
            buttons: [STRINGS.WAIT, STRINGS.FORCE_CLOSE], defaultId: 0, cancelId: 0
        });
        if (answer.response === 1 && !tab.destroyed) {
            destroyTab(tab);
        }
    } finally {
        tab.forceCloseOffered = false;
    }
}

/**
 * For the scripted checks only: other waits of a close, see closeWaits.
 * @param {{tabStuckMs?: number, hiddenCloseMaxMs?: number, forceOfferAfterMs?: number}} [values] nothing for the
 *     waits of the app
 */
function setCloseWaitsForTest(values) {
    Object.assign(closeWaits, { tabStuckMs: TAB_STUCK_WAIT_MS, hiddenCloseMaxMs: HIDDEN_CLOSE_MAX_WAIT_MS,
        forceOfferAfterMs: FORCE_CLOSE_OFFER_AFTER_MS }, values);
}

function askNextTabToClose(host) {
    // A tab of the last session that was never looked at has no Phoenix to ask, and is not loaded just to be
    // closed. Such tabs go last, so that they are still there if the user cancels the close in a prompt.
    const loaded = host.tabs.filter(candidate => !candidate.lazyUrl);
    if (!loaded.length) {
        host.closingAskedAt = 0;
        for (const notLoaded of Array.from(host.tabs)) {
            destroyTab(notLoaded);
        }
        return;
    }
    // Tabs with unsaved changes first: if the user cancels in the prompt of one, no tab was closed yet.
    const tab = loaded.find(candidate => candidate.hasUnsavedChanges) ||
        (host.active && !host.active.lazyUrl ? host.active : loaded[0]);
    // shown, so that its unsaved changes prompt can be seen
    if (host.active !== tab) {
        activate(host, tab);
    }
    host.closingAskedAt = Date.now();
    requestCloseTab(tab);
}

/**
 * File > Quit: closes every tab of every window. With several tabs the user is asked first. Each tab still
 * prompts for its unsaved changes, and a cancel there keeps its window.
 * @return {Promise<boolean>} false if the user said no
 */
async function quitAll(fromHost) {
    // one question for the AI at work in any tab of any window, not one for each window
    if (!(await confirmStopOfAi(fromHost.win, allTabs()))) {
        return false;
    }
    const count = allTabs().length;
    if (count > 1) {
        const answer = await dialog.showMessageBox(fromHost.win, {
            type: 'question', title: productName,
            message: STRINGS.QUIT_ALL_TABS_TITLE.replace('{0}', count),
            detail: STRINGS.QUIT_ALL_TABS_MESSAGE,
            buttons: [STRINGS.CANCEL, STRINGS.QUIT_ALL_TABS_CONFIRM], defaultId: 1, cancelId: 0
        });
        if (answer.response !== 1) {
            return false;
        }
    }
    closeAllWindows();
    return true;
}

/** Closes every project window. Each tab is asked, so each one still prompts for its unsaved changes. */
function closeAllWindows() {
    keepSessionAsItIs();
    for (const host of Array.from(hosts)) {
        if (!host.win.isDestroyed()) {
            host.win.close();
        }
    }
}

function cancelWindowClose(host) {
    host.closingAskedAt = 0;
    if (sessionIsKept) {
        // the app does not end after all
        sessionIsKept = false;
        sessionChanged();
    }
}

/**
 * @param {string} projectPath
 * @param {Tab} [exceptTab] a tab to leave out, Eg. the one that asks
 */
function findTabWithProject(projectPath, exceptTab) {
    return allTabs().find(tab => tab !== exceptTab && samePath(tab.projectPath, projectPath)) || null;
}

/**
 * The tab that takes a request of the OS to open files or folders: a second start of the app with arguments,
 * "Open With", a file dropped on the dock icon. It is the tab whose project holds the first of them; if no
 * project does, the active tab of the window the user used last, so that what opens shows up there.
 * @param {string[]} openPaths absolute paths, may be empty
 * @return {Tab|null} null if there is no tab
 */
function tabForOpenRequest(openPaths) {
    const first = openPaths && openPaths[0];
    let best = null;
    if (first) {
        const norm = p => {
            const resolved = path.resolve(p);
            return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
        };
        const target = norm(first);
        for (const tab of allTabs()) {
            if (!tab.projectPath) {
                continue;
            }
            const root = norm(tab.projectPath);
            const holds = target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
            if (holds && (!best || root.length > norm(best.projectPath).length)) {
                best = tab;
            }
        }
    }
    if (best) {
        return best;
    }
    const host = lastFocusedHost && !lastFocusedHost.win.isDestroyed() ? lastFocusedHost : null;
    return (host && host.active) || allTabs()[0] || null;
}

// How long a request of the OS to open something waits for the app to have a project window, and for the tabs
// that are starting to tell which folder they have open.
const OPEN_REQUEST_MAX_WAIT_MS = 15000;
const OPEN_REQUEST_POLL_MS = 50;

const openWaits = { maxMs: OPEN_REQUEST_MAX_WAIT_MS };

// The requests are handled one after the other, so that two requests for one folder do not open two tabs.
let openRequestQueue = Promise.resolve();

function waitUntil(isTrue, maxMs) {
    return new Promise((resolve) => {
        const deadline = Date.now() + maxMs;
        const check = () => {
            if (isTrue() || Date.now() >= deadline) {
                resolve();
                return;
            }
            setTimeout(check, OPEN_REQUEST_POLL_MS);
        };
        check();
    });
}

function hostForOpenRequest() {
    if (lastFocusedHost && !lastFocusedHost.win.isDestroyed()) {
        return lastFocusedHost;
    }
    for (const host of hosts) {
        if (!host.win.isDestroyed()) {
            return host;
        }
    }
    return null;
}

/**
 * Sends a request to open files to Phoenix in the tab. A tab that is still starting gets it when its Phoenix
 * listens (see openRequestsTakenBy).
 * @param {Tab} tab
 * @param {Object} payload of the 'single-instance' event: args, cwd
 */
function sendOpenRequestToTab(tab, payload) {
    if (tab.destroyed || tab.webContents.isDestroyed()) {
        return;
    }
    // targeted: this Phoenix instance is the one to act on it, see tabForOpenRequest
    const targeted = { ...payload, targeted: true };
    if (!tab.takesOpenRequests) {
        tab._openRequestsHeld.push(targeted);
        return;
    }
    tab.webContents.send('single-instance', targeted);
}

/**
 * Phoenix in the tab listens for requests to open files from now on. It does so once its project is loaded.
 * @param {Tab} tab
 */
function openRequestsTakenBy(tab) {
    tab.takesOpenRequests = true;
    const held = tab._openRequestsHeld;
    tab._openRequestsHeld = [];
    for (const payload of held) {
        if (!tab.webContents.isDestroyed()) {
            tab.webContents.send('single-instance', payload);
        }
    }
}

async function routeOpenRequest(openPaths, payload, options = {}) {
    // a drop on the tab strip of a window stays in that window
    const ownHost = () => (options.host && !options.host.win.isDestroyed() ? options.host : hostForOpenRequest());
    // A request can come while the app starts: there is no project window yet then.
    await waitUntil(() => !!hostForOpenRequest(), openWaits.maxMs);
    if (!hostForOpenRequest()) {
        return;
    }
    // files and folders mixed: only the files open. Folders only: the first one.
    const { files, folder } = pickWhatToOpen(openPaths);
    if (!folder && !files.length) {
        // The app was started again without anything to open, or with what does not exist. Phoenix in the
        // tab the user used last decides: it opens one more tab.
        const target = options.host ? null : tabForOpenRequest([]);
        if (target && target.takesOpenRequests) {
            sendOpenRequestToTab(target, payload);
        } else if (target) {
            // the app is still starting: one more start of it only shows the window
            focusTab(target);
        }
        return;
    }
    if (folder) {
        // A tab that is starting has not told its folder yet. Not waiting would open the folder a second time.
        await waitUntil(() => !allTabs().some(tab => !tab.projectPath && !tab.takesOpenRequests), openWaits.maxMs);
        const host = ownHost();
        if (!host) {
            return;
        }
        // shows the tab that has the folder open, else opens it in a new tab. Never in place of another project.
        const tab = await openProjectInTab(host, folder);
        if (tab && !tab.destroyed) {
            focusTab(tab);
        }
        return;
    }

    // the tab of the file that was named first is the one the user sees in the end
    let tabToShow = null;
    const filesOfTab = new Map();
    for (const file of files) {
        let tab;
        if (options.filesInTab instanceof Tab && !options.filesInTab.destroyed) {
            tab = options.filesInTab;
        } else if (options.filesInTab) {
            tab = ownHost() && ownHost().active;
        } else {
            tab = tabForOpenRequest([file]);
        }
        if (!tab) {
            continue;
        }
        if (!filesOfTab.has(tab)) {
            filesOfTab.set(tab, []);
        }
        filesOfTab.get(tab).push(file);
        if (!tabToShow) {
            tabToShow = tab;
        }
    }
    const executable = (payload && payload.args && payload.args[0]) || productName;
    for (const [tab, tabFiles] of filesOfTab) {
        sendOpenRequestToTab(tab, { args: [executable, ...tabFiles], cwd: '' });
    }
    if (tabToShow && !tabToShow.destroyed) {
        focusTab(tabToShow);
    }
}

/**
 * A request of the OS to open files or folders: a second start of the app with arguments, "Open With", a file
 * dropped on the dock icon. The shell decides where each of them opens and brings that tab to the front.
 * - files and folders mixed: only the files open. Folders only: the first one (see open-paths.js).
 * - a folder: the tab that has it open, in whichever window; else a new tab in the window the user used last.
 *   It never takes the place of the project of another tab.
 * - a file: the tab whose project holds it; else the active tab of the window the user used last.
 * - nothing that exists: Phoenix in the tab the user used last gets the request as it is.
 * @param {string[]} openPaths absolute paths, may be empty
 * @param {Object} payload of the 'single-instance' event: args, cwd
 * @param {Object} [options]
 * @param {Host} [options.host] the window that new tabs open in. Default: the window the user used last.
 * @param {Tab|boolean} [options.filesInTab] files open in this tab, or with true in the active tab of that
 *     window, whichever project holds them. For files dropped on the tab strip.
 * @return {Promise} resolves when the request is handled
 */
function handleOpenRequest(openPaths, payload, options) {
    openRequestQueue = openRequestQueue
        .then(() => routeOpenRequest(openPaths, payload, options))
        .catch(err => console.error('Could not handle the request to open', openPaths, err));
    return openRequestQueue;
}

function setOpenWaitsForTest(values) {
    openWaits.maxMs = OPEN_REQUEST_MAX_WAIT_MS;
    Object.assign(openWaits, values);
}

function findTabWithProjectOfUrl(url) {
    const projectPath = projectPathFromPhoenixUrl(url);
    return projectPath ? findTabWithProject(projectPath) : null;
}

function availableMemoryMB() {
    try {
        if (process.platform === 'linux') {
            // MemAvailable counts the cache the kernel gives back on demand. "Free" is always low in Linux.
            const match = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
            if (match) {
                return Number(match[1]) / 1024;
            }
        } else if (process.platform === 'darwin') {
            // as in Linux, free alone is always low: add what macOS gives back on demand
            const out = execFileSync('vm_stat', { encoding: 'utf8' });
            const pageSize = Number((/page size of (\d+) bytes/.exec(out) || [])[1]) || 4096;
            let pages = 0;
            for (const name of ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable']) {
                const match = new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(out);
                pages += match ? Number(match[1]) : 0;
            }
            return pages * pageSize / 1048576;
        }
    } catch (err) {
        console.error('Could not read the available memory:', err);
    }
    return os.freemem() / 1048576;
}

/**
 * The tab limit: a few tabs always open, more only while the machine has free memory, never more than the
 * label registry allows. Shows the message to the user if the tab should not open.
 * @return {Promise<boolean>} true if one more tab can open
 */
async function canOpenOneMoreTab(host) {
    const { hasFreePhoenixWindowLabel } = windowIpc();
    if (!hasFreePhoenixWindowLabel()) {
        await dialog.showMessageBox(host.win, {
            type: 'warning', title: productName, message: STRINGS.MAX_TABS_TITLE, detail: STRINGS.MAX_TABS_MESSAGE
        });
        return false;
    }
    if (allTabs().length < TABS_WITHOUT_MEMORY_CHECK || availableMemoryMB() >= FREE_MEMORY_NEEDED_FOR_TAB_MB) {
        return true;
    }
    const answer = await dialog.showMessageBox(host.win, {
        type: 'warning', title: productName, message: STRINGS.LOW_MEMORY_TITLE, detail: STRINGS.LOW_MEMORY_MESSAGE,
        buttons: [STRINGS.CANCEL, STRINGS.OPEN_ANYWAY], defaultId: 0, cancelId: 0
    });
    return answer.response === 1;
}

/**
 * Opens a folder in a new tab of the window, or shows the tab that already has it. A project is open in one
 * tab at most.
 * @return {Promise<Tab|null>} null if the tab limit said no
 */
async function openProjectInTab(host, projectPath) {
    const existing = projectPath && findTabWithProject(projectPath);
    if (existing) {
        focusTab(existing);
        return existing;
    }
    if (!(await canOpenOneMoreTab(host))) {
        return null;
    }
    return addTab(host, { projectPath });
}

/**
 * Opens a folder in a new project window, or shows the tab that already has it.
 * @param {Host} fromHost the window the request came from; the new window opens a little off it
 * @param {string} projectPath
 * @param {boolean} [allowDuplicate] open the window even if a tab has the folder open. For the default
 * project, which File > New Window opens every time.
 * @return {Promise<Tab|null>} null if the tab limit said no
 */
async function openProjectInNewWindow(fromHost, projectPath, allowDuplicate) {
    const existing = !allowDuplicate && projectPath && findTabWithProject(projectPath);
    if (existing) {
        focusTab(existing);
        return existing;
    }
    if (!(await canOpenOneMoreTab(fromHost))) {
        return null;
    }
    const from = fromHost.win.getNormalBounds();
    const host = createHost({ x: from.x + 40, y: from.y + 40, width: from.width, height: from.height });
    return addTab(host, { projectPath });
}

// The folder of the default project, as Phoenix reported it with 'set-tab-info'. Not known until the first
// Phoenix instance has loaded.
let defaultProjectPath = null;

function setDefaultProjectPath(projectPath) {
    defaultProjectPath = projectPath || null;
    tabSession.setDefaultProject(defaultProjectPath);
}

/**
 * The + button of the strip: a new tab with the default project. No folder dialog. The default project can
 * be open in any number of tabs, so this always adds a tab.
 * @return {Promise<Tab|null>} null if the tab limit said no
 */
async function openDefaultProjectInTab(host) {
    if (!(await canOpenOneMoreTab(host))) {
        return null;
    }
    return addTab(host, { projectPath: defaultProjectPath });
}

async function pickFolderAndOpenInTab(host) {
    const result = await dialog.showOpenDialog(host.win, {
        title: STRINGS.OPEN_PROJECT_TITLE,
        properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) {
        return;
    }
    await openProjectInTab(host, result.filePaths[0]);
}

/**
 * Closes the tab without asking its Phoenix instance, as a task manager would: for a tab that is stuck. The
 * user is asked first, as unsaved changes are lost. The shell stops the node process of the tab.
 * @return {Promise<boolean>} true if the tab was closed
 */
async function forceCloseTab(tab) {
    if (tab.destroyed) {
        return false;
    }
    const answer = await dialog.showMessageBox(tab.host.win, {
        type: 'warning', title: productName,
        message: STRINGS.FORCE_CLOSE_TAB_TITLE.replace('{0}', tab.title),
        detail: STRINGS.FORCE_CLOSE_TAB_MESSAGE,
        buttons: [STRINGS.CANCEL, STRINGS.FORCE_CLOSE], defaultId: 0, cancelId: 0
    });
    if (answer.response !== 1 || tab.destroyed) {
        return false;
    }
    destroyTab(tab);
    return true;
}

function showTabContextMenu(host, tab) {
    const index = host.tabs.indexOf(tab);
    const others = host.tabs.filter(other => other !== tab);
    const toRight = host.tabs.slice(index + 1);
    Menu.buildFromTemplate([
        { label: STRINGS.CLOSE_TAB, click: () => requestCloseTab(tab) },
        { label: STRINGS.CLOSE_OTHER_TABS, enabled: others.length > 0, click: () => closeTabs(host, others) },
        {
            label: STRINGS.CLOSE_TABS_TO_RIGHT, enabled: toRight.length > 0,
            click: () => closeTabs(host, toRight)
        },
        // the last resort, for a tab that does not answer: no question to its page
        { label: STRINGS.FORCE_CLOSE_TAB, click: () => forceCloseTab(tab) },
        { type: 'separator' },
        // moving the only tab of a window to a new window would change nothing
        { label: STRINGS.MOVE_TAB_TO_NEW_WINDOW, enabled: host.tabs.length > 1, click: () => moveTabToNewWindow(tab) },
        ...Array.from(hosts).filter(other => other !== host && !other.win.isDestroyed()).map(other => ({
            label: STRINGS.MOVE_TAB_TO_WINDOW.replace('{0}', (other.active && other.active.title) || other.win.getTitle()),
            click: () => moveTabToHost(tab, other)
        }))
    ]).popup({ window: host.win });
}

function showAllTabsMenu(host, position) {
    Menu.buildFromTemplate(host.tabs.map(tab => ({
        label: (tab.hasUnsavedChanges ? '\u25cf ' : '') + tab.title +
            (aiStatusText(tab) ? ' \u2014 ' + aiStatusText(tab) : ''),
        type: 'checkbox',
        checked: tab === host.active,
        click: () => activate(host, tab)
    }))).popup({ window: host.win, ...position });
}

/**
 * The calls of the strip page. Each one checks that the sender is the strip of a project window.
 */
function registerStripIpcHandlers() {
    function stripHost(event) {
        const host = hostOfStrip(event.sender);
        if (!host) {
            throw new Error('Blocked tab strip IPC from a page that is not a tab strip');
        }
        // the user is doing something else in the window, a window close that waits on a prompt is over
        cancelWindowClose(host);
        return host;
    }
    function stripTab(host, id) {
        return host.tabs.find(tab => tab.label === id) || null;
    }
    function refocusActiveTab(host) {
        if (host.active && !host.win.isDestroyed() && host.win.isFocused()) {
            host.active.webContents.focus();
        }
    }

    ipcMain.on('tab-problem-action', (event, action) => {
        const host = problemViewHosts.get(event.sender.id);
        if (!host) {
            throw new Error('Blocked tab problem IPC from a page that is not the card of a tab');
        }
        onProblemCardAction(host, action);
    });
    ipcMain.on('tab-strip-activate', (event, id) => {
        const host = stripHost(event);
        const tab = stripTab(host, id);
        if (tab) {
            activate(host, tab);
        }
        refocusActiveTab(host);
    });
    // Files and folders dropped on the strip: a folder opens in a new tab of this window (or its tab is shown),
    // a file opens in the tab it was dropped on, which becomes the active one; dropped beside the tabs, in the
    // tab that is active in this window.
    ipcMain.on('tab-strip-drop', (event, paths, onTabId) => {
        const host = stripHost(event);
        const onTab = typeof onTabId === 'string' ? stripTab(host, onTabId) : null;
        const openPaths = (Array.isArray(paths) ? paths : [])
            .filter(item => typeof item === 'string' && path.isAbsolute(item));
        if (openPaths.length) {
            handleOpenRequest(openPaths, { args: [productName, ...openPaths], cwd: '' },
                { host, filesInTab: onTab || true })
                .catch(err => console.error('Could not open what was dropped on the tab strip', err));
        }
    });
    ipcMain.on('tab-strip-close', (event, id) => {
        const host = stripHost(event);
        const tab = stripTab(host, id);
        if (tab) {
            requestCloseTab(tab);
        }
        refocusActiveTab(host);
    });
    // the updater chip: 'open' shows the updater page in this window, 'close' hides it again
    ipcMain.on('tab-strip-updater', (event, action) => {
        const host = hostOfStrip(event.sender);
        if (!host || host.heldForInstall) {
            return;
        }
        if (action === 'open') {
            cancelWindowClose(host);
            appUpdater().show(host);
        } else if (action === 'close' && appUpdater().isShownIn(host)) {
            appUpdater().hide();
        }
    });

    ipcMain.on('tab-strip-add', (event) => {
        const host = stripHost(event);
        if (host.heldForInstall) {
            return;
        }
        openDefaultProjectInTab(host).catch(err => console.error('Could not open a project tab:', err));
    });
    ipcMain.on('tab-strip-reorder', (event, ids) => {
        const host = stripHost(event);
        if (!Array.isArray(ids)) {
            return;
        }
        const position = tab => {
            const index = ids.indexOf(tab.label);
            return index === -1 ? ids.length : index;
        };
        host.tabs.sort((a, b) => position(a) - position(b));
        sendState(host);
        refocusActiveTab(host);
    });
    ipcMain.on('tab-strip-context-menu', (event, id) => {
        const host = stripHost(event);
        const tab = stripTab(host, id);
        if (tab) {
            showTabContextMenu(host, tab);
        }
    });
    ipcMain.on('tab-strip-all-tabs-menu', (event, position) => {
        const host = stripHost(event);
        const at = position && Number.isFinite(position.x) && Number.isFinite(position.y)
            ? { x: Math.round(position.x), y: Math.round(position.y) }
            : {};
        showAllTabsMenu(host, at);
    });
    ipcMain.on('tab-strip-size', (event, width, height) => {
        // not stripHost(): the page tells its size by itself, which is no sign that the user does something
        // else in the window
        const host = hostOfStrip(event.sender);
        if (!host || !(width > 0 && height > 0)) {
            return;
        }
        host.pageSize = { width, height, zoom: event.sender.getZoomFactor() };
        layout(host);
    });
    ipcMain.on('tab-strip-window', (event, action) => {
        const win = stripHost(event).win;
        if (action === 'minimize') {
            win.minimize();
        } else if (action === 'maximize') {
            if (win.isMaximized()) {
                win.unmaximize();
            } else {
                win.maximize();
            }
        } else if (action === 'close') {
            win.close();
        }
    });
}

// ---- The session: the windows and tabs that the next start of the app opens again (see tab-session.js) ----
//
// It is what is open right now, and is written a moment after each change, so that it is there after a crash
// too. A window that the user closes while another one stays open leaves the session. When the app ends (its
// last window is closed, or it is quit with several windows open) the session is kept as it was before the
// tabs began to close.

const SESSION_SAVE_DELAY_MS = 400;
let sessionSaveTimer = null;
// true while the windows close because the app ends: the session is not written then
let sessionIsKept = false;

/**
 * @param {boolean} withClosingWindows also the windows that are being closed. Without it they are left out:
 *     a window that is closed while others stay is not part of the session.
 */
function sessionNow(withClosingWindows) {
    const ordered = Array.from(hosts).sort((a, b) => (b === lastFocusedHost) - (a === lastFocusedHost));
    const windows = [];
    for (const host of ordered) {
        if (host.win.isDestroyed() || (host.closingAskedAt && !withClosingWindows)) {
            continue;
        }
        // a tab that has not told its folder yet has nothing to open again
        const tabs = host.tabs.filter(tab => !tab.destroyed && tab.projectPath);
        if (!tabs.length) {
            continue;
        }
        windows.push({
            bounds: host.win.getNormalBounds(),
            isMaximized: host.win.isMaximized(),
            active: Math.max(0, tabs.indexOf(host.active)),
            tabs: tabs.map(tab => tab.projectPath)
        });
    }
    return { windows };
}

function saveSessionNow(withClosingWindows) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
    const session = sessionNow(withClosingWindows);
    // With no tab left the app is about to end: the last session that had one stays.
    if (session.windows.length) {
        tabSession.save(session);
    }
}

/** Something that is part of the session may have changed: it is written soon. */
function sessionChanged() {
    if (sessionIsKept || sessionSaveTimer) {
        return;
    }
    sessionSaveTimer = setTimeout(() => {
        sessionSaveTimer = null;
        if (!sessionIsKept) {
            saveSessionNow(false);
        }
    }, SESSION_SAVE_DELAY_MS);
}

/**
 * The app is about to end: the session is written as it is now, with every window, and not written again
 * while the tabs close. A close that the user cancels ends this (see cancelWindowClose).
 */
function keepSessionAsItIs() {
    if (sessionIsKept) {
        return;
    }
    saveSessionNow(true);
    sessionIsKept = true;
}

/**
 * Opens the windows and tabs of the last session. In each window only the tab that was the active one loads
 * Phoenix; the others load it when the user goes to them.
 * @param {{windows: Object[]}} session from tabSession.load()
 * @param {string[]} flags arguments of the app that are no files or folders; the first Phoenix instance
 *     gets them as its command line
 * @return {Host} the window the user used last
 */
function openSession(session, flags) {
    const { boundsOnADisplay } = require('./window-state');
    let firstHost = null;
    for (const savedWindow of session.windows) {
        const host = createHost(savedWindow.bounds ? boundsOnADisplay(savedWindow.bounds) : undefined);
        if (savedWindow.isMaximized) {
            host.win.maximize();
        }
        savedWindow.tabs.forEach((projectPath, index) => {
            const isActive = index === savedWindow.active;
            const options = { projectPath, lazy: !isActive };
            if (isActive && !firstHost) {
                // the first Phoenix instance of the app, as the first tab of a start without a session is
                options.label = 'main';
                options.url = phoenixUrlForProject(projectPath, flags);
            }
            addTab(host, options);
        });
        firstHost = firstHost || host;
    }
    firstHost.win.focus();
    lastFocusedHost = firstHost;
    return firstHost;
}

let reopenAnswerForTest = null;

/**
 * The last run did not end by a quit (a crash, a kill, a power cut). What was open may be the reason, so the
 * user is asked before it is opened again.
 * @return {Promise<boolean>} true to open the session again
 */
async function askToReopenSession() {
    if (reopenAnswerForTest) {
        return reopenAnswerForTest();
    }
    const answer = await dialog.showMessageBox({
        type: 'question',
        buttons: [STRINGS.REOPEN_SESSION_CONFIRM, STRINGS.REOPEN_SESSION_START_FRESH],
        defaultId: 0,
        cancelId: 0,
        message: STRINGS.REOPEN_SESSION_TITLE,
        detail: STRINGS.REOPEN_SESSION_MESSAGE
    });
    return answer.response === 0;
}

/** For the checks of the shell: answers the question of askToReopenSession in place of the user. */
function setReopenAnswerForTest(answer) {
    reopenAnswerForTest = answer;
}

/**
 * Creates the first project window of the app. With a session of the last run, its windows and tabs are
 * opened again; else one window with one tab ('main').
 * @param {Object} windowOptions as returned by getWindowOptions() of window-state.js
 * @param {Object} [options]
 * @param {string[]} [options.flags] see openSession
 * @return {Promise<{host: Host, restored: boolean}>} restored: the shell gave the first Phoenix its command
 *     line (the last session was opened again, or the default project after a run that ended unexpectedly).
 *     What the app was started with is then for the shell to open, see handleOpenRequest.
 */
async function createFirstWindow(windowOptions, options = {}) {
    // the language of the last run, until Phoenix reports its own
    shellStrings.loadSaved();
    const last = tabSession.load();
    let session = last.reopenWanted ? last.session : null;
    let startFresh = false;
    if (session && last.endedUnexpectedly && !(await askToReopenSession())) {
        // What was open may be why the last run ended. It is not opened, and not lost either.
        tabSession.keepCopy();
        session = null;
        startFresh = true;
    }
    tabSession.markRunning(true);
    if (session) {
        return { host: openSession(session, options.flags || []), restored: true };
    }
    const { _wasMaximized, minWidth, minHeight, ...bounds } = windowOptions;
    const host = createHost(bounds);
    if (_wasMaximized) {
        host.win.maximize();
    }
    if (startFresh && last.defaultProject) {
        // Not the project that Phoenix had open last, which may be why the last run ended. Phoenix gets its
        // command line from the shell here, so the shell opens what the app was started with (restored).
        addTab(host, { label: 'main', projectPath: last.defaultProject,
            url: phoenixUrlForProject(last.defaultProject, options.flags || []) });
        return { host, restored: true };
    }
    addTab(host, { label: 'main', url: phoenixLoadURL });
    return { host, restored: false };
}

module.exports = {
    isHostWindow,
    isPhoenixEditorUrl,
    registerStripIpcHandlers,
    createFirstWindow,
    createHost,
    addTab,
    tabOf,
    allTabs,
    activate,
    activateRelative,
    moveTabToHost,
    moveTabToNewWindow,
    setTabZoom,
    focusTab,
    requestCloseTab,
    destroyTab,
    forceCloseTab,
    cancelWindowClose,
    restoreHiddenTab,
    closesOutOfSight,
    setCloseWaitsForTest,
    openProjectInTab,
    openProjectInNewWindow,
    openDefaultProjectInTab,
    setDefaultProjectPath,
    findTabWithProject,
    findTabWithProjectOfUrl,
    tabForOpenRequest,
    handleOpenRequest,
    keepSessionAsItIs,
    setReopenAnswerForTest,
    openRequestsTakenBy,
    setOpenWaitsForTest,
    quitAll,
    closeAllWindows,
    layout,
    refreshAllStrips,
    canOpenOneMoreTab,
    sendState,
    setAiStatus,
    setTabProblem,
    reloadTabWithProblem,
    removeProblemViews: () => hosts.forEach(removeProblemView),
    setStrings,
    setWindowTitleFromActiveTab,
    getLastFocusedHost: () => lastFocusedHost
};
