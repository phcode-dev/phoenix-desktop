/**
 * Test launcher for project tabs. Not part of the app: kept out of installers by electron-builder.config.js.
 * Starts the real shell (../main.js) with project tabs on, an isolated profile and app data folder and an
 * in-memory keychain, so it can run next to an installed or a dev Phoenix.
 *
 *   node_modules/electron/dist/electron test-tabs/run-isolated.js --data=<dir> [--scenario=<outDir>] [--tabs=a,b]
 *
 * --scenario runs the checks below, writes results.json and screenshots to outDir and quits the app.
 * --steps=word,word runs only the steps with one of the words in their name (and the setup steps).
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

function arg(name, fallback) {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
}
const DATA_DIR = arg('data');
if (!DATA_DIR) {
    console.error('--data=<dir> is required');
    process.exit(2);
}
fs.mkdirSync(DATA_DIR, { recursive: true });
// the updater page does nothing on its own (no check, no download): the steps drive it
process.env.PHOENIX_UPDATER_TEST = '1';
process.env.XDG_DATA_HOME = path.join(DATA_DIR, 'xdg-data');
fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
if (process.platform === 'win32') {
    process.env.LOCALAPPDATA = process.env.XDG_DATA_HOME;
}
if (process.platform === 'darwin') {
    process.env.HOME = path.join(DATA_DIR, 'home');
    fs.mkdirSync(path.join(process.env.HOME, 'Documents'), { recursive: true });
}

const fakeKeys = new Map();
require.cache[require.resolve('keytar')] = {
    id: require.resolve('keytar'), filename: require.resolve('keytar'), loaded: true,
    exports: {
        getPassword: async (s, a) => fakeKeys.get(`${s}|${a}`) || null,
        setPassword: async (s, a, p) => { fakeKeys.set(`${s}|${a}`, p); },
        deletePassword: async (s, a) => fakeKeys.delete(`${s}|${a}`),
        findCredentials: async () => []
    }
};

const { app, BrowserWindow } = require('electron');
app.setPath('userData', path.join(DATA_DIR, 'profile'));

const SCENARIO_DIR = arg('scenario');
const TABS = (arg('tabs', '') || '').split(',').filter(Boolean);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// platform path -> Phoenix virtual path
const vfs = p => '/tauri' + (process.platform === 'win32' ? '/' + p.replace(/\\/g, '/').replace(':', '') : p);
const log = (...a) => console.log('[scenario]', ...a);

function phnodeCount() {
    if (process.platform === 'win32') {
        try {
            const out = execFileSync('powershell', ['-NoProfile', '-Command',
                `Get-CimInstance Win32_Process -Filter "Name='phnode.exe'" | ForEach-Object { "$($_.ParentProcessId)" }`],
            { encoding: 'utf8' });
            return out.split('\n').filter(l => Number(l.trim()) === process.pid).length;
        } catch (e) { return -1; }
    }
    try {
        const out = execFileSync('ps', ['-eo', 'ppid=,args='], { encoding: 'utf8' });
        return out.split('\n').map(l => l.trim().split(/\s+/)).filter(p => Number(p[0]) === process.pid && /phnode/.test(p[1] || '')).length;
    } catch (e) { return -1; }
}

const READY = `!!(window.isNodeReady && document.querySelector('.main-view') &&
    !document.querySelector('.main-view').classList.contains('forced-hidden') &&
    document.querySelector('#project-files-container li'))`;
async function waitReady(tab, timeoutMs = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        let ok = false;
        try { ok = await tab.webContents.executeJavaScript(READY, true); } catch (e) { /* not there yet */ }
        if (ok) { return Date.now() - start; }
        await sleep(50);
    }
    return -1;
}
async function waitFor(fn, timeoutMs = 20000, quiet = false) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await fn()) { return true; }
        await sleep(30);
    }
    if (!quiet) {
        // said in the log, so that a step that is slow or fails shows which of its conditions did not come
        log(`waited ${timeoutMs} ms in vain for: ${String(fn).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    return false;
}
/**
 * For what must not happen (a tab that may not close, an install that may not run): watches for it for the
 * given time. There is no condition to wait for here, so the time is fixed.
 * @return {Promise<boolean>} true if it did not happen
 */
async function staysAway(fn, watchMs) {
    return !(await waitFor(fn, watchMs, true));
}
/**
 * Waits for a condition, as awaitsFor of the Phoenix tests does: throws with the message if it does not come
 * true in time. The steps wait with this or with waitFor, never for a fixed time: a slow machine then only
 * takes longer, and a fast one does not wait for nothing.
 */
async function awaitsFor(pollFn, message, timeoutMs = 2000, pollInterval = 30) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await pollFn()) { return; }
        await sleep(pollInterval);
    }
    throw new Error('awaitsFor timed out waiting for ' + message);
}

async function runScenario() {
    const projectTabs = require('../project-tabs');
    const out = { when: new Date().toISOString(), platform: process.platform, steps: {}, stepSeconds: {} };
    fs.mkdirSync(SCENARIO_DIR, { recursive: true });
    const save = () => fs.writeFileSync(path.join(SCENARIO_DIR, 'results.json'), JSON.stringify(out, null, 2));
    // --steps=crash,stuck runs only the steps with one of these words in their name, and the steps that set
    // things up for the others. Without it, all steps run: do that before a change is handed over.
    const onlySteps = (arg('steps') || '').split(',').map(word => word.trim().toLowerCase()).filter(Boolean);
    const SETUP_STEPS = ['first tab', 'open projects in new tabs', 'close the window: every tab is asked'];
    const step = async (name, fn) => {
        const wanted = !onlySteps.length || SETUP_STEPS.some(setup => name.startsWith(setup)) ||
            onlySteps.some(word => name.toLowerCase().includes(word));
        if (!wanted) {
            return;
        }
        const startedAt = Date.now();
        try { out.steps[name] = await fn(); } catch (e) { out.steps[name] = { error: String(e && e.stack || e) }; }
        // how long each step took, to see where the time of a run goes
        out.stepSeconds[name] = Math.round((Date.now() - startedAt) / 100) / 10;
        log(`${name} (${out.stepSeconds[name]} s):`, JSON.stringify(out.steps[name]).slice(0, 700));
        save();
    };
    const js = (tab, code) => tab.webContents.executeJavaScript(code, true);
    const stripJs = (host, code) => host.win.webContents.executeJavaScript(code, true);
    // The page is busy for ever from here: it cannot answer a close request. Waits until it has stopped to react.
    const makeStuck = async tab => {
        tab.webContents.executeJavaScript('setTimeout(() => { for (;;) {} }, 0); 1', true);
        const reacts = () => Promise.race([
            tab.webContents.executeJavaScript('1', true).then(() => true, () => true),
            new Promise(resolve => setTimeout(() => resolve(false), 500))
        ]);
        await awaitsFor(async () => !(await reacts()), 'the page of ' + tab.label + ' to stop reacting', 20000);
    };
    const shot = async (host, name) => {
        const isX11 = process.platform === 'linux' &&
            (app.commandLine.getSwitchValue('ozone-platform') === 'x11' || process.env.XDG_SESSION_TYPE === 'x11');
        if (isX11) {
            const xid = '0x' + host.win.getNativeWindowHandle().readUInt32LE(0).toString(16);
            try { execFileSync('import', ['-window', xid, path.join(SCENARIO_DIR, name)]); return name; } catch (e) { return String(e).slice(0, 200); }
        }
        if (process.platform === 'win32') {
            const { screen } = require('electron');
            const px = screen.dipToScreenRect(host.win, host.win.getBounds());
            const file = path.join(SCENARIO_DIR, name);
            const ps = `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap(${px.width}, ${px.height});` +
                `$g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${px.x}, ${px.y}, 0, 0, $b.Size);` +
                `$b.Save('${file.replace(/'/g, "''")}'); $g.Dispose(); $b.Dispose()`;
            try { execFileSync('powershell', ['-NoProfile', '-Command', ps]); return name; } catch (e) { return String(e).slice(0, 200); }
        }
        // a picture is an aid only: a window that has not painted yet cannot give one, which fails no step
        try {
            const img = await host.win.webContents.capturePage();
            fs.writeFileSync(path.join(SCENARIO_DIR, name), img.toPNG());
            return name + ' (strip page only)';
        } catch (e) { return String(e).slice(0, 200); }
    };
    const stripWidth = host => stripJs(host, 'window.innerWidth');
    // resizes the window and waits until its strip page has the new width
    const resizeTo = async (host, width, height) => {
        const before = await stripWidth(host);
        host.win.setSize(width, height);
        await waitFor(async () => (await stripWidth(host)) !== before, 5000);
    };
    const stripTabs = host => stripJs(host, `Array.from(document.querySelectorAll('.ptab')).map(e =>
        ({ id: e.dataset.id, label: e.querySelector('.ptab-label').textContent, active: e.classList.contains('ptab--active'),
           width: Math.round(e.getBoundingClientRect().width) }))`);

    await waitFor(() => projectTabs.allTabs().length > 0);
    const host = projectTabs.getLastFocusedHost();
    const main = projectTabs.allTabs()[0];

    await step('first tab', async () => ({
        readyMs: await waitReady(main),
        label: await js(main, 'window.electronAPI.getCurrentWindowLabel()'),
        isProjectTab: await js(main, 'window.electronAPI.isProjectTab()'),
        hasCloseHandler: main.hasCloseHandler,
        windowTitle: host.win.getTitle(),
        tabTitle: main.title,
        projectPath: main.projectPath, projectName: main.projectName,
        strip: await stripTabs(host),
        browserWindows: BrowserWindow.getAllWindows().length,
        tabBounds: main.view.getBounds(), content: host.win.getContentSize(),
        shot: await shot(host, '1-first-tab.png')
    }));

    await step('the text of the strip comes from Phoenix', async () => {
        const tips = () => stripJs(host, `['.ptab-btn--list', '.ptab-btn--add', '.caption [data-action="minimize"]',
            '.caption [data-action="maximize"]', '.caption [data-action="close"]'].map(s => document.querySelector(s).title)`);
        const atBoot = await tips();
        const sentByPhoenix = await js(main, `Object.keys(brackets.getModule("strings")).filter(k => k.startsWith("DESKTOP_")).length`);
        // only known keys are taken, and no text that is too long; a key that is not sent is English
        await js(main, `Phoenix.app.setProjectTabStrings({ NEW_TAB: 'Neuer Tab', WINDOW_CLOSE: 'x'.repeat(400), NOT_A_KEY: 'x' }, 'de')`);
        await waitFor(async () => (await tips())[1] === 'Neuer Tab');
        const translated = await tips();
        const savedFile = path.join(require('../main-fs-ipc').getAppDataDir(), 'shell-strings.json');
        const saved = JSON.parse(fs.readFileSync(savedFile, 'utf8'));
        const savedForNextStart = { locale: saved.locale, NEW_TAB: saved.strings.NEW_TAB, keys: Object.keys(saved.strings).length };
        await js(main, `Phoenix.app.setProjectTabStrings({}, brackets.getLocale())`);
        await waitFor(async () => (await tips())[1] === 'New Tab');
        return { atBoot, sentByPhoenix, translated, savedForNextStart, rootKeys: Object.keys(require('../nls/root.json')).length };
    });

    const opened = [];
    await step('open projects in new tabs', async () => {
        // the tabs load side by side, as they do when a window with several tabs is opened again
        for (const p of TABS) {
            opened.push(await projectTabs.openProjectInTab(host, p));
        }
        const r = await Promise.all(opened.map(async tab => ({ label: tab.label, readyMs: await waitReady(tab),
            title: tab.title, projectInPage: await js(tab, `document.querySelector('#project-title').textContent.trim()`) })));
        // the strip and the instance count have every tab
        const count = projectTabs.allTabs().length;
        await waitFor(async () => (await stripTabs(host)).length === count &&
            (await js(main, 'Phoenix.app.getPhoenixInstanceCount()')) === count, 10000);
        return { tabs: r, labels: await js(main, 'window.electronAPI.getWindowLabels()'),
            instanceCount: await js(main, 'Phoenix.app.getPhoenixInstanceCount()'),
            mainIsPrimary: await js(main, 'Phoenix.app.isPrimaryDesktopPhoenixWindow()'),
            strip: await stripTabs(host), phnode: phnodeCount(), windowTitle: host.win.getTitle(),
            shot: await shot(host, '2-three-tabs.png') };
    });

    await step('same project again focuses its tab', async () => {
        if (!TABS.length) { return 'skipped'; }
        projectTabs.activate(host, main);
        const before = projectTabs.allTabs().length;
        const tab = await projectTabs.openProjectInTab(host, TABS[0]);
        return { sameTab: tab === opened[0], tabsBefore: before, tabsAfter: projectTabs.allTabs().length,
            active: host.active.label };
    });

    await step('switch from the strip, visibility', async () => {
        await stripJs(host, `document.querySelector('.ptab[data-id="main"]').click()`);
        await waitFor(async () => host.active === main && (await js(main, 'document.visibilityState')) === 'visible', 5000);
        const r = { active: host.active.label, mainVisible: await js(main, 'document.visibilityState') };
        if (opened[0]) { r.otherVisible = await js(opened[0], 'document.visibilityState'); }
        return r;
    });

    await step('hidden tab timers with throttling off', async () => {
        if (!opened[0]) { return 'skipped'; }
        return js(opened[0], `new Promise(r => { let i = 0; const iv = setInterval(() => i++, 10);
            setTimeout(() => { clearInterval(iv); r({ visibility: document.visibilityState, ticksIn1s: i }); }, 1000); })`);
    });

    await step('project switch stays in the tab; dialog if another tab has the project', async () => {
        const extra = arg('extra');
        if (!extra || !opened.length) { return 'skipped'; }
        const PM = `brackets.getModule("project/ProjectManager")`;
        const title = tab => js(tab, `document.querySelector('#project-title').textContent.trim()`);
        const dialogButtons = tab => js(tab, `Array.from(document.querySelectorAll('.modal.instance .dialog-button')).map(b => b.dataset.buttonId)`);
        const click = (tab, id) => js(tab, `document.querySelector('.modal.instance .dialog-button[data-button-id="${id}"]').click(); 1`);
        const other = opened[opened.length - 1];
        const otherPath = other.projectPath;
        const r = { tabsBefore: projectTabs.allTabs().length, mainBefore: await title(main) };
        // 1. a project that no tab has: opens here, no new tab, no dialog
        projectTabs.activate(host, main);
        js(main, `${PM}.openProject(${JSON.stringify(vfs(extra))}); 1`);
        await waitFor(async () => (await title(main)) !== r.mainBefore, 15000);
        r.afterSwitch = { main: await title(main), tabs: projectTabs.allTabs().length, mainProjectPath: main.projectPath };
        // 2. a project that another tab has: dialog; "switch" shows that tab and this one keeps its project
        r.otherPath = otherPath; r.otherVfs = vfs(otherPath);
        js(main, `${PM}.openProject(${JSON.stringify(vfs(otherPath))}); 1`);
        r.dialogShown = await waitFor(async () => (await dialogButtons(main)).includes('switchToProjectTab'), 8000);
        r.buttons = await dialogButtons(main);
        r.shot = await shot(host, '8-open-in-other-tab-dialog.png');
        await click(main, 'switchToProjectTab');
        await waitFor(() => host.active === other, 10000);
        r.afterSwitchToTab = { active: host.active.label, expected: other.label, main: await title(main), tabs: projectTabs.allTabs().length };
        // 3. the same, "open here": this tab gets the project too
        projectTabs.activate(host, main);
        js(main, `${PM}.openProject(${JSON.stringify(vfs(otherPath))}); 1`);
        await waitFor(async () => (await dialogButtons(main)).includes('openProjectHere'), 8000);
        await click(main, 'openProjectHere');
        await waitFor(async () => (await title(main)) === (await title(other)), 15000);
        r.afterOpenHere = { main: await title(main), other: await title(other), active: host.active.label, tabs: projectTabs.allTabs().length };
        return r;
    });

    await step('move a tab to a new window and back, Phoenix keeps running', async () => {
        if (host.tabs.length < 2) { return 'skipped'; }
        const windows = () => BrowserWindow.getAllWindows().filter(w => projectTabs.isHostWindow(w)).length;
        const tab = host.tabs[host.tabs.length - 1];
        await js(tab, `window.__moveMarker = 'kept'; 1`);
        const r = { before: { tabs: projectTabs.allTabs().length, windows: windows(), hostTabs: host.tabs.length } };
        const target = projectTabs.moveTabToNewWindow(tab);
        await waitFor(() => windows() === r.before.windows + 1 && target.tabs.includes(tab) && target.active === tab &&
            target.win.isVisible() && tab.view.getBounds().width > 0, 10000);
        // the strip of the new window is loaded and lists the tab
        await waitFor(async () => (await stripTabs(target).catch(() => [])).some(t => t.id === tab.label), 10000);
        r.moved = { tabs: projectTabs.allTabs().length, windows: windows(), hostTabs: host.tabs.length,
            targetTabs: target.tabs.map(t => t.label), targetActive: target.active.label, hostActive: host.active && host.active.label,
            marker: await js(tab, 'window.__moveMarker'), tabBounds: tab.view.getBounds(),
            isProjectTab: await js(tab, 'window.electronAPI.isProjectTab()'),
            labels: await js(main, 'window.electronAPI.getWindowLabels()'), phnode: phnodeCount(),
            shot: await shot(target, '9-moved-tab-window.png') };
        projectTabs.moveTabToHost(tab, host);
        await waitFor(() => host.tabs.includes(tab) && windows() === r.before.windows, 10000);
        r.back = { tabs: projectTabs.allTabs().length, windows: windows(), hostTabs: host.tabs.length,
            active: host.active.label, marker: await js(tab, 'window.__moveMarker'), phnode: phnodeCount() };
        return r;
    });

    await step('next / previous project tab commands and menu items', async () => {
        projectTabs.activate(host, host.tabs[0]);
        const order = host.tabs.map(t => t.label);
        const exec = id => js(host.active, `brackets.getModule("command/CommandManager").execute(${JSON.stringify(id)}); 1`);
        const seen = [host.active.label];
        // each command shows another tab
        const go = async id => {
            const from = host.active;
            await exec(id);
            await waitFor(() => host.active !== from, 5000);
            seen.push(host.active.label);
        };
        await go('file.nextProjectTab');
        await go('file.nextProjectTab');
        await go('file.previousProjectTab');
        return { order, seen,
            menuItems: await js(main, `Array.from(document.querySelectorAll('#file-menu-dropdown a, #file-menu a')).map(a => a.textContent.trim()).filter(t => /Tab( |$)/.test(t))`),
            keys: await js(main, `["file.nextProjectTab","file.previousProjectTab"].map(c => brackets.getModule("command/KeyBindingManager").getKeyBindings(c).map(k => k.key))`) };
    });

    await step('New Project Tab command (Ctrl-T), menus of the tab commands', async () => {
        const before = host.tabs.length;
        await js(host.active, `brackets.getModule("command/CommandManager").execute("file.newProjectTab"); 1`);
        const added = await waitFor(() => host.tabs.length === before + 1, 8000);
        const tab = host.tabs[host.tabs.length - 1];
        const result = { before, after: host.tabs.length, added };
        if (added) {
            result.readyMs = await waitReady(tab);
            result.title = tab.title;
            projectTabs.requestCloseTab(tab);
            result.closed = await waitFor(() => tab.isDestroyed(), 20000);
        }
        const items = menu => `Array.from(document.querySelectorAll('#${menu} .dropdown-menu > li')).map(a => a.querySelector('hr, .divider') || a.classList.contains('divider') ? '---' : a.textContent.trim().replace(/\\s+/g, ' ')).slice(0, 12)`;
        result.fileMenu = await js(main, items('file-menu'));
        result.navigateMenu = await js(main, items('navigate-menu'));
        result.keys = await js(main, `["file.newProjectTab","navigate.gotoDefinition","file.reopen_closed"].map(c => brackets.getModule("command/KeyBindingManager").getKeyBindings(c).map(k => k.key))`);
        return result;
    });

    await step('File > New Window: default project in a new window, or its tab if open', async () => {
        const exec = (tab, id) => js(tab, `brackets.getModule("command/CommandManager").execute(${JSON.stringify(id)}); 1`);
        const windows = () => BrowserWindow.getAllWindows().filter(w => projectTabs.isHostWindow(w)).length;
        const before = { tabs: projectTabs.allTabs().length, windows: windows(), phnode: phnodeCount() };
        // the default project is already open in the first tab: New Window opens one more of it
        projectTabs.activate(host, opened[0]);
        await exec(opened[0], 'file.new_window');
        await waitFor(() => windows() > before.windows, 8000);
        const second = projectTabs.allTabs().find(t => t.host !== host);
        const whenOpen = { tabs: projectTabs.allTabs().length, windows: windows() };
        if (second) {
            whenOpen.readyMs = await waitReady(second);
            whenOpen.title = second.title;
            second.host.win.close();
            whenOpen.closed = await waitFor(() => second.isDestroyed(), 20000);
            await waitFor(() => windows() === before.windows, 10000);
        }
        // a project that is not open goes to a new window
        const folder = arg('window');
        if (!folder) { return { before, whenOpen }; }
        await js(main, `Phoenix.app.openProjectInNewWindow(${JSON.stringify(vfs(folder))}); 1`);
        await waitFor(() => windows() > before.windows, 8000);
        const added = projectTabs.allTabs().find(t => t.host !== host);
        const r = { before, whenOpen, afterNewWindow: { tabs: projectTabs.allTabs().length, windows: windows() } };
        if (added) {
            r.readyMs = await waitReady(added);
            r.title = added.title;
            r.label = added.label;
            r.labelsSeenByMain = await js(main, 'window.electronAPI.getWindowLabels()');
            r.shot = await shot(added.host, '6-second-window.png');
            // closing the second window closes only its tab; the app keeps running
            added.host.win.close();
            r.secondWindowClosed = await waitFor(() => added.isDestroyed(), 20000);
            await waitFor(() => windows() === before.windows && phnodeCount() === before.phnode, 10000);
            r.afterClose = { tabs: projectTabs.allTabs().length, windows: windows(), phnode: phnodeCount() };
        }
        return r;
    });

    await step('many tabs: shrink, scroll, list button', async () => {
        const [w, h] = host.win.getSize();
        await resizeTo(host, 820, h);
        const narrow = { strip: await stripTabs(host),
            listButtonShown: await stripJs(host, `!document.querySelector('.ptab-btn--list').hidden`),
            scroll: await stripJs(host, `(() => { const l = document.querySelector('.ptabs-list'); return { scrollWidth: l.scrollWidth, clientWidth: l.clientWidth }; })()`),
            shot: await shot(host, '3-narrow.png') };
        await resizeTo(host, w, h);
        return narrow;
    });

    await step('reorder from the strip', async () => {
        const ids = (await stripTabs(host)).map(t => t.id);
        const reversed = [...ids].reverse();
        await stripJs(host, `window.tabStrip.reorder(${JSON.stringify(reversed)})`);
        await waitFor(async () => (await stripTabs(host)).map(t => t.id).join() === reversed.join() &&
            host.tabs.map(t => t.label).join() === reversed.join(), 5000);
        const after = (await stripTabs(host)).map(t => t.id);
        return { before: ids, after, shellOrder: host.tabs.map(t => t.label) };
    });

    await step('close a tab from the strip: Phoenix is asked, phnode is killed', async () => {
        const victim = opened[opened.length - 1];
        if (!victim) { return 'skipped'; }
        const before = { tabs: projectTabs.allTabs().length, phnode: phnodeCount() };
        await stripJs(host, `document.querySelector('.ptab[data-id="${victim.label}"] .ptab-close').click()`);
        const closed = await waitFor(() => victim.isDestroyed(), 20000);
        await waitFor(() => phnodeCount() === before.phnode - 1, 10000);
        return { closed, before, after: { tabs: projectTabs.allTabs().length, phnode: phnodeCount() },
            labels: await js(main, 'window.electronAPI.getWindowLabels()'), active: host.active.label,
            shot: await shot(host, '4-after-close.png') };
    });

    await step('+ button: a new tab with the default project, no dialog', async () => {
        const before = projectTabs.allTabs().length;
        await host.win.webContents.executeJavaScript(`document.querySelector('.ptab-btn--add').click(); 1`);
        await waitFor(() => projectTabs.allTabs().length > before, 8000);
        const tabs = projectTabs.allTabs();
        const added = tabs.length > before ? tabs[tabs.length - 1] : null;
        const r = { tabsBefore: before, tabsAfter: tabs.length };
        if (added) {
            r.readyMs = await waitReady(added);
            r.label = added.label; r.title = added.title; r.projectPath = added.projectPath;
            r.projectInPage = await js(added, `document.querySelector('#project-title').textContent.trim()`);
            r.closed = (projectTabs.requestCloseTab(added), await waitFor(() => added.isDestroyed(), 20000));
        }
        return r;
    });

    // tabs that the next steps open, closed again in 'a tab removed without asking'
    const extra = [];
    const newProjectDir = name => {
        const dir = path.join(SCENARIO_DIR, 'project-' + name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), `<h1>${name}</h1>`);
        return dir;
    };

    // the steps below need some tabs of their own, whichever of them run
    const ensureExtraTabs = async count => {
        const added = [];
        while (extra.filter(tab => !tab.destroyed).length < count) {
            const tab = await projectTabs.openProjectInTab(host, newProjectDir('extra-' + extra.length));
            extra.push(tab);
            added.push(tab);
        }
        // they load side by side
        await Promise.all(added.map(tab => waitReady(tab)));
    };

    await step('tab limits: a question above 5 tabs if memory is low, none at the hard limit', async () => {
        if (process.platform !== 'linux') {
            return { skipped: 'the low memory of this step is made up for Linux only' };
        }
        const { dialog } = require('electron');
        const windowIpc = require('../main-window-ipc');
        const real = { show: dialog.showMessageBox, read: fs.readFileSync, free: windowIpc.hasFreePhoenixWindowLabel };
        const asked = [];
        let answer = 0;
        dialog.showMessageBox = async (win, options) => { asked.push(options.message); return { response: answer }; };
        const lowMemory = on => {
            fs.readFileSync = !on ? real.read :
                (file, ...rest) => (file === '/proc/meminfo' ? 'MemAvailable:   200000 kB\n' : real.read(file, ...rest));
        };
        // What is asked depends on the number of tabs, not on their pages: the tabs load side by side while
        // the step goes on, and it waits for them at its end.
        const loading = [];
        const open = async name => {
            const tab = await projectTabs.openProjectInTab(host, newProjectDir(name));
            if (tab) {
                extra.push(tab);
                loading.push(waitReady(tab));
            }
            return !!tab;
        };
        const tabs = () => projectTabs.allTabs().length;
        const result = { tabsAtStart: tabs() };
        try {
            lowMemory(true);
            while (tabs() < 5) {
                await open('below-' + tabs());
            }
            result.belowFive = { tabs: tabs(), asked: asked.length };
            answer = 0;
            result.lowMemoryCancel = { opened: await open('cancel'), asked: asked.splice(0), tabs: tabs() };
            answer = 1;
            result.lowMemoryOpenAnyway = { opened: await open('anyway'), asked: asked.splice(0), tabs: tabs() };
            lowMemory(false);
            result.enoughMemory = { opened: await open('enough'), asked: asked.splice(0), tabs: tabs() };
            windowIpc.hasFreePhoenixWindowLabel = () => false;
            result.hardLimit = { opened: await open('max'), asked: asked.splice(0), tabs: tabs() };
            result.allLoaded = (await Promise.all(loading)).every(ms => ms >= 0);
        } finally {
            dialog.showMessageBox = real.show;
            fs.readFileSync = real.read;
            windowIpc.hasFreePhoenixWindowLabel = real.free;
        }
        return result;
    });

    await step('many tabs: they shrink, then scroll; the active tab is in view', async () => {
        // --light (hosted CI runners have little memory): the tabs that the limit step left are enough to
        // overflow the narrow strip, which is what is looked at. Without it, 10 live tabs as a user may have.
        const manyTabs = process.argv.includes('--light') ? 7 : 10;
        const added = [];
        while (projectTabs.allTabs().filter(t => t.host === host).length < manyTabs) {
            const tab = await projectTabs.openProjectInTab(host, newProjectDir('many-' + extra.length));
            extra.push(tab);
            added.push(tab);
        }
        await Promise.all(added.map(tab => waitReady(tab)));
        const mine = projectTabs.allTabs().filter(t => t.host === host);
        const measure = () => stripJs(host, `(() => {
            const l = document.querySelector('.ptabs-list'), lr = l.getBoundingClientRect();
            const a = document.querySelector('.ptab--active').getBoundingClientRect();
            const widths = Array.from(document.querySelectorAll('.ptab')).map(e => Math.round(e.getBoundingClientRect().width));
            return { tabs: widths.length, minWidth: Math.min(...widths), maxWidth: Math.max(...widths),
                scrolls: l.scrollWidth > l.clientWidth + 1, listButtonShown: !document.querySelector('.ptab-btn--list').hidden,
                activeInView: a.left >= lr.left - 1 && a.right <= lr.right + 1 };
        })()`);
        const [w, h] = host.win.getSize();
        const result = { windowWidth: w };
        result.wide = await measure();
        await resizeTo(host, 820, h);
        // the strip shows the tab as the active one and has scrolled to it
        const shownActive = tab => waitFor(async () => (await measure()).activeInView &&
            (await stripJs(host, `document.querySelector('.ptab--active').dataset.id`)) === tab.label, 5000);
        projectTabs.activate(host, mine[mine.length - 1]);
        await shownActive(mine[mine.length - 1]);
        result.narrowLastActive = await measure();
        projectTabs.activate(host, mine[0]);
        await shownActive(mine[0]);
        result.narrowFirstActive = await measure();
        result.shot = await shot(host, '3b-many-tabs.png');
        await resizeTo(host, w, h);
        return result;
    });

    await step('a tab whose page crashes: its phnode is stopped, the project loads again', async () => {
        await ensureExtraTabs(1);
        const tab = extra[extra.length - 1];
        const result = { label: tab.label, project: tab.projectName, phnodeBefore: phnodeCount(), tabsBefore: projectTabs.allTabs().length };
        tab.webContents.forcefullyCrashRenderer();
        await waitFor(() => !tab.hasCloseHandler);
        result.phnodeStopped = await waitFor(() => phnodeCount() === result.phnodeBefore - 1, 10000);
        // no executeJavaScript until the new page is there: a call into the crashed page never returns
        const reloadStart = Date.now();
        result.loadedAgain = await waitFor(() => tab.hasCloseHandler, 90000);
        await waitReady(tab);
        result.readyAgainMs = Date.now() - reloadStart;
        result.after = { phnode: phnodeCount(), tabs: projectTabs.allTabs().length, label: tab.label,
            project: await js(tab, 'brackets.getModule("project/ProjectManager").getProjectRoot().name'), crashed: tab.webContents.isCrashed() };
        // a second crash right after: not loaded again, and the tab closes without its page
        // ("right after" is 30 seconds, which the load of the project can take on a slow machine: the first
        // crash is put at now)
        tab.lastCrashAt = Date.now();
        tab.webContents.forcefullyCrashRenderer();
        await waitFor(() => !tab.hasCloseHandler);
        const notLoadedAgain = await staysAway(() => tab.hasCloseHandler, 4000);
        result.secondCrash = { notLoadedAgain, crashed: tab.webContents.isCrashed(), phnode: phnodeCount(), tabs: projectTabs.allTabs().length };
        // it says so: a mark on the tab, and a card over it while it is the tab shown
        const shownBefore = host.tabs.find(other => other !== tab && !other.lazyUrl && !other.destroyed);
        projectTabs.activate(host, tab);
        await awaitsFor(() => host.problemCardOf === tab, 'the card over the crashed tab', 10000);
        const cardJs = code => host.problemView.webContents.executeJavaScript(code);
        await awaitsFor(async () => await cardJs('!document.querySelector(".card").hidden'), 'the card to be drawn', 5000);
        result.crashedCard = {
            problem: tab.problem,
            strip: await stripJs(host, `(() => { const el = document.querySelector('.ptab[data-id="${tab.label}"]');
                return { cls: el.className, icon: !!el.querySelector('.ptab-problem'), tooltip: el.title.split('\\n')[0] }; })()`),
            card: await cardJs(`({ cls: document.body.className, title: document.getElementById('title').textContent,
                buttons: Array.from(document.querySelectorAll('button')).map(b => b.dataset.action) })`),
            visible: host.problemView.getVisible()
        };
        const crashedCard = result.crashedCard;
        if (crashedCard.problem !== 'crashed' || !crashedCard.strip.icon || !crashedCard.strip.cls.includes('ptab--crashed') ||
            crashedCard.strip.tooltip !== require('../shell-strings').STRINGS.TAB_CRASHED || crashedCard.card.cls !== 'crashed' || !crashedCard.visible ||
            crashedCard.card.buttons.join() !== 'close,reload') {
            throw new Error('the crashed tab does not say so: ' + JSON.stringify(crashedCard));
        }
        // another tab in front: no card. Back on it: the card again.
        projectTabs.activate(host, shownBefore);
        result.cardGoneOnOtherTab = !host.problemCardOf && !host.problemView.getVisible();
        projectTabs.activate(host, tab);
        if (!result.cardGoneOnOtherTab) { throw new Error('the card stays when another tab is shown'); }
        await awaitsFor(() => host.problemCardOf === tab, 'the card to be back with the crashed tab', 10000);
        await awaitsFor(async () => await cardJs('!document.querySelector(".card").hidden'), 'the card to be drawn again', 5000);
        // "Reload Project" on the card loads the project again, and the mark and the card go
        // not awaited: nothing is to be read back from the click
        cardJs('document.querySelector("button[data-action=reload]").click()').catch(() => {});
        await awaitsFor(() => tab.hasCloseHandler && !tab.problem, 'the crashed tab to load again from its card', 90000);
        await waitReady(tab);
        result.reloadedFromCard = { problem: tab.problem, card: !!host.problemCardOf, crashed: tab.webContents.isCrashed(),
            project: await js(tab, 'brackets.getModule("project/ProjectManager").getProjectRoot().name') };
        if (result.reloadedFromCard.card || result.reloadedFromCard.project !== result.after.project) {
            throw new Error('the reload from the card did not bring the project back: ' + JSON.stringify(result.reloadedFromCard));
        }
        projectTabs.activate(host, shownBefore);
        projectTabs.requestCloseTab(tab);
        await waitFor(() => tab.destroyed);
        extra.pop();
        result.closed = { phnode: phnodeCount(), tabs: projectTabs.allTabs().length };
        return result;
    });

    await step('a tab whose page does not respond: mark and card, Wait, it ends by itself; Reload Project', async () => {
        await ensureExtraTabs(1);
        const tab = extra[extra.length - 1];
        const shownBefore = host.tabs.find(other => other !== tab && !other.lazyUrl && !other.destroyed);
        projectTabs.activate(host, tab);
        await waitReady(tab);
        const project = await js(tab, 'brackets.getModule("project/ProjectManager").getProjectRoot().name');
        const cardJs = code => host.problemView.webContents.executeJavaScript(code);
        const stripClass = () => stripJs(host, `document.querySelector('.ptab[data-id="${tab.label}"]').className`);
        const result = {};
        // The page is busy for a while. Chromium tells that a page does not respond when it does not take
        // input, so a key is sent to it.
        const hangStart = Date.now();
        tab.webContents.executeJavaScript('setTimeout(() => { const end = Date.now() + 40000; while (Date.now() < end) {} }, 0); 1');
        await awaitsFor(async () => {
            if (!tab.problem) {
                tab.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift' });
                tab.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' });
            }
            return tab.problem === 'hung' && host.problemCardOf === tab;
        }, 'the page that hangs to be told as not responding', 38000, 500);
        await awaitsFor(async () => await cardJs('!document.querySelector(".card").hidden'), 'the card to be drawn', 5000);
        result.hung = { afterMs: Date.now() - hangStart, strip: await stripClass(), visible: host.problemView.getVisible(),
            card: await cardJs(`({ cls: document.body.className, title: document.getElementById('title').textContent,
                buttons: Array.from(document.querySelectorAll('button')).map(b => b.dataset.action) })`) };
        if (!result.hung.strip.includes('ptab--hung') || result.hung.card.cls !== 'hung' || !result.hung.visible ||
            result.hung.card.buttons.join() !== 'wait,reload') {
            throw new Error('the tab that hangs does not say so: ' + JSON.stringify(result.hung));
        }
        // "Wait": the card goes, the mark stays for as long as the page hangs
        cardJs('document.querySelector("button[data-action=wait]").click()').catch(() => {});
        await awaitsFor(() => !host.problemCardOf, 'the card to go on Wait', 5000);
        result.waited = { problem: tab.problem, strip: await stripClass(), visible: host.problemView.getVisible() };
        if (result.waited.problem !== 'hung' || result.waited.visible) {
            throw new Error('Wait did not keep the mark and hide the card: ' + JSON.stringify(result.waited));
        }
        // the page responds again: the mark goes by itself
        await awaitsFor(() => !tab.problem, 'the mark to go when the page responds again', 60000);
        result.recovered = { afterMs: Date.now() - hangStart, strip: await stripClass(),
            project: await js(tab, 'brackets.getModule("project/ProjectManager").getProjectRoot().name') };
        if (result.recovered.strip.includes('ptab--hung') || result.recovered.project !== project) {
            throw new Error('the tab did not come back as it was: ' + JSON.stringify(result.recovered));
        }
        // "Reload Project" on the card of a tab that hangs: its page is ended and the project loads again,
        // and that does not count as a crash
        const crashAtBefore = tab.lastCrashAt;
        projectTabs.setTabProblem(tab, 'hung');
        await awaitsFor(() => host.problemCardOf === tab, 'the card of the tab told as hanging', 10000);
        await awaitsFor(async () => await cardJs('!!document.querySelector("button[data-action=reload]")'), 'the card to be drawn', 5000);
        await js(tab, 'window.__beforeReload = true');
        // not awaited: nothing is to be read back from the click
        cardJs('document.querySelector("button[data-action=reload]").click()').catch(() => {});
        await awaitsFor(() => !tab.hasCloseHandler, 'the page that hangs to be ended', 10000);
        await awaitsFor(() => tab.hasCloseHandler && !tab.problem, 'the project to load again', 90000);
        await waitReady(tab);
        result.reloaded = { problem: tab.problem, card: !!host.problemCardOf, countedAsCrash: tab.lastCrashAt !== crashAtBefore,
            newPage: !(await js(tab, '!!window.__beforeReload')),
            project: await js(tab, 'brackets.getModule("project/ProjectManager").getProjectRoot().name') };
        if (result.reloaded.card || result.reloaded.countedAsCrash || !result.reloaded.newPage || result.reloaded.project !== project) {
            throw new Error('Reload Project did not load the project again: ' + JSON.stringify(result.reloaded));
        }
        projectTabs.activate(host, shownBefore);
        return result;
    });

    await step('a tab whose page is stuck: a second close offers force close; Force Close Tab in the tab menu', async () => {
        const { dialog, Menu, ipcMain } = require('electron');
        const real = { show: dialog.showMessageBox, build: Menu.buildFromTemplate };
        const asked = [];
        let answer = 0;
        let menu = null;
        dialog.showMessageBox = async (win, options) => {
            asked.push({ message: options.message, buttons: options.buttons });
            return { response: answer };
        };
        Menu.buildFromTemplate = template => { menu = template; return { popup: () => {} }; };
        await ensureExtraTabs(2);
        // a second close counts at once here, not after the time a user has to let pass
        projectTabs.setCloseWaitsForTest({ forceOfferAfterMs: 0 });
        const result = { phnodeBefore: phnodeCount(), tabsBefore: projectTabs.allTabs().length };
        try {
            const first = extra[extra.length - 1];
            await makeStuck(first);
            answer = 0;
            // with unsaved changes the tab stays in the strip while it is asked (a stuck page cannot report them)
            first.hasUnsavedChanges = true;
            projectTabs.requestCloseTab(first);
            // nothing is asked on the first close, however long the page takes: it may show a prompt
            result.firstClose = { nothingAsked: await staysAway(() => asked.length > 0, 2000), closed: first.destroyed };
            // the user closes it again: the page does not react, and the question says so
            projectTabs.requestCloseTab(first);
            await waitFor(() => asked.length > 0, 15000);
            // the answer was "Wait": the tab stays
            await staysAway(() => first.destroyed, 500);
            result.closeThenWait = { asked: asked.splice(0), closed: first.destroyed };
            ipcMain.emit('tab-strip-context-menu', { sender: host.win.webContents }, first.label);
            const item = menu && menu.find(entry => entry.click && /force/i.test(entry.label));
            result.menuItem = item && item.label;
            await item.click();
            result.menuCancel = { asked: asked.splice(0), closed: first.destroyed };
            answer = 1;
            await item.click();
            await waitFor(() => first.destroyed);
            result.menuForceClose = { asked: asked.splice(0), closed: first.destroyed };
            extra.pop();

            const second = extra[extra.length - 1];
            await makeStuck(second);
            second.hasUnsavedChanges = true;
            projectTabs.requestCloseTab(second);
            projectTabs.requestCloseTab(second);
            result.closeThenForce = { closed: await waitFor(() => second.destroyed, 15000), asked: asked.splice(0) };
            extra.pop();
            // the labels of the two tabs are free again, so force closed tabs do not use up the tab limit
            const labels = await js(main, 'window.electronAPI.getWindowLabels()');
            result.labelsFreed = !labels.includes(first.label) && !labels.includes(second.label);
            result.after = { tabs: projectTabs.allTabs().length,
                phnodeStopped: await waitFor(() => phnodeCount() === result.phnodeBefore - 2, 10000), phnode: phnodeCount() };
            // the question for a page that does not react has "Wait" as its first button, in any language
            const waitText = require('../shell-strings').STRINGS.WAIT;
            const notResponding = asks => asks.length === 1 && asks[0].buttons[0] === waitText;
            if (!result.firstClose.nothingAsked || result.firstClose.closed || !notResponding(result.closeThenWait.asked) ||
                result.closeThenWait.closed || !result.menuForceClose.closed || !result.closeThenForce.closed ||
                !notResponding(result.closeThenForce.asked) || !result.labelsFreed || !result.after.phnodeStopped) {
                throw new Error('the force close of a stuck tab did not go as expected: ' + JSON.stringify(result));
            }
        } finally {
            projectTabs.setCloseWaitsForTest();
            dialog.showMessageBox = real.show;
            Menu.buildFromTemplate = real.build;
        }
        return result;
    });

    await step('close of a tab without unsaved changes: it leaves the strip at once, its page ends after', async () => {
        await ensureExtraTabs(2);
        const result = { phnodeBefore: phnodeCount(), tabsBefore: projectTabs.allTabs().length };
        // a page that answers: out of the strip in the same turn, ended when it has answered
        const answering = extra.pop();
        projectTabs.requestCloseTab(answering);
        result.answering = { inStripAfterClick: host.tabs.includes(answering), endedAtClick: answering.destroyed,
            activeIsOtherTab: host.active !== answering && !!host.active,
            stripLists: (await stripJs(host, `Array.from(document.querySelectorAll('.ptab')).map(el => el.dataset.id)`))
                .includes(answering.label),
            ended: await waitFor(() => answering.destroyed, 10000) };
        // a page that never answers: out of the strip at once too, ended by the shell without a question
        const stuck = extra.pop();
        await makeStuck(stuck);
        const askedAt = Date.now();
        // this page never finishes its close, however long it gets for it
        projectTabs.setCloseWaitsForTest({ hiddenCloseMaxMs: 2000 });
        projectTabs.requestCloseTab(stuck);
        projectTabs.setCloseWaitsForTest();
        result.stuck = { inStripAfterClick: host.tabs.includes(stuck), endedAtClick: stuck.destroyed,
            ended: await waitFor(() => stuck.destroyed, 20000), endedAfterMs: Date.now() - askedAt };
        const labels = await js(main, 'window.electronAPI.getWindowLabels()');
        result.labelsFreed = !labels.includes(answering.label) && !labels.includes(stuck.label);
        result.after = { tabs: projectTabs.allTabs().length,
            phnodeStopped: await waitFor(() => phnodeCount() === result.phnodeBefore - 2, 10000), phnode: phnodeCount() };
        if (result.answering.inStripAfterClick || result.answering.stripLists || !result.answering.ended ||
            result.stuck.inStripAfterClick || !result.stuck.ended || !result.labelsFreed || !result.after.phnodeStopped) {
            throw new Error('a closed tab did not leave the strip at once or did not end: ' + JSON.stringify(result));
        }
        return result;
    });

    await step('close out of sight of a tab that has a prompt to show: the tab comes back', async () => {
        await ensureExtraTabs(1);
        const tab = extra[extra.length - 1];
        const result = {};
        // an unsaved document, reported to the shell as every change of it is
        await js(tab, `(async () => {
            const CommandManager = brackets.getModule('command/CommandManager');
            const DocumentManager = brackets.getModule('document/DocumentManager');
            await CommandManager.execute('file.newDoc');
            DocumentManager.getCurrentDocument().setText('unsaved');
        })()`);
        result.reportedUnsaved = await waitFor(() => tab.hasUnsavedChanges, 10000);
        const promptShown = `!!document.querySelector('.modal.instance .dialog-button[data-button-id="dontsave"]')`;
        const click = id => js(tab,
            `document.querySelector('.modal.instance .dialog-button[data-button-id="${id}"]').click(); 1`);
        const inStrip = async () => (await stripJs(host,
            `Array.from(document.querySelectorAll('.ptab')).map(el => el.dataset.id)`)).includes(tab.label);

        // the shell has not heard of the change yet when the tab is closed: the tab goes out of sight, its
        // Phoenix asks. Cancel in the prompt brings the tab back.
        tab.hasUnsavedChanges = false;
        projectTabs.requestCloseTab(tab);
        result.cancel = { hidden: tab.closingHidden && !host.tabs.includes(tab),
            prompt: await waitFor(() => js(tab, promptShown), 8000) };
        await click('cancel');
        const isBack = () => !tab.closingHidden && host.tabs.includes(tab) && host.active === tab;
        result.cancel.back = await waitFor(isBack, 5000);
        result.cancel.inStrip = await inStrip();
        // a tab that was put back is not taken out of sight a second time: it would leave and come back at
        // every click on its close button
        result.notHiddenAgain = tab.wasPutBack && !projectTabs.closesOutOfSight(tab);
        // for the next part of this step, the tab is as one that was never put back
        tab.wasPutBack = false;
        result.hiddenWhenNotPutBack = projectTabs.closesOutOfSight(tab);

        // the same with the prompt left open: the page still reacts, so the tab comes back for the prompt
        tab.hasUnsavedChanges = false;
        const askedAt = Date.now();
        // the prompt stays open however long the tab gets for its close
        projectTabs.setCloseWaitsForTest({ hiddenCloseMaxMs: 2000 });
        projectTabs.requestCloseTab(tab);
        projectTabs.setCloseWaitsForTest();
        result.timeout = { hidden: tab.closingHidden && !host.tabs.includes(tab),
            back: await waitFor(isBack, 20000),
            afterMs: Date.now() - askedAt, ended: tab.destroyed, inStrip: await inStrip(),
            prompt: await js(tab, promptShown), notHiddenAgain: tab.wasPutBack && !projectTabs.closesOutOfSight(tab) };
        // The tab is closed again while its prompt is open. Its Phoenix is not asked a second time. Soon after
        // the first close nothing happens; after a while a force close is offered, and "Cancel" keeps the tab.
        const { dialog } = require('electron');
        const realShow = dialog.showMessageBox;
        const realSend = tab.webContents.send;
        const asked = [];
        let requests = 0;
        dialog.showMessageBox = async (win, options) => { asked.push(options.message); return { response: 0 }; };
        tab.webContents.send = (channel, ...rest) => {
            if (channel === 'close-requested') { requests++; }
            return realSend.call(tab.webContents, channel, ...rest);
        };
        try {
            projectTabs.setCloseWaitsForTest({ forceOfferAfterMs: 10 * 60 * 1000 });
            projectTabs.requestCloseTab(tab);
            result.closedAgainSoon = { nothingOffered: await staysAway(() => asked.length > 0, 500),
                kept: !tab.destroyed };
            projectTabs.setCloseWaitsForTest({ forceOfferAfterMs: 0 });
            projectTabs.requestCloseTab(tab, { fromPage: true });
            result.closedAgainByPage = { nothingOffered: await staysAway(() => asked.length > 0, 500) };
            projectTabs.requestCloseTab(tab);
            result.closedAgainLater = { offered: await waitFor(() => asked.length > 0, 5000), asked: asked.slice(),
                kept: !tab.destroyed, requestsToPhoenix: requests, prompt: await js(tab, promptShown) };
        } finally {
            projectTabs.setCloseWaitsForTest();
            dialog.showMessageBox = realShow;
            tab.webContents.send = realSend;
        }
        // the answer in the prompt ends the tab, as for any tab
        await click('dontsave');
        result.closedByPrompt = await waitFor(() => tab.destroyed, 15000);
        extra.pop();
        if (!result.reportedUnsaved || !result.cancel.hidden || !result.cancel.prompt || !result.cancel.back ||
            !result.cancel.inStrip || !result.timeout.hidden || !result.timeout.back || result.timeout.ended ||
            !result.timeout.inStrip || !result.timeout.prompt || !result.closedByPrompt ||
            !result.notHiddenAgain || !result.hiddenWhenNotPutBack || !result.timeout.notHiddenAgain ||
            !result.closedAgainSoon.nothingOffered || !result.closedAgainSoon.kept ||
            !result.closedAgainByPage.nothingOffered || !result.closedAgainLater.offered ||
            !result.closedAgainLater.kept || result.closedAgainLater.requestsToPhoenix !== 0 ||
            !result.closedAgainLater.prompt) {
            throw new Error('a tab with a prompt was not put back: ' + JSON.stringify(result));
        }
        return result;
    });

    await step('a tab removed without asking: its phnode is stopped', async () => {
        const before = { tabs: projectTabs.allTabs().length, phnode: phnodeCount() };
        const removed = extra.length;
        extra.forEach(tab => projectTabs.destroyTab(tab));
        const stopped = await waitFor(() => phnodeCount() === before.phnode - removed, 15000);
        return { before, removed, stopped, after: { tabs: projectTabs.allTabs().length, phnode: phnodeCount() } };
    });

    await step('second launch and open with: folders and files go to the right tab', async () => {
        const os = require('os');
        const launch = (args, cwd) => app.emit('second-instance', {}, [process.execPath, ...args], cwd || os.tmpdir());
        const hostsNow = () => Array.from(new Set(projectTabs.allTabs().map(tab => tab.host)));
        const state = () => ({ tabs: projectTabs.allTabs().length, windows: hostsNow().length,
            active: host.active && host.active.projectName });
        const currentFile = tab => js(tab, `(() => { const d = brackets.getModule("document/DocumentManager")
            .getCurrentDocument(); return d ? d.file.fullPath : null; })()`).catch(() => null);
        const tabsShowing = async name => {
            const labels = [];
            for (const tab of projectTabs.allTabs()) {
                if (String(await currentFile(tab)).endsWith(name)) { labels.push(`${tab.label} (${tab.projectName})`); }
            }
            return labels;
        };
        const made = [];
        const tabOf = async dir => {
            await waitFor(() => projectTabs.findTabWithProject(dir), 60000);
            const tab = projectTabs.findTabWithProject(dir);
            if (tab) { made.push(tab); await waitReady(tab); }
            return tab;
        };
        const result = { start: state() };

        const dirA = newProjectDir('launch-a');
        launch([dirA]);
        const tabA = await tabOf(dirA);
        result.folder = { ...state(), opened: !!tabA, isActive: !!tabA && host.active === tabA,
            inThisWindow: !!tabA && tabA.host === host };

        projectTabs.activate(host, main);
        launch([dirA]);
        await waitFor(() => host.active === tabA, 15000);
        result.sameFolderAgain = { ...state(), isActive: host.active === tabA };

        const dirB = newProjectDir('launch-b');
        launch(['project-launch-b'], SCENARIO_DIR);
        const tabB = await tabOf(dirB);
        result.relativeFolder = { ...state(), opened: !!tabB, isActive: !!tabB && host.active === tabB };

        // a file of a project that is open in a tab, while another tab is the active one
        fs.writeFileSync(path.join(dirA, 'in-project.txt'), 'in project a');
        projectTabs.activate(host, main);
        launch([path.join(dirA, 'in-project.txt')]);
        await waitFor(async () => (await tabsShowing('in-project.txt')).length > 0, 15000);
        // the tab of its project is shown
        await waitFor(() => host.active === tabA, 5000);
        result.fileOfOpenProject = { ...state(), openedIn: await tabsShowing('in-project.txt') };

        // a file that is in no open project, while a tab that is not the first is the active one
        const loose = path.join(SCENARIO_DIR, 'loose-file.txt');
        fs.writeFileSync(loose, 'loose');
        if (tabB) { projectTabs.activate(host, tabB); }
        launch([loose]);
        await waitFor(async () => (await tabsShowing('loose-file.txt')).length > 0, 15000);
        result.fileOfNoProject = { ...state(), openedIn: await tabsShowing('loose-file.txt') };

        // the app started again with nothing to open
        const before = projectTabs.allTabs().slice();
        launch([]);
        // a tab of its own if there is a project for one; nothing more to wait for if not
        await waitFor(() => projectTabs.allTabs().length > before.length, 8000, true);
        const addedTabs = projectTabs.allTabs().filter(tab => !before.includes(tab));
        for (const tab of addedTabs) { await waitReady(tab); made.push(tab); }
        result.noArguments = { ...state(), added: addedTabs.map(tab => `${tab.label} (${tab.projectName})`),
            sameProjectTwice: addedTabs.some(tab => before.some(other => other.projectPath === tab.projectPath)) };

        // with two windows, the folder goes to the window the user used last
        const dirC = newProjectDir('launch-c');
        await projectTabs.openProjectInNewWindow(host, dirC, false);
        const tabC = await tabOf(dirC);
        if (tabC) {
            tabC.host.win.focus();
            await waitFor(() => projectTabs.getLastFocusedHost() === tabC.host, 5000);
            const dirD = newProjectDir('launch-d');
            launch([dirD]);
            const tabD = await tabOf(dirD);
            result.twoWindows = { ...state(), opened: !!tabD, inSecondWindow: !!tabD && tabD.host === tabC.host,
                lastFocusedIsSecond: projectTabs.getLastFocusedHost() === tabC.host };
        }

        // macOS: Finder sends open-file for "Open With"
        if (process.platform === 'darwin') {
            const dirE = newProjectDir('launch-e');
            app.emit('open-file', { preventDefault: () => {} }, dirE);
            const tabE = await tabOf(dirE);
            result.macOpenFile = { ...state(), opened: !!tabE };
        }

        made.filter(tab => !tab.destroyed).forEach(tab => projectTabs.destroyTab(tab));
        // the windows that lost their last tab are gone
        await waitFor(() => hostsNow().length === result.start.windows, 10000);
        result.end = state();
        return result;
    });

    await step('open requests: files and folders together, a tab that is starting, a drop on the strip', async () => {
        const os = require('os');
        const launch = (args) => app.emit('second-instance', {}, [process.execPath, ...args], os.tmpdir());
        // A drag of files from outside the app onto the strip page, as Chromium gets it from the OS. atX: where
        // on the strip, from 0 (left) to 1 (right).
        const drop = async (onHost, paths, atX) => {
            const dbg = onHost.win.webContents.debugger;
            const [width] = onHost.win.getContentSize();
            const at = { x: Math.round(width * atX), y: 20 };
            const data = { items: [], files: paths, dragOperationsMask: 1 };
            dbg.attach('1.3');
            try {
                for (const type of ['dragEnter', 'dragOver', 'drop']) {
                    await dbg.sendCommand('Input.dispatchDragEvent', { type, ...at, data });
                }
            } finally {
                dbg.detach();
            }
        };
        const hostsNow = () => Array.from(new Set(projectTabs.allTabs().map(tab => tab.host)));
        const shows = (tab, name) => js(tab, `brackets.getModule("view/MainViewManager").getAllOpenFiles()
            .some(file => file.fullPath.endsWith(${JSON.stringify(name)}))`).catch(() => false);
        // Phoenix reports the folder of a tab with a slash at its end
        const sameDir = (a, b) => !!a && !!b && path.resolve(a) === path.resolve(b);
        const tabsOf = dir => projectTabs.allTabs().filter(tab => sameDir(tab.projectPath, dir));
        const made = [];
        const problems = [];
        const expect = (isTrue, what) => { if (!isTrue) { problems.push(what); } };
        const result = { windowsAtStart: hostsNow().length };

        // files and folders in one request: the files open where the user is, the folders are left out
        const dirF = newProjectDir('open-f'), dirJ = newProjectDir('open-j');
        const inF = path.join(dirF, 'in-f.txt'), looseF = path.join(SCENARIO_DIR, 'loose-f.txt');
        fs.writeFileSync(inF, 'in f');
        fs.writeFileSync(looseF, 'loose f');
        projectTabs.activate(host, main);
        launch([dirF, inF, looseF, dirJ]);
        result.mixedFilesOpen = await waitFor(async () => (await shows(main, 'in-f.txt')) &&
            (await shows(main, 'loose-f.txt')), 20000);
        result.mixedFoldersLeftOut = tabsOf(dirF).length + tabsOf(dirJ).length === 0;
        expect(result.mixedFilesOpen, 'the files of a mixed request did not open in the active tab');
        expect(result.mixedFoldersLeftOut, 'a folder of a mixed request got a tab');

        // folders only: the first one opens. The same folder asked for again right away gets no second tab.
        launch([dirF, dirJ]);
        launch([dirF]);
        await waitFor(() => tabsOf(dirF).length > 0, 30000);
        const tabF = tabsOf(dirF)[0];
        if (tabF) {
            made.push(tabF);
            // its Phoenix is still starting: a file for it waits in the shell
            const heldFile = path.join(dirF, 'held-f.txt');
            fs.writeFileSync(heldFile, 'held');
            await projectTabs.handleOpenRequest([heldFile], { args: [process.execPath, heldFile], cwd: '' });
            result.heldWhileStarting = tabF._openRequestsHeld.length;
            await waitReady(tabF);
            result.heldFileOpened = await waitFor(() => shows(tabF, 'held-f.txt'), 20000);
            result.heldAfter = tabF._openRequestsHeld.length;
        }
        result.oneTabForFolder = tabsOf(dirF).length;
        result.secondFolderLeftOut = tabsOf(dirJ).length === 0;
        result.folderTabIsActive = await waitFor(() => !!tabF && host.active === tabF, 5000);
        expect(tabF, 'the folder got no tab');
        expect(result.heldWhileStarting === 1, 'the file of the starting tab was not held');
        expect(result.heldFileOpened && result.heldAfter === 0, 'the held file did not open in the new tab');
        expect(result.oneTabForFolder === 1, 'the folder is open in more than one tab');
        expect(result.secondFolderLeftOut, 'the second folder of a request got a tab');
        expect(result.folderTabIsActive, 'the tab of the folder is not the active one');

        // macOS: "Open With" on a selection comes as one open-file event for each item
        if (process.platform === 'darwin') {
            const dirK = newProjectDir('open-k'), looseK = path.join(SCENARIO_DIR, 'loose-k.txt');
            fs.writeFileSync(looseK, 'loose k');
            projectTabs.activate(host, main);
            for (const item of [dirK, looseK]) { app.emit('open-file', { preventDefault: () => {} }, item); }
            result.macSelection = { fileOpened: await waitFor(() => shows(main, 'loose-k.txt'), 20000),
                folderLeftOut: tabsOf(dirK).length === 0 };
            expect(result.macSelection.fileOpened && result.macSelection.folderLeftOut,
                'macOS: a selection of a folder and a file did not open the file only');
        }

        // a minimized window comes back for a file
        const looseG = path.join(SCENARIO_DIR, 'loose-g.txt');
        fs.writeFileSync(looseG, 'loose g');
        host.win.minimize();
        result.minimized = await waitFor(() => host.win.isMinimized(), 5000, true);
        launch([looseG]);
        result.fileWhileMinimized = await waitFor(() => !!host.active && shows(host.active, 'loose-g.txt'), 20000);
        result.restored = await waitFor(() => !host.win.isMinimized(), 5000, true);
        expect(result.fileWhileMinimized, 'the file did not open while the window was minimized');
        expect(!result.minimized || result.restored, 'the window stayed minimized');

        // dropped on the strip beside the tabs: a file opens in the active tab even if another tab has its project
        const inF2 = path.join(dirF, 'dropped-f.txt');
        fs.writeFileSync(inF2, 'dropped');
        projectTabs.activate(host, main);
        await drop(host, [inF2], 0.75);
        result.dropFileInActiveTab = await waitFor(() => shows(main, 'dropped-f.txt'), 20000);
        result.dropFileNotInItsProjectTab = !!tabF && !(await shows(tabF, 'dropped-f.txt'));
        expect(result.dropFileInActiveTab && result.dropFileNotInItsProjectTab, 'a dropped file did not open in the active tab only');

        // dropped on a tab that is not the active one: the file opens in that tab, which becomes the active one
        const onTab = path.join(SCENARIO_DIR, 'dropped-on-tab.txt');
        fs.writeFileSync(onTab, 'dropped on a tab');
        const tabPlaces = await host.win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.ptab'))
            .map(tab => ({ id: tab.dataset.id, x: (tab.getBoundingClientRect().left + tab.getBoundingClientRect().right) / 2 / window.innerWidth }))`);
        const placeOfF = tabF && tabPlaces.find(place => place.id === tabF.label);
        projectTabs.activate(host, main);
        if (placeOfF) { await drop(host, [onTab], placeOfF.x); }
        result.dropOnTab = { opened: !!placeOfF && await waitFor(() => shows(tabF, 'dropped-on-tab.txt'), 20000),
            isActive: await waitFor(() => host.active === tabF, 5000, true),
            notInTabActiveBefore: !(await shows(main, 'dropped-on-tab.txt')) };
        expect(result.dropOnTab.opened && result.dropOnTab.isActive && result.dropOnTab.notInTabActiveBefore,
            'a file dropped on a tab did not open in that tab');

        // dropped on the strip: a folder opens in a new tab of that window, not of the window used last
        const dirH = newProjectDir('open-h');
        await projectTabs.openProjectInNewWindow(host, dirH, false);
        await waitFor(() => tabsOf(dirH).length > 0, 30000);
        const tabH = tabsOf(dirH)[0];
        if (tabH) {
            made.push(tabH);
            await waitReady(tabH);
            tabH.host.win.focus();
            await waitFor(() => projectTabs.getLastFocusedHost() === tabH.host, 5000, true);
            const dirI = newProjectDir('open-i');
            await drop(host, [dirI], 0.6);
            await waitFor(() => tabsOf(dirI).length > 0, 30000);
            const tabI = tabsOf(dirI)[0];
            if (tabI) { made.push(tabI); await waitReady(tabI); }
            result.dropFolder = { opened: !!tabI, inWindowOfDrop: !!tabI && tabI.host === host };
            expect(result.dropFolder.inWindowOfDrop, 'a dropped folder did not open in the window it was dropped on');
            // a folder that a tab of the other window has open: that tab is shown, no new tab
            await drop(host, [dirH], 0.6);
            result.dropOpenFolder = { shown: await waitFor(() => projectTabs.getLastFocusedHost() === tabH.host
                && tabH.host.active === tabH, 5000, true), tabs: tabsOf(dirH).length };
            expect(result.dropOpenFolder.tabs === 1, 'a dropped folder that is open got a second tab');
        } else {
            problems.push('no second window');
        }

        made.filter(tab => !tab.destroyed).forEach(tab => projectTabs.destroyTab(tab));
        await waitFor(() => hostsNow().length === result.windowsAtStart, 10000);
        projectTabs.activate(host, main);
        if (problems.length) {
            throw new Error(`${problems.join('; ')} | ${JSON.stringify(result)}`);
        }
        return result;
    });

    await step('the strip follows the zoom of Phoenix', async () => {
        const probe = async () => ({ hostZoom: host.zoom, stripZoom: host.win.webContents.getZoomFactor(),
            tabZoom: host.active.webContents.getZoomFactor(), tabY: host.active.view.getBounds().y,
            stripInnerHeight: await host.win.webContents.executeJavaScript('window.innerHeight'),
            stripCssHeight: await host.win.webContents.executeJavaScript(`document.querySelector('.ptabs').getBoundingClientRect().height`),
            stripFontPx: await host.win.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.ptab-label')).fontSize`),
            appMenuFontPx: await js(host.active, `getComputedStyle(document.querySelector('#titlebar .dropdown-toggle, #main-toolbar .dropdown-toggle, .dropdown-toggle')).fontSize`) });
        const r = { at1: await probe() };
        const zoomIs = zoom => waitFor(() => Math.abs(host.zoom - zoom) < 0.01 &&
            Math.abs(host.win.webContents.getZoomFactor() - zoom) < 0.01 &&
            Math.abs(host.active.webContents.getZoomFactor() - zoom) < 0.01, 5000);
        await js(host.active, `Phoenix.app.zoomWebView(1.5); 1`);
        await zoomIs(1.5);
        await waitFor(() => host.active.view.getBounds().y !== r.at1.tabY, 5000);
        r.at150 = await probe();
        r.shot150 = await shot(host, '7-zoom-150.png');
        if (arg('holdZoom')) { log('holding zoom 150'); await sleep(Number(arg('holdZoom'))); }
        await js(host.active, `Phoenix.app.zoomWebView(1); 1`);
        await zoomIs(1);
        await waitFor(() => host.active.view.getBounds().y === r.at1.tabY, 5000);
        r.backTo1 = await probe();
        return r;
    });

    await step('maximize and restore: the tab fills the window', async () => {
        const probe = async () => { const b = host.active.view.getBounds();
            const page = await host.win.webContents.executeJavaScript('[window.innerWidth, window.innerHeight]');
            return { content: host.win.getContentSize(), page, tab: b, fills: Math.abs(b.width - page[0]) <= 2 && Math.abs(b.y + b.height - page[1]) <= 2 }; };
        const r = { before: await probe() };
        const sameSize = (a, b) => Math.abs(a[0] - b[0]) <= 2 && Math.abs(a[1] - b[1]) <= 2;
        host.win.maximize();
        await waitFor(async () => host.win.isMaximized() && !sameSize(host.win.getContentSize(), r.before.content) &&
            (await probe()).fills, 10000);
        r.maximized = await probe(); r.isMaximized = host.win.isMaximized();
        host.win.unmaximize();
        await waitFor(async () => !host.win.isMaximized() && sameSize(host.win.getContentSize(), r.before.content) &&
            (await probe()).fills, 10000);
        r.restored = await probe();
        return r;
    });

    await step('AI status of a tab: mark in the strip', async () => {
        const shown = host.active, other = host.tabs.find(tab => tab !== shown && !tab.lazyUrl);
        if (!other) { throw new Error('needs a second tab'); }
        const ringOf = async tab => (await stripJs(host, `Object.fromEntries(Array.from(document.querySelectorAll('.ptab')).map(e =>
            [e.dataset.id, (Array.from(e.classList).find(c => c.startsWith('ptab--ai-')) || '').replace('ptab--ai-', '')]))`))[tab.label];
        const titleOf = async tab => (await stripJs(host, `Object.fromEntries(Array.from(document.querySelectorAll('.ptab')).map(e =>
            [e.dataset.id, e.title]))`))[tab.label];
        const tell = (tab, status, result) => { projectTabs.setAiStatus(tab, status, result); projectTabs.sendState(host); };
        const ring = (tab, expected, what) => awaitsFor(async () => (await ringOf(tab)) === expected, what, 5000);
        const seen = [];
        // a tab that is not shown: its AI works, then needs the user, then is done
        tell(other, 'working');
        await ring(other, 'working', 'the ring of an AI that works');
        tell(other, 'waiting');
        await ring(other, 'attention', 'the ring of an AI that waits for the user');
        tell(other, '', 'done');
        await ring(other, 'done', 'the ring of an AI that is done');
        seen.push(await titleOf(other));
        if (!seen[0].startsWith(require('../shell-strings').STRINGS.TAB_AI_DONE + '\n')) { throw new Error('tooltip does not tell that the AI is done: ' + seen[0]); }
        // done and not looked at yet comes before a new turn that works; an error is not replaced by done
        tell(other, 'working');
        await ring(other, 'done', 'done to stay before working');
        tell(other, 'working', 'error');
        tell(other, 'working', 'done');
        await ring(other, 'attention', 'an error to stay before done');
        // looked at: how the turn ended is seen, that the AI works is left. A window without the focus is
        // not looked at.
        projectTabs.activate(host, other);
        const focused = host.win.isFocused();
        await ring(other, focused ? 'working' : 'attention', 'the ring of the tab that is shown');
        if (focused) {
            // in the tab in front an end of a turn is seen at once, and what its AI waits for is on screen
            tell(other, 'waiting', 'error');
            await ring(other, '', 'no ring on the tab in front whose AI waits');
            projectTabs.activate(host, shown);
            await ring(other, 'attention', 'the ring of an AI that still waits, once the tab is left');
        } else {
            projectTabs.activate(host, shown);
        }
        tell(other, '');
        other.aiResult = '';
        projectTabs.sendState(host);
        await ring(other, '', 'no ring');
        // as Phoenix reports it
        await js(shown, `window.electronAPI.setTabInfo({ aiStatus: 'working' })`);
        await ring(shown, 'working', 'the ring of the shown tab, told by its page');
        await js(shown, `window.electronAPI.setTabInfo({ aiStatus: '' })`);
        await ring(shown, '', 'no ring on the shown tab');
        return { focused, tooltip: seen[0] };
    });

    await step('close of a tab whose AI works: the user is asked first', async () => {
        const shown = host.active;
        const tab = await projectTabs.openProjectInTab(host, newProjectDir('ai-at-work'));
        if (!tab) { throw new Error('could not open a tab'); }
        await waitReady(tab);
        projectTabs.activate(host, shown);
        const { dialog } = require('electron');
        const realShow = dialog.showMessageBox;
        const asked = [];
        let answer = 0;
        dialog.showMessageBox = async (win, options) => { asked.push(options.message); return { response: answer }; };
        const gone = () => tab.destroyed || tab.closingHidden;
        const result = {};
        try {
            const tabsBefore = projectTabs.allTabs().length;
            projectTabs.setAiStatus(tab, 'working');
            // "Cancel": the tab stays, and is asked about again at the next close
            projectTabs.requestCloseTab(tab);
            await awaitsFor(() => asked.length === 1, 'the question before the close', 5000);
            result.cancel = { asked: asked.slice(), kept: await staysAway(gone, 500) };
            if (!result.cancel.kept) { throw new Error('the tab closed though the user said no'); }
            // a window that closes asks once for its tabs; "Cancel" closes none of them
            host.win.close();
            await awaitsFor(() => asked.length === 2, 'the question before the window closes', 5000);
            result.windowCancel = { kept: await staysAway(() => gone() || host.closingAskedAt, 500),
                tabs: projectTabs.allTabs().length };
            if (!result.windowCancel.kept || result.windowCancel.tabs !== tabsBefore) {
                throw new Error('the window went on closing though the user said no');
            }
            // "Stop and Close": the tab goes
            answer = 1;
            projectTabs.requestCloseTab(tab);
            await awaitsFor(gone, 'the tab to close once the user agreed', 15000);
            result.confirm = { asked: asked.length, gone: true };
            if (asked.length !== 3) { throw new Error('asked ' + asked.length + ' times, 3 expected'); }
        } finally {
            dialog.showMessageBox = realShow;
        }
        await awaitsFor(() => tab.destroyed, 'the closed tab to end', 20000);
        return result;
    });

    await step('full screen keeps the strip', async () => {
        const fills = () => { const b = host.active.view.getBounds(), c = host.win.getContentSize();
            return Math.abs(b.width - c[0]) <= 2 && Math.abs(b.y + b.height - c[1]) <= 2; };
        host.win.setFullScreen(true);
        await waitFor(async () => host.win.isFullScreen() && fills() &&
            (await js(host.active, 'window.electronAPI.isFullscreen()')), 15000);
        const r = { isFullScreen: host.win.isFullScreen(), content: host.win.getContentSize(), tab: host.active.view.getBounds(),
            pageSaysFullscreen: await js(host.active, 'window.electronAPI.isFullscreen()') };
        host.win.setFullScreen(false);
        await waitFor(() => !host.win.isFullScreen() && fills(), 15000);
        return r;
    });

    await step('window close with unsaved changes: cancel keeps every tab', async () => {
        const dirty = host.tabs[host.tabs.length - 1];
        projectTabs.activate(host, dirty);
        await js(dirty, `(async () => { const CM = brackets.getModule("command/CommandManager");
            await CM.execute("file.newDoc");
            const ed = brackets.getModule("editor/EditorManager").getActiveEditor();
            ed.document.setText("unsaved text from the tabs scenario"); return ed.document.isDirty; })()`);
        // the shell has heard of the unsaved changes
        await waitFor(() => dirty.hasUnsavedChanges, 10000);
        const before = projectTabs.allTabs().length;
        projectTabs.activate(host, host.tabs[0]);
        // close of a background tab with unsaved changes: the tab is shown with its prompt
        projectTabs.requestCloseTab(dirty);
        const tabPrompt = await waitFor(() => js(dirty, `!!document.querySelector('.modal.instance .dialog-button[data-button-id="cancel"]')`).catch(() => false), 25000);
        const closeOfDirtyTab = { prompted: !!tabPrompt, shown: host.active === dirty, tabs: projectTabs.allTabs().length };
        await js(dirty, `document.querySelector('.modal.instance .dialog-button[data-button-id="cancel"]').click(); 1`);
        // the prompt is gone, and the shell has heard of the cancel
        await waitFor(() => js(dirty, `!document.querySelector('.modal.instance .dialog-button[data-button-id="cancel"]')`)
            .catch(() => false), 10000);
        await waitFor(() => dirty.closeAskedAt === 0, 10000);
        projectTabs.activate(host, host.tabs[0]);
        host.win.close();
        // tabs without changes close; the dirty one shows the prompt
        const prompted = await waitFor(() => js(dirty, `!!document.querySelector('.modal.instance .dialog-button[data-button-id="cancel"]')`).catch(() => false), 25000);
        const atPrompt = { closeOfDirtyTab, tabs: projectTabs.allTabs().length, active: host.active && host.active.label, dirty: dirty.label,
            closingPending: host.closingAskedAt > 0,
            stripDirty: await host.win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.ptab')).map(e => e.classList.contains('ptab--dirty'))`),
            shot: await shot(host, '5-unsaved-prompt.png') };
        await js(dirty, `document.querySelector('.modal.instance .dialog-button[data-button-id="cancel"]').click(); 1`);
        // the shell has heard of the cancel: the window stops asking its tabs
        await waitFor(() => host.closingAskedAt === 0, 10000);
        return { tabsBefore: before, prompted, atPrompt,
            afterCancel: { tabs: projectTabs.allTabs().length, closingPending: host.closingAskedAt > 0,
                windowAlive: !host.win.isDestroyed() } };
    });

    // answers the unsaved changes prompt of any tab with "Don't Save" during the final close
    const dontSave = setInterval(() => {
        for (const tab of projectTabs.allTabs()) {
            js(tab, `(() => { const b = document.querySelector('.modal.instance .dialog-button[data-button-id="dontsave"]'); if (b) { b.click(); } })()`).catch(() => {});
        }
    }, 500);
    dontSave.unref();

    const appUpdater = require('../app-updater');
    const updaterJs = code => appUpdater.getView().webContents.executeJavaScript(code, true);
    const chip = h => stripJs(h, `(() => { const e = document.querySelector('.upd'); return { hidden: e.hidden,
        cls: e.className, text: e.querySelector('.upd-label').textContent,
        activeTabs: document.querySelectorAll('.ptab--active').length }; })()`);

    // --update=none: the Phoenix in use is from before the updater page
    if (arg('update') !== 'none') { await step('updater: chip in the strip, page as a tab, help menu command', async () => {
        const r = {};
        // earlier steps may have closed the first tab and the first window: any tab of any window will do
        const ed = projectTabs.allTabs()[0];
        const host = ed.host;
        // another tab of the window is the active one: it is closed below, under the updater page
        const another = host.tabs.find(tab => tab !== ed);
        if (another) {
            projectTabs.activate(host, another);
        }
        r.pageReady = await waitFor(async () => !!(await updaterJs('!!window.updaterTest').catch(() => false)), 60000);
        r.idle = await chip(host);
        // a download: the chip shows it in every window, no page
        await updaterJs(`window.updaterTest.setState({ status: 'downloading', version: '99.0.0', percent: 40,
            totalMB: 100, notes: '## What is new\\n- **tabs**\\n- [a link](https://phcode.dev)' }); 1`);
        await waitFor(async () => !(await chip(host)).hidden, 5000);
        r.downloading = await chip(host);
        r.shotChip = await shot(host, '7-updater-chip.png');
        // a click on the chip: the page is shown as a tab, no project tab is the active one
        await stripJs(host, `document.querySelector('.upd').click(); 1`);
        await waitFor(() => appUpdater.isShownIn(host), 5000);
        await waitFor(async () => { const c = await chip(host); return c.cls.includes('upd--open') && c.activeTabs === 0; }, 5000);
        r.open = await chip(host);
        r.pageBounds = appUpdater.getView().getBounds();
        r.pageText = await updaterJs(`document.getElementById('page').innerText.slice(0, 200)`);
        r.pageTheme = await updaterJs(`({ light: document.documentElement.classList.contains('light'),
            font: getComputedStyle(document.body).fontFamily.slice(0, 30), notes: !!document.querySelector('.notes li strong') })`);
        r.shotPage = await shot(host, '8-updater-page.png');
        // a project tab that closes under the page (not the last one) does not take the page away
        if (host.tabs.length > 1) {
            projectTabs.destroyTab(host.active);
            await waitFor(async () => (await stripTabs(host)).length === host.tabs.length, 5000);
            r.staysWhenATabCloses = appUpdater.isShownIn(host) && (await chip(host)).activeTabs === 0;
        } else {
            r.staysWhenATabCloses = true;
        }
        // its close button: back to the project tab, the download goes on as a chip
        await stripJs(host, `document.querySelector('.upd-close').click(); 1`);
        await waitFor(() => !appUpdater.isShownIn(host), 5000);
        r.closed = await chip(host);
        // picking a project tab also hides the page
        await stripJs(host, `document.querySelector('.upd').click(); 1`);
        await waitFor(() => appUpdater.isShownIn(host), 5000);
        projectTabs.activate(host, host.tabs[0]);
        r.hiddenByTab = !appUpdater.isShownIn(host);
        // the editor: the theme reaches the page, and Help > Check for Updates shows the page in its window
        r.editorCommand = await js(ed, `!!brackets.getModule("command/CommandManager").get("help.checkUpdates")`);
        await js(ed, `window.electronAPI.updaterCommand("settings", { darkTheme: false }); 1`);
        r.lightTheme = await waitFor(async () => await updaterJs(`document.documentElement.classList.contains('light')`), 5000);
        await js(ed, `window.electronAPI.updaterCommand("settings", { darkTheme: true }); 1`);
        r.darkTheme = await waitFor(async () => !(await updaterJs(`document.documentElement.classList.contains('light')`)), 5000);
        await js(ed, `brackets.getModule("command/CommandManager").execute("help.checkUpdates"); 1`);
        r.shownByCommand = await waitFor(() => appUpdater.isShownIn(ed.host), 5000);
        // a tab may not drive the page as the page itself
        r.tabCannotSetState = await js(ed, `window.electronAPI.updaterSetState({ status: 'ready', chipText: 'x', installPending: true }).then(() => 1)`)
            .then(() => appUpdater.getState().chipText !== 'x');
        // after an update: "what's new" with its button, which hides the page and the chip
        await updaterJs(`window.updaterTest.setState({ status: 'updated', version: '99.0.0', notes: '## New\\n- thing' }); 1`);
        await waitFor(() => appUpdater.getState().status === 'updated', 5000);
        r.updated = await chip(ed.host);
        r.shotUpdated = await shot(ed.host, '9-updater-whats-new.png');
        await updaterJs(`document.querySelector('[data-action="close"]').click(); 1`);
        await waitFor(() => !appUpdater.isShownIn(ed.host), 5000);
        await waitFor(async () => (await chip(ed.host)).hidden, 5000);
        r.afterGotIt = await chip(ed.host);
        // The first start after an update that an older version installed: the editor finds the note of the
        // old updater in its view state, hands it to the page ("what's new" is shown) and removes it.
        await js(ed, `(() => { const P = brackets.getModule("preferences/PreferencesManager");
            P.setViewState("PH_LAST_UPDATE_DESCRIPTION", { updateVersion: Phoenix.metadata.apiVersion,
                releaseNotesMarkdown: "## From the old updater" });
            P.setViewState("PH_UPDATE_AVAILABLE", true); })(); 1`);
        const reloaded = new Promise(resolve => ed.webContents.once('did-finish-load', resolve));
        ed.webContents.reload();
        await reloaded;
        await waitReady(ed);
        r.oldUpdateShown = await waitFor(() => appUpdater.getState().status === 'updated' && appUpdater.isShownIn(ed.host), 30000);
        r.oldUpdateText = await updaterJs(`document.getElementById('page').innerText.slice(0, 120)`);
        r.oldStateCleared = await js(ed, `(() => { const P = brackets.getModule("preferences/PreferencesManager");
            return !P.getViewState("PH_LAST_UPDATE_DESCRIPTION") && !P.getViewState("PH_UPDATE_AVAILABLE"); })()`);
        await updaterJs(`document.querySelector('[data-action="close"]').click(); 1`);
        await waitFor(() => !appUpdater.isShownIn(ed.host), 5000);
        r.ok = r.staysWhenATabCloses && r.oldUpdateShown && r.oldStateCleared && r.oldUpdateText.includes('From the old updater') &&
            r.pageReady && r.idle.hidden && !r.downloading.hidden && r.open.cls.includes('upd--open') &&
            r.open.activeTabs === 0 && r.closed.activeTabs === 1 && r.hiddenByTab && r.editorCommand &&
            r.lightTheme && r.darkTheme && r.shownByCommand && r.tabCannotSetState && r.afterGotIt.hidden;
        return r;
    }); }

    await step('close the window: every tab is asked, the app quits', async () => {
        const before = { tabs: projectTabs.allTabs().length, phnode: phnodeCount() };
        out.steps['close the window (before)'] = before;
        // The app update is installed by the updater page, when the shell asks for it at quit: once, after the
        // last tab is gone. A stand-in for the installer of the platform counts the installs.
        const installs = [];
        out.steps['close the window (installs of the update at quit)'] = installs;
        if (arg('close')) {
            const dir = newProjectDir('second-window');
            await projectTabs.openProjectInNewWindow(host, dir, false);
            await waitFor(() => projectTabs.findTabWithProject(dir), 60000);
            const tab = projectTabs.findTabWithProject(dir);
            if (tab) {
                await waitReady(tab);
                // its own size and place, on another display than the first window is on if the machine has two:
                // the next start must put it there again
                const { screen } = require('electron');
                const firstDisplay = screen.getDisplayMatching(host.win.getBounds());
                const area = (screen.getAllDisplays().find(display => display.id !== firstDisplay.id) ||
                    firstDisplay).workArea;
                // It must fit in the display: a window that does not is moved when it is made (macOS), which is
                // not what is checked here.
                // And not smaller than a window may be (800 x 600): it is made with that size at least.
                const want = { x: area.x + 90, y: area.y + 40, width: Math.max(800, Math.min(1010, area.width - 180)),
                    height: Math.max(600, Math.min(730, area.height - 100)) };
                tab.host.win.setBounds(want);
                await waitFor(() => tab.host.win.getNormalBounds().width === want.width, 5000, true);
            }
            before.tabs = projectTabs.allTabs().length;
            before.hostWindows = new Set(projectTabs.allTabs().map(t => t.host)).size;
        }
        if (arg('update') !== 'none') {
            const updaterPage = appUpdater.getView().webContents;
            updaterPage.on('page-title-updated', (event, title) => {
                if (title.startsWith('UPDATE_INSTALL')) {
                    // what was open when the install ran, and what the last window showed
                    installs.push({ title, tabsOpen: projectTabs.allTabs().length,
                        heldWindows: BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && w.isVisible()).length,
                        strip: appUpdater.getState().status });
                    save();
                }
            });
            // the step that waits for the updater page may not have run (--steps)
            await waitFor(async () => !!(await updaterJs('!!window.updaterTest').catch(() => false)), 60000);
            await updaterJs(`window.updaterTest.setPlatformInstall(async () => {
                document.title = 'UPDATE_INSTALL_START'; await new Promise(r => setTimeout(r, 1500));
                document.title = 'UPDATE_INSTALL_END'; });
                window.updaterTest.scheduleUpdate({ version: '99.0.0', releaseNotesMarkdown: '## Notes\\n- one' }); 1`);
            before.updaterState = await waitFor(() => appUpdater.getState().installPending, 10000) && appUpdater.getState();
        }
        before.windows = BrowserWindow.getAllWindows().map(w => w.getTitle());
        before.labels = await js(projectTabs.allTabs()[0], 'window.electronAPI.getWindowLabels()');
        before.instanceCount = await js(projectTabs.allTabs()[0], 'Phoenix.app.getPhoenixInstanceCount()');
        save();
        // --close=one-by-one | together | quit | file-quit: with a second window, how the windows go away
        const closeMode = arg('close');
        const other = projectTabs.allTabs().find(tab => tab.host !== host);
        if (closeMode === 'one-by-one' && other) {
            other.host.win.close();
            before.secondWindowClosed = await waitFor(() => other.destroyed, 30000);
            before.installsAfterSecondWindow = installs.slice();
            save();
            host.win.close();
        } else if (closeMode === 'together' && other) {
            other.host.win.close();
            host.win.close();
        } else if (closeMode === 'file-quit') {
            // File > Quit in one tab: a question with the number of tabs, then every window closes
            const { dialog } = require('electron');
            const asked = [];
            let answer = 0;
            dialog.showMessageBox = async (win, options) => {
                asked.push({ message: options.message, buttons: options.buttons });
                return { response: answer };
            };
            const quit = () => js(main, `brackets.getModule("command/CommandManager").execute("file.quit"); 1`);
            await quit();
            await waitFor(() => asked.length > 0, 10000);
            // the answer was "Cancel": no tab closes
            await staysAway(() => projectTabs.allTabs().length !== before.tabs, 2500);
            before.fileQuitCancel = { asked: asked.splice(0), tabs: projectTabs.allTabs().length };
            save();
            answer = 1;
            await quit();
        } else if (closeMode === 'extension-window') {
            // An extension window (the test runner is one) lives on without tabs: the app must keep running
            // with it, and no update may be installed under it.
            await js(main, `Phoenix.app.openURLInPhoenixWindow("about:blank", { width: 500, height: 400 }); 1`);
            await waitFor(async () => (await js(main, 'window.electronAPI.getWindowLabels()')).some(l => l.startsWith('extn-')), 10000);
            before.labelsWithExtension = await js(main, 'window.electronAPI.getWindowLabels()');
            save();
            if (other) { other.host.win.close(); }
            host.win.close();
            await waitFor(() => projectTabs.allTabs().length === 0, 40000);
            // no update is installed under the extension window
            await staysAway(() => installs.length > 0, 3000);
            out.steps['close the window (extension window left)'] = { tabsLeft: projectTabs.allTabs().length,
                appStillRunning: true, windowsLeft: BrowserWindow.getAllWindows().map(w => w.getTitle() || w.webContents.getURL()),
                installs: installs.slice(), phnode: phnodeCount() };
            save();
            // the app quits when that window is closed too
            // (not the hidden metrics window, which the user cannot close either)
            BrowserWindow.getAllWindows().filter(w => w.isVisible()).forEach(w => w.close());
        } else if (closeMode === 'quit') {
            app.quit();
        } else {
            host.win.close();
        }
        // The app exits when the last tab is gone, and this run ends with it. What follows is only reached if it
        // does not: the time it gets for that, then what is left is reported.
        await sleep(25000);
        return { stillRunning: true, tabsLeft: projectTabs.allTabs().length, phnode: phnodeCount() };
    });
    app.exit(3);
}

