/**
 * IPC handlers for electronAppAPI
 * Preload location: contextBridge.exposeInMainWorld('electronAppAPI', { ... })
 *
 * NOTE: This file is copied from phoenix-fs library. Do not modify without
 * updating the source library. Only add new Phoenix-specific handlers to main-window-ipc.js.
 */

const { app, ipcMain } = require('electron');
const { spawn } = require('child_process');
const readline = require('readline');
const path = require('path');
const { productName } = require('./config');
const { assertTrusted } = require('./ipc-security');
const { kindOfPath, pickWhatToOpen } = require('./open-paths');

let processInstanceId = 0;

// Path to main.js - used to filter it out from CLI args in dev mode
const mainScriptPath = path.resolve(__dirname, 'main.js');

/**
 * Filter CLI args to remove internal Electron arguments.
 * In dev mode, process.argv includes: [electron, main.js, ...userArgs]
 * In production, it includes: [app, ...userArgs]
 * This function filters out the main.js entry point in dev mode.
 */
function filterCliArgs(args) {
    if (!args || args.length === 0) {
        return args;
    }

    const normalizedMainScript = mainScriptPath.toLowerCase();

    return args.filter(arg => {
        // Resolve to handle both absolute and relative paths
        const resolvedArg = path.resolve(arg).toLowerCase();
        return resolvedArg !== normalizedMainScript;
    });
}
// macOS "Open With" and files dropped on the dock icon. Finder does not pass the files as
// arguments, it sends an open-file event for each one (see main.js).
// Files that arrive before the first window has read the arguments are kept here and given to
// the windows as if they were arguments, so the app opens them as it opens files from the command line.
const startupOpenFiles = [];
// true once a window has read the arguments. A file that arrives after that goes to the windows
// as a single-instance event, as a file opened through a second instance of the app does.
let cliArgsRead = false;

/**
 * Handles a file that macOS asked the app to open.
 * @param {string} filePath - absolute path of the file or folder
 * @param {function(object)} sendSingleInstanceEvent - sends the payload to all windows
 */
function handleMacOpenFile(filePath, sendSingleInstanceEvent) {
    if (!cliArgsRead) {
        startupOpenFiles.push(filePath);
        return;
    }
    // "Open With" on several files and folders comes as one event for each. They are handled as one request,
    // so that the rule for files and folders that come together holds (see open-paths.js).
    macOpenFilesHeld.push(filePath);
    clearTimeout(macOpenFilesTimer);
    macOpenFilesTimer = setTimeout(() => {
        const paths = macOpenFilesHeld;
        macOpenFilesHeld = [];
        // The first entry stands for the executable, as in an argument list. Phoenix ignores it.
        // "macOSEvent" is what the Tauri shell sent for these events.
        sendSingleInstanceEvent({
            args: ["macOSEvent", ...paths],
            cwd: ""
        });
    }, MAC_OPEN_FILES_QUIET_MS);
}

/** The arguments the app was started with that are no files or folders to open. */
function getStartupFlags() {
    return filterCliArgs(process.argv).slice(1).filter(arg => typeof arg === 'string' && arg.startsWith('-'));
}

/**
 * The files and folders the app was started with, for a start where the shell opens them and not the first
 * Phoenix instance (the session of the last run was opened again). Files that macOS asks to open from now
 * on come as requests.
 * @return {string[]} absolute paths
 */
function takeStartupOpenPaths() {
    cliArgsRead = true;
    const openPaths = filterCliArgs(process.argv).slice(1)
        .filter(arg => typeof arg === 'string' && arg && !arg.startsWith('-'))
        .map(arg => path.resolve(arg)).filter(fullPath => !!kindOfPath(fullPath));
    openPaths.push(...startupOpenFiles.splice(0));
    return openPaths;
}

// how long no further open-file event must come before the ones that came are handled
const MAC_OPEN_FILES_QUIET_MS = 150;
let macOpenFilesHeld = [];
let macOpenFilesTimer = null;

/**
 * The arguments the first Phoenix instance opens at the start of the app. Of the files and folders in them
 * only what pickWhatToOpen() picks is left; every other argument stays as it is.
 * @param {string[]} args the first one is the executable
 * @return {string[]}
 */
function narrowStartupArgs(args) {
    const isOpenPath = (arg, index) => index > 0 && typeof arg === 'string' && arg && !arg.startsWith('-') &&
        !!kindOfPath(path.resolve(arg));
    const resolved = args.filter((arg, index) => isOpenPath(arg, index)).map(arg => path.resolve(arg));
    if (resolved.length < 2) {
        return args;
    }
    const { files, folder } = pickWhatToOpen(resolved);
    const kept = folder ? [folder] : files;
    return args.filter((arg, index) => !isOpenPath(arg, index) || kept.includes(path.resolve(arg)));
}

