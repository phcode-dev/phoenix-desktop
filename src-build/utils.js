import * as fsExtra from "fs-extra";
import fs, {promises as fsPromises} from 'fs';
import * as path from "path";
import * as os from "os";
import { execSync, execFileSync } from "child_process";
import {fileURLToPath} from "url";
import {dirname} from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);


/**
 * Asynchronously removes a specified directory if it exists.
 *
 * @async
 * @function
 * @param {string} dirPath - The path of the directory to be removed.
 * @returns {Promise<string>} A promise that resolves to a string indicating whether the directory was not found or was successfully removed.
 * @throws {Error} If an error occurs during the operation, it will be logged to the console.
 */
export async function removeDir(dirPath) {
    try {
        const exists = await fsExtra.pathExists(dirPath);

        if (!exists) {
            return 'Directory not found!';
        }

        await fsExtra.remove(dirPath);
        return 'Directory removed!';
    } catch (err) {
        console.error(err);
    }
}

/**
 * Asynchronously lists all folders in a given start path that start with a specific filter.
 *
 * @param {string} startPath - The directory path where the search should start.
 * @param {string} filter - The string filter to match the beginning of the folder names.
 * @returns {Promise<string[]>} - A promise that resolves with an array of folder paths that match the filter.
 * @throws {Error} - Throws an error if there's an issue reading the directory or retrieving the stats of a file.
 *
 * @example
 * // return ['/path/to/folder1', '/path/to/folder2']
 * listFolders('/path/to', 'folder')
 *
 * @example
 * // return ['/path/to/Foo', '/path/to/FooBar']
 * listFolders('/path/to', 'Foo')
 */

export async function listFilesAndFolders(startPath, filter) {
    let files = await fsPromises.readdir(startPath);
    let folders = [];

    for (let file of files) {
        let fullPath = path.join(startPath, file);
        await fsPromises.stat(fullPath);
        if (file.startsWith(filter)) {
            folders.push(fullPath);
        }
    }
    return folders;
}

/**
 * Retrieves platform details including the operating system platform and architecture.
 * @returns {Object} An object containing the platform and architecture details.
 * @example
 * const platformDetails = getPlatformDetails();
 * console.log(platformDetails.platform); // "win" or the actual platform value
 * console.log(platformDetails.arch); // the architecture value
 */
export function getPlatformDetails() {
    const platform = os.platform();
    const arch = os.arch();
    return {
        platform: (platform === "win32") ? "win" : platform,
        arch: arch
    }
}

export function getSideCarBinName(platform, arch) {
    if (platform === "linux" && arch === "x64") {
        return "phnode-x86_64-unknown-linux-gnu";
    }
    if (platform === "darwin" && arch === "x64") {
        return "phnode-x86_64-apple-darwin";
    }
    if (platform ==="darwin" && arch === "arm64"){
        return "phnode-aarch64-apple-darwin";
    }
    if (platform === "win" && arch === "x64") {
        return "phnode-x86_64-pc-windows-msvc.exe";
    }
    if (platform === "win" && arch === "arm64") {
        return "phnode-aarch64-pc-windows-msvc.exe";
    }
   throw new Error(`unsupported ${platform} ${arch}`);
}

const METRIC_URL_FOR_STAGE = {
    "dev": "https://dev.phcode.dev/desktop-metrics.html",
    "stage": "https://staging.phcode.dev/desktop-metrics.html",
    "production": "https://phcode.dev/desktop-metrics.html"
};

/**
 * Patches the electron build inputs so each stage has a unique app identity in linux:
 *   - src-electron/package.json `desktopName` (Electron 41.5+ uses this as the Wayland app_id)
 * It is set to the kebab-case form of `productName`, which is also what
 * src-electron/electron-builder.config.js uses as the linux `productName` (the .desktop StartupWMClass
 * and binary name). Without matching values, the running window can't be paired to its .desktop entry
 * and falls back to the generic Electron icon.
 *
 * @param {string} electronDir - absolute path to src-electron/
 * @param {string} productName - stage-specific display name from config-effective.json
 *                               (e.g. "Phoenix Code", "Phoenix Code Pre-release", "Phoenix Code Experimental Build")
 */