/**
 * --restored: this start of the app follows a run that left windows and tabs open. Checks that they are
 * open again, and that only the tab that was the active one of each window has loaded Phoenix.
 * --expect-windows=N --expect-tabs=N: what the run before left.
 */
async function runRestoreCheck() {
    const projectTabs = require('../project-tabs');
    fs.mkdirSync(SCENARIO_DIR, { recursive: true });
    const r = {};
    try {
        await waitFor(() => projectTabs.allTabs().length > 0);
        const tabs = projectTabs.allTabs();
        const hostsNow = Array.from(new Set(tabs.map(tab => tab.host)));
        r.windows = hostsNow.length;
        r.tabs = hostsNow.map(host => host.tabs.map(tab => `${tab.label}:${tab.title}${tab.lazyUrl ? ' (not loaded)' : ''}`));
        r.tabCount = tabs.length;
        const active = hostsNow.map(host => host.active).filter(Boolean);
        r.oneActivePerWindow = active.length === hostsNow.length;
        // only the active tabs have loaded, and each shows the folder of its tab
        r.loadedOnlyActive = tabs.every(tab => !!tab.lazyUrl === !active.includes(tab));
        r.notLoadedHaveNoPage = tabs.filter(tab => tab.lazyUrl).every(tab => !tab.webContents.getURL());
        r.activeReady = [];
        for (const tab of active) {
            const readyMs = await waitReady(tab);
            const inPage = await tab.webContents.executeJavaScript(
                `brackets.getModule("project/ProjectManager").getProjectRoot().fullPath`, true).catch(() => '');
            r.activeReady.push({ label: tab.label, readyMs, folderMatches: inPage.replace(/\/$/, '').endsWith(path.basename(tab.projectPath)) });
        }
        // each window is where it was, with the size it had, on the same display
        const { screen } = require('electron');
        const samePath = (a, b) => path.resolve(a) === path.resolve(b);
        const displayOf = bounds => screen.getDisplayMatching(bounds).id;
        r.placed = ((sessionOfLastRun && sessionOfLastRun.windows) || []).map(saved => {
            const host = hostsNow.find(candidate => samePath(candidate.tabs[0].projectPath, saved.tabs[0]));
            const now = host && host.win.getNormalBounds();
            const near = (a, b, by) => Math.abs(a - b) <= by;
            return { saved: saved.bounds, now, display: now && displayOf(now), displays: screen.getAllDisplays().length,
                // the window manager may move a window by the size of its frame
                ok: !!now && near(now.width, saved.bounds.width, 4) && near(now.height, saved.bounds.height, 4) &&
                    near(now.x, saved.bounds.x, 60) && near(now.y, saved.bounds.y, 60) &&
                    displayOf(now) === displayOf(saved.bounds) && host.win.isMaximized() === saved.isMaximized };
        });
        // --expect-fresh: the session is not opened again, the app starts with one window as a first start does
        const expectFresh = process.argv.includes('--expect-fresh');
        r.windowsPlaced = expectFresh || (r.placed.length === hostsNow.length && r.placed.every(window => window.ok));
        r.asked = askedToReopen;
        r.askedAsExpected = askedToReopen === (arg('expect-asked', 'false') === 'true');
        r.copyKept = fs.existsSync(path.join(path.dirname(require('../tab-session').sessionFilePath()),
            'tab-session.last.json'));
        r.copyAsExpected = !expectFresh || !askedToReopen || r.copyKept;
        // a fresh start that the user chose opens the default project, not the project Phoenix had open last
        const defaultProject = sessionOfLastRun && sessionOfLastRun.defaultProject;
        r.freshProject = expectFresh && askedToReopen ? tabs[0].projectPath : undefined;
        r.freshAsExpected = !(expectFresh && askedToReopen) ||
            (!!defaultProject && !!tabs[0].projectPath && samePath(tabs[0].projectPath, defaultProject));
        r.mainIsLoaded = tabs.some(tab => tab.label === 'main' && !tab.lazyUrl);
        // a tab that is not loaded loads when the user goes to it
        const lazy = tabs.find(tab => tab.lazyUrl);
        if (lazy) {
            const folder = lazy.projectPath;
            projectTabs.activate(lazy.host, lazy);
            const readyMs = await waitReady(lazy);
            const inPage = await lazy.webContents.executeJavaScript(
                `brackets.getModule("project/ProjectManager").getProjectRoot().fullPath`, true).catch(() => '');
            r.loadsWhenShown = { label: lazy.label, readyMs, folderMatches: inPage.replace(/\/$/, '').endsWith(path.basename(folder)) };
        }
        const expectWindows = Number(arg('expect-windows', '0')), expectTabs = Number(arg('expect-tabs', '0'));
        r.ok = r.windows === expectWindows && r.tabCount === expectTabs && r.oneActivePerWindow && r.loadedOnlyActive &&
            r.notLoadedHaveNoPage && r.mainIsLoaded && r.windowsPlaced && r.askedAsExpected && r.copyAsExpected && r.freshAsExpected && r.activeReady.every(tab => tab.readyMs >= 0 && tab.folderMatches) &&
            (expectTabs === expectWindows || (!!r.loadsWhenShown && r.loadsWhenShown.readyMs >= 0 && r.loadsWhenShown.folderMatches));
    } catch (err) {
        r.error = String(err && err.stack || err);
    }
    log('session restored:', JSON.stringify(r).slice(0, 1500));
    fs.writeFileSync(path.join(SCENARIO_DIR, 'results.json'), JSON.stringify({ steps: { 'session restored': r } }, null, 2));
    if (arg('set-reopen')) {
        // the user changes the setting in Phoenix, which sends it to the shell, which keeps it
        const wanted = arg('set-reopen') === 'true';
        const sessionFile = require('../tab-session').sessionFilePath();
        const kept = () => {
            try { return JSON.parse(fs.readFileSync(sessionFile, 'utf8')).reopen; } catch (e) { return undefined; }
        };
        const loaded = projectTabs.allTabs().find(tab => !tab.lazyUrl);
        r.settingFromPhoenix = await loaded.webContents.executeJavaScript(
            `(function () { const prefs = brackets.getModule("preferences/PreferencesManager");
                if (!prefs.getPreference("reopenLastTabsAndWindows")) { return false; }
                prefs.set("reopenLastTabsAndWindows", ${wanted}); return true; })()`, true);
        if (!r.settingFromPhoenix) {
            // a Phoenix build from before the setting: the shell is told directly
            require('../tab-session').setReopenWanted(wanted);
        }
        r.settingKept = await waitFor(() => kept() === wanted, 10000, true);
        r.ok = r.ok && r.settingKept;
        fs.writeFileSync(path.join(SCENARIO_DIR, 'results.json'), JSON.stringify({ steps: { 'session restored': r } }, null, 2));
    }
    if (arg('end') === 'crash') {
        // The app ends without a quit, as in a crash: no window is asked, nothing is written. Its processes
        // are ended first, they would be left behind.
        await require('../main-app-ipc').terminateAllProcesses();
        process.kill(process.pid, 'SIGKILL');
        return;
    }
    app.quit();
    // reached only if the app does not quit
    await sleep(25000);
    app.exit(3);
}