// Map of instanceId -> { process, terminated }
const spawnedProcesses = new Map();

function waitForTrue(fn, timeout) {
    return new Promise((resolve) => {
        const startTime = Date.now();
        function check() {
            if (fn()) {
                resolve(true);
            } else if (Date.now() - startTime > timeout) {
                resolve(false);
            } else {
                setTimeout(check, 50);
            }
        }
        check();
    });
}

async function terminateAllProcesses() {
    for (const [, instance] of spawnedProcesses) {
        if (!instance.terminated) {
            try {
                instance.process.kill();
            } catch (e) {
                // Process may already be terminated
            }

            await waitForTrue(() => instance.terminated, 1000);
        }
    }
}

function registerAppIpcHandlers() {
    // Spawn a child process and forward stdio to the calling renderer.
    // Returns an instanceId so the renderer can target the correct process.
    ipcMain.handle('spawn-process', async (event, command, args) => {
        assertTrusted(event);
        const instanceId = ++processInstanceId;
        const sender = event.sender;
        console.log(`Spawning: ${command} ${args.join(' ')} (instance ${instanceId})`);

        const childProcess = spawn(command, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            // windows: do not show a console window for the spawned process
            windowsHide: true
        });

        const instance = { process: childProcess, terminated: false };
        spawnedProcesses.set(instanceId, instance);

        // The process belongs to the page that started it, which stops it when it closes. A page that is gone
        // without doing that (its renderer crashed, or a project tab was removed without asking it) must not
        // leave the process running.
        const stopIfPageIsGone = () => {
            if (!instance.terminated) {
                console.log(`The page of process (instance ${instanceId}) is gone, stopping the process`);
                try {
                    childProcess.kill();
                } catch (e) {
                    // the process may have ended already
                }
            }
        };
        sender.once('destroyed', stopIfPageIsGone);
        sender.once('render-process-gone', stopIfPageIsGone);
        childProcess.once('close', () => {
            if (!sender.isDestroyed()) {
                sender.removeListener('destroyed', stopIfPageIsGone);
                sender.removeListener('render-process-gone', stopIfPageIsGone);
            }
        });

        const rl = readline.createInterface({
            input: childProcess.stdout,
            crlfDelay: Infinity
        });

        rl.on('line', (line) => {
            if (!sender.isDestroyed()) {
                sender.send('process-stdout', instanceId, line);
            }
        });

        childProcess.stderr.on('data', (data) => {
            if (!sender.isDestroyed()) {
                sender.send('process-stderr', instanceId, data.toString());
            }
        });

        childProcess.on('close', (code, signal) => {
            instance.terminated = true;
            console.log(`Process (instance ${instanceId}) exited with code ${code} and signal ${signal}`);
            if (!sender.isDestroyed()) {
                sender.send('process-close', instanceId, { code, signal });
            }
        });

        childProcess.on('error', (err) => {
            instance.terminated = true;
            console.error(`Failed to start process (instance ${instanceId}):`, err);
            if (!sender.isDestroyed()) {
                sender.send('process-error', instanceId, { message: err.message, code: err.code });
            }
        });

        return instanceId;
    });

    // Write data to a specific spawned process stdin
    ipcMain.handle('write-to-process', (event, instanceId, data) => {
        assertTrusted(event);
        const instance = spawnedProcesses.get(instanceId);
        if (instance && !instance.terminated) {
            instance.process.stdin.write(data);
        }
    });

    ipcMain.handle('quit-app', (event, exitCode) => {
        assertTrusted(event);
        console.log('Quit requested with exit code:', exitCode);
        // This will be handled by the main module's gracefulShutdown
        app.emit('quit-requested', exitCode);
    });

    ipcMain.on('console-log', (event, message) => {
        assertTrusted(event);
        console.log('Renderer:', message);
    });

    // CLI args (mirrors Tauri's cli.getMatches for --quit-when-done / -q)
    // Filter out internal Electron args (main.js in dev mode)
    ipcMain.handle('get-cli-args', (event) => {
        assertTrusted(event);
        cliArgsRead = true;
        return narrowStartupArgs([...filterCliArgs(process.argv), ...startupOpenFiles]);
    });

    // App path (repo root when running from source)
    ipcMain.handle('get-app-path', (event) => {
        assertTrusted(event);
        return app.getAppPath();
    });

    // App name from package.json
    ipcMain.handle('get-app-name', (event) => {
        assertTrusted(event);
        return productName;
    });
}

module.exports = {
    registerAppIpcHandlers,
    terminateAllProcesses,
    filterCliArgs,
    handleMacOpenFile,
    getStartupFlags,
    takeStartupOpenPaths
};