export function patchElectronStageBranding(electronDir, productName) {
    const appId = productName.toLowerCase().trim().replace(/\s+/g, '-');
    console.log(`Patching electron stage branding -> ${appId}`);

    const pkgPath = path.join(electronDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath));
    pkg.desktopName = appId;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
}

export function patchTauriConfigWithMetricsHTML(tauriConf, useClonedPhoenix) {
    const platform = getPlatformDetails().platform;
    let phoenixConfigPath = (platform === "win") ? `${__dirname}\\..\\..\\phoenix\\dist\\config.json`
        : `${__dirname}/../../phoenix/dist/config.json`;
    if(useClonedPhoenix){
        phoenixConfigPath = (platform === "win") ? `${__dirname}\\..\\phoenix\\dist\\config.json`
            : `${__dirname}/../phoenix/dist/config.json`;
    }
    console.log("Reading Phoenix config file: ", phoenixConfigPath);
    let phoenixConfigJson = JSON.parse(fs.readFileSync(phoenixConfigPath));
    const phoenixStageInDist = phoenixConfigJson.config.environment;
    console.log("Phoenix stage in dist folder is: ", phoenixStageInDist);
    const metricsURLToUse = METRIC_URL_FOR_STAGE[phoenixStageInDist];
    if(!metricsURLToUse){
        throw new Error("Unknown Phoenix stage(config.environment) in file " + phoenixConfigPath);
    }
    const window = tauriConf.tauri.windows[1];
    if(window.label !== "healthData"){
        throw new Error("Expected tauriConf.json- tauri.windows[1].label to be 'healthData'");
    }
    window.url = metricsURLToUse;
    const metricsPageURL = new URL(metricsURLToUse)
    const dangerousRemoteDomainIpcAccess = tauriConf.tauri.security.dangerousRemoteDomainIpcAccess;
    for(let ipc of dangerousRemoteDomainIpcAccess) {
        if(ipc.windows.includes("healthData")){
            ipc.scheme = "https";
            ipc.domain = metricsPageURL.host;
        }
    }
    console.log("Window Metrics url ", tauriConf.tauri.windows[1].url);
}
/**
 * Removes the packages that npm installed into a src-node copy as links (`file:` dependencies).
 * phoenix/src-node/package.json has `"phoenix": "file:.."`, which npm installs as the link
 * node_modules/phoenix -> the folder above src-node. In the app that is a link to the folder the
 * link itself is in. Nothing uses it, and an installer cannot package it (the MSI build fails with
 * "cannot find the file ...\node_modules\phoenix").
 *
 * @param {string} srcNodeDir - absolute path to the src-node copy
 */
export function removeLinkedNodeModules(srcNodeDir) {
    const nodeModulesDir = path.join(srcNodeDir, 'node_modules');
    if (!fs.existsSync(nodeModulesDir)) {
        return;
    }
    for (const name of fs.readdirSync(nodeModulesDir)) {
        const entry = path.join(nodeModulesDir, name);
        // a windows junction is reported as a symbolic link too
        if (!fs.lstatSync(entry).isSymbolicLink()) {
            continue;
        }
        console.log(`Removing linked package ${entry}`);
        try {
            fs.unlinkSync(entry);
        } catch (e) {
            // a windows junction is removed as a folder. This removes the link, not what it points to.
            fs.rmdirSync(entry);
        }
    }
}

// The archive of Windows tools (rcedit, signtool) that electron-builder 24 downloads by itself.
const WIN_CODE_SIGN_VERSION = 'winCodeSign-2.6.0';
const WIN_CODE_SIGN_URL = 'https://github.com/electron-userland/electron-builder-binaries/releases/download/' +
    `${WIN_CODE_SIGN_VERSION}/${WIN_CODE_SIGN_VERSION}.7z`;