// the session as the last run left it, read before the shell opens it again and saves its own
let sessionOfLastRun = null;
if (process.argv.includes('--restored')) {
    try {
        sessionOfLastRun = JSON.parse(fs.readFileSync(require('../tab-session').sessionFilePath(), 'utf8'));
    } catch (e) {
        console.error('No session of the last run:', e.message);
    }
}

// --reopen-answer=reopen|fresh: what the user answers if the shell asks whether to open the session again
// (it asks after a run that did not end by a quit)
let askedToReopen = false;
require('../project-tabs').setReopenAnswerForTest(() => {
    askedToReopen = true;
    return arg('reopen-answer', 'reopen') === 'reopen';
});

require('../main.js');

if (process.argv.includes('--restored')) {
    app.whenReady().then(() => runRestoreCheck().catch(err => { console.error(err); app.exit(4); }));
} else if (SCENARIO_DIR) {
    app.whenReady().then(() => runScenario().catch(err => { console.error(err); app.exit(4); }));
} else if (TABS.length) {
    app.whenReady().then(async () => {
        const projectTabs = require('../project-tabs');
        await waitFor(() => projectTabs.allTabs().length > 0);
        for (const p of TABS) {
            await projectTabs.openProjectInTab(projectTabs.getLastFocusedHost(), p);
        }
        // --updater=ready|downloading|updated|failed|uptodate|available: the updater page in that state, to look at
        const updaterStatus = arg('updater');
        if (updaterStatus) {
            const appUpdater = require('../app-updater');
            const page = () => appUpdater.getView().webContents;
            await waitFor(async () => !!(await page().executeJavaScript('!!window.updaterTest').catch(() => false)), 60000);
            const notes = '## What is new in 99.0.0\\n### Project tabs\\n- Open several projects side by side, each in its own tab.\\n' +
                '- `Ctrl+T` opens a new tab.\\n### Fixes\\n- Live Preview reloads faster.\\n- See the [full release notes](https://phcode.dev).';
            // a stand-in for the installer: nothing is installed from here
            await page().executeJavaScript(`window.updaterTest.setPlatformInstall(() => new Promise(r => setTimeout(r, 4000)));
                window.updaterTest.setInstallPending(${updaterStatus === 'ready'});
                window.updaterTest.setState({ status: '${updaterStatus}', version: '99.0.0', percent: 40, totalMB: 118,
                notes: '${notes}' }); window.electronAPI.updaterShow(); 1`);
            await waitFor(() => appUpdater.getState().status === updaterStatus && appUpdater.isShownIn(
                projectTabs.getLastFocusedHost()), 10000);
            fs.writeFileSync(path.join(DATA_DIR, 'updater-page.png'), (await page().capturePage()).toPNG());
        }
    });
}
