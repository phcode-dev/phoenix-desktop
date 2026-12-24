/**
 * Windows only: opens a URL in a browser that the user picked (Chrome, Firefox or Edge), not in the default
 * browser. Used by the live preview "open in <browser>" buttons.
 *
 * Why the shell does this in Windows and not PhNode as in macOS and Linux: launching the browser from the
 * node process got the app flagged as a trojan by Kaspersky (Phoenix commit 3dd832d46, 2024-09-01). So the
 * app starts the browser executable itself, with the URL as a plain argument. No shell reads the URL.
 *
 * Where the browser is, in this order:
 * 1. The folders it is normally installed in. A file check, no process is started.
 * 2. The "App Paths" registry entry of the browser, read with reg.exe. Windows keeps the install location
 *    there (it is what `start chrome` uses), so this finds installs in folders the user chose.
 * 3. If the browser is not found, or does not start, the URL opens in the default browser, so that the
 *    click always does something.
 *
 * Everything Windows specific about this lives in this file.
 */

const { execFile, spawn } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');

// folders are relative to %ProgramFiles%, %ProgramFiles(x86)% and %LOCALAPPDATA% (an install for one user)
const BROWSERS = {
    chrome: { exe: 'chrome.exe', installDir: path.join('Google', 'Chrome', 'Application') },
    firefox: { exe: 'firefox.exe', installDir: 'Mozilla Firefox' },
    edge: { exe: 'msedge.exe', installDir: path.join('Microsoft', 'Edge', 'Application') }
};

const APP_PATHS_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\App Paths';
const REG_QUERY_TIMEOUT_MS = 5000;

// browser name -> path of its executable, from the last time it was found
const _foundPaths = {};

async function _exists(filePath) {
    try {
        // lstat and not access: the store app shortcuts in WindowsApps are links that cannot be followed
        await fsp.lstat(filePath);
        return true;
    } catch (err) {
        return false;
    }
}

function _candidatePaths(browser) {
    const env = process.env;
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    const candidates = roots.map(root => path.join(root, browser.installDir, browser.exe));
    if (env.LOCALAPPDATA) {
        // a browser installed from the Microsoft Store (Eg. Firefox) has a shortcut with its exe name here
        candidates.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', browser.exe));
    }
    // the same root can be listed twice (Eg. ProgramFiles and ProgramFiles(x86) in 32 bit windows)
    return candidates.filter((candidate, index) => candidates.indexOf(candidate) === index);
}

/**
 * Reads the default value of a registry key with reg.exe. Resolves to null if there is no such key or value.
 * @param {string} key Eg. `HKCU\Software\...\App Paths\chrome.exe`
 * @param {string} [view] `/reg:32` or `/reg:64` to read that view of the registry
 */
function _readRegistryDefaultValue(key, view) {
    return new Promise((resolve) => {
        const regPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
        const args = ['query', key, '/ve'];
        if (view) {
            args.push(view);
        }
        execFile(regPath, args, { timeout: REG_QUERY_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
            if (err) {
                // reg.exe exits with 1 if the key is not there
                resolve(null);
                return;
            }
            // The line is like `    (Default)    REG_SZ    C:\Program Files\...\chrome.exe`. The name
            // `(Default)` is translated in other languages, so only the type and what follows are matched.
            for (const line of `${stdout}`.split(/\r?\n/)) {
                const match = line.match(/\sREG_(EXPAND_)?SZ\s+(.+?)\s*$/);
                if (match) {
                    let value = match[2].trim().replace(/^"(.*)"$/, '$1');
                    if (match[1]) {
                        value = value.replace(/%([^%]+)%/g, (whole, name) => process.env[name] || whole);
                    }
                    resolve(value || null);
                    return;
                }
            }
            resolve(null);
        });
    });
}

async function _findInRegistry(browser) {
    // an install for the current user first, then for all users (64 bit and 32 bit view)
    const lookups = [
        [`HKCU\\${APP_PATHS_KEY}\\${browser.exe}`],
        [`HKLM\\${APP_PATHS_KEY}\\${browser.exe}`, '/reg:64'],
        [`HKLM\\${APP_PATHS_KEY}\\${browser.exe}`, '/reg:32']
    ];
    for (const [key, view] of lookups) {
        const value = await _readRegistryDefaultValue(key, view);
        // only take what is the executable we asked for, and is really there
        if (value && path.basename(value).toLowerCase() === browser.exe && await _exists(value)) {
            return value;
        }
    }
    return null;
}

/**
 * Finds the executable of the browser. Resolves to null if it is not installed (or not found).
 * @param {string} browserName `chrome`, `firefox` or `edge`
 * @returns {Promise<string|null>}
 */
async function findWindowsBrowserPath(browserName) {
    const browser = BROWSERS[browserName];
    if (!browser) {
        throw new Error(`Browser '${browserName}' is not supported.`);
    }
    if (_foundPaths[browserName] && await _exists(_foundPaths[browserName])) {
        return _foundPaths[browserName];
    }
    delete _foundPaths[browserName];
    for (const candidate of _candidatePaths(browser)) {
        if (await _exists(candidate)) {
            _foundPaths[browserName] = candidate;
            return candidate;
        }
    }
    const fromRegistry = await _findInRegistry(browser);
    if (fromRegistry) {
        _foundPaths[browserName] = fromRegistry;
    }
    return fromRegistry;
}

function _startBrowser(browserPath, url) {
    return new Promise((resolve, reject) => {
        // The URL is one argument of the process, no shell reads it. It always starts with http(s), so the
        // browser cannot take it for one of its own command line options.
        const child = spawn(browserPath, [url], { detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

/**
 * Opens the URL in the given browser. Falls back to the default browser if that browser cannot be found
 * or started.
 * @param {string} url an http or https URL
 * @param {string} browserName `chrome`, `firefox` or `edge`
 * @param {function(string): Promise} openInDefaultBrowser Eg. electron's shell.openExternal
 * @returns {Promise<string>} the name of the browser that was started, or `default`
 */
async function openUrlInWindowsBrowser(url, browserName, openInDefaultBrowser) {
    if (!BROWSERS[browserName]) {
        throw new Error(`Browser '${browserName}' is not supported.`);
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    } catch (err) {
        throw new Error('Not a valid URL to open in the browser.');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Only http and https URLs can be opened in the browser.');
    }
    const urlToOpen = parsedUrl.href;
    try {
        const browserPath = await findWindowsBrowserPath(browserName);
        if (browserPath) {
            await _startBrowser(browserPath, urlToOpen);
            return browserName;
        }
        console.error(`${browserName} was not found in this machine, opening the URL in the default browser.`);
    } catch (err) {
        delete _foundPaths[browserName];
        console.error(`Could not start ${browserName}, opening the URL in the default browser:`, err.message);
    }
    await openInDefaultBrowser(urlToOpen);
    return 'default';
}

module.exports = { openUrlInWindowsBrowser, findWindowsBrowserPath };