/**
 * Windows only. electron-builder sets the icon and version info of the exe with tools from its
 * winCodeSign archive. The archive also has macOS files that are symbolic links, and unpacking it
 * fails with "A required privilege is not held by the client" for a user who is not allowed to create
 * symbolic links (no Developer Mode, not an administrator terminal). electron-builder then fails the
 * build. So put the archive in the electron-builder cache ourselves, without its macOS folder.
 * electron-builder uses the cached folder and does not download it again.
 *
 * @param {string} electronDir - absolute path to src-electron/
 */
async function ensureWinCodeSignCache(electronDir) {
    const cacheRoot = process.env.ELECTRON_BUILDER_CACHE ||
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron-builder', 'Cache');
    const winCodeSignDir = path.join(cacheRoot, 'winCodeSign');
    const targetDir = path.join(winCodeSignDir, WIN_CODE_SIGN_VERSION);
    if (fs.existsSync(path.join(targetDir, 'rcedit-x64.exe'))) {
        return;
    }
    console.log(`Preparing the electron-builder Windows tools in ${targetDir}`);
    fs.mkdirSync(winCodeSignDir, { recursive: true });
    const archivePath = path.join(winCodeSignDir, `${WIN_CODE_SIGN_VERSION}-phoenix.7z`);
    const response = await fetch(WIN_CODE_SIGN_URL);
    if (!response.ok) {
        throw new Error(`Could not download ${WIN_CODE_SIGN_URL}: ${response.status}`);
    }
    fs.writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
    const sevenZip = path.join(electronDir, 'node_modules', '7zip-bin', 'win', os.arch() === 'arm64' ? 'arm64' : 'x64', '7za.exe');
    fs.rmSync(targetDir, { recursive: true, force: true });
    execFileSync(sevenZip, ['x', '-bd', '-y', archivePath, `-o${targetDir}`, '-xr!darwin'], { stdio: 'inherit' });
    fs.rmSync(archivePath, { force: true });
}

/**
 * Builds the Electron app in src-electron for this platform. The stage config, src-node and
 * phoenix-dist must be in place already.
 *   linux:   always the AppImage.
 *   windows: the unpacked app (dist/win-unpacked or dist/win-arm64-unpacked), and with `bundle` also
 *            the NSIS installer.
 *   macOS:   the unpacked app (dist/mac or dist/mac-arm64), and with `bundle` also the DMG.
 * This is for local builds and is never code signed: no signing certificate is looked up in the
 * machine. Signed builds are made by the CI release workflows.
 *
 * @param {string} electronDir - absolute path to src-electron/
 * @param {boolean} bundle - also create the installer in windows and macOS
 * @param {string} [arch] - x64 or arm64. The default is the architecture of this machine.
 * @param {Object} [signEnv] - only for the signed release build in CI: the environment
 *        variables with the certificates. Without it the build is not signed.
 */
export async function buildElectronApp(electronDir, bundle, arch = os.arch(), signEnv = null) {
    const platform = getPlatformDetails().platform;
    if (platform === 'win') {
        await ensureWinCodeSignCache(electronDir);
    }
    let script = 'build:appimage';
    if (platform !== 'linux') {
        script = !bundle ? 'build:dir' : (platform === 'win' ? 'build:win' : 'build:mac');
    }
    // linux builds for this machine only, as before
    const archFlag = platform === 'linux' ? '' : ` -- --${arch}`;
    console.log(`> npm run ${script}${archFlag}`);
    execSync(`npm run ${script}${archFlag}`, {
        cwd: electronDir,
        stdio: 'inherit',
        // PHOENIX_TARGET_ARCH: electron-builder.config.js names the DMG after it
        env: signEnv
            ? { ...process.env, ...signEnv, PHOENIX_SIGN: 'true', PHOENIX_TARGET_ARCH: arch }
            : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', PHOENIX_TARGET_ARCH: arch }
    });
    const distDir = path.join(electronDir, 'dist');
    console.log(`\nBuild output in ${distDir}:`);
    for (const name of fs.readdirSync(distDir)) {
        console.log(`  ${name}`);
    }
}
