/**
 * electron-builder configuration for all platforms and stages.
 *
 * The stage (dev, staging, production) comes from config-effective.json, which the build scripts in
 * src-build write before they call electron-builder. It gives the product name and the app identifier.
 *
 * Linux keeps the names it has always had (kebab-case product name, `io.phcode.dev` app id for every
 * stage). Do not change them: installed AppImages and their desktop files depend on them.
 *
 * Windows and macOS use the names of the Tauri app that they replace, so that the keychain entries,
 * the installed app name and the release asset names stay the same:
 *   dev         io.phcode.dev      Phoenix Code Experimental Build
 *   staging     io.phcode.staging  Phoenix Code Pre-release
 *   production  io.phcode          Phoenix Code
 *
 * Code signing is not configured here. A local build is unsigned (the build scripts set
 * CSC_IDENTITY_AUTO_DISCOVERY=false). Signing is added for the CI release builds, see electron-port.md.
 *
 * Set PHOENIX_TEST_RUNNER=true to build the unpacked test runner app for Windows and macOS
 * (see buildElectronTestRunnerDir in src-build/createDistTestRelease.js).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function readJSON(fileName) {
    return JSON.parse(fs.readFileSync(path.join(__dirname, fileName), 'utf8'));
}

// config-effective.json is written by the build scripts. config.json (dev) is the fallback.
const stageConfig = fs.existsSync(path.join(__dirname, 'config-effective.json'))
    ? readJSON('config-effective.json') : readJSON('config.json');
const productName = stageConfig.productName.trim(); // "Phoenix Code Experimental Build"
const identifier = stageConfig.identifier; // "io.phcode.dev"

const isLinux = process.platform === 'linux';
const isTestRunner = process.env.PHOENIX_TEST_RUNNER === 'true';

// "phoenix-code-experimental-build": the linux product name, binary name and StartupWMClass
const kebabName = productName.toLowerCase().replace(/\s+/g, '-');
// "Phoenix.Code.Experimental.Build": prefix of the Windows and macOS release assets. No spaces: GitHub
// turns a space in an asset name into a dot, and the update files must have the name that is uploaded.
// updateNotification.js finds the stage of a Tauri release from this prefix.
const dottedName = productName.split(/\s+/).join('.');
// Tauri named the Apple Silicon build aarch64. The site download links use that name.
const macArchName = process.arch === 'arm64' ? 'aarch64' : 'x64';

function getProductName() {
    if (isLinux) {
        return kebabName;
    }
    return isTestRunner ? 'phoenix-test-runner' : productName;
}

const extraMetadata = { main: 'main.js' };
if (!isLinux && !isTestRunner) {
    // app.getName(), and with it the userData folder and the single instance lock, come from the
    // productName in the packaged package.json. Without this every stage would share the dev name.
    extraMetadata.productName = productName;
}

/**
 * macOS, unsigned local build only: electron-builder skips code signing altogether, which leaves the
 * app with the signature of the stock Electron binary. That signature no longer matches the app, so
 * Apple Silicon refuses to run it once it has been copied to another Mac. An ad-hoc signature (no
 * identity) makes the app consistent again. It runs before the DMG is made.
 */
function adHocSignUnsignedMacApp(context) {
    if (context.electronPlatformName !== 'darwin' || process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false') {
        return;
    }
    const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    console.log(`  • ad-hoc signing the unsigned app  path=${appPath}`);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
}

module.exports = {
    afterPack: adHocSignUnsignedMacApp,

    appId: isLinux ? 'io.phcode.dev' : identifier,
    productName: getProductName(),
    copyright: 'Copyright (c) 2022 - present Core.ai',

    asar: true,

    files: [
        '**/*',
        '!dist/**',
        '!src-node/**',
        '!bin/**',
        '!phoenix-dist/**',
        '!electron-builder.config.js'
    ],

    asarUnpack: [
        'node_modules/keytar/**'
    ],

    extraResources: [
        { from: 'src-node', to: 'src-node' },
        { from: 'bin', to: 'bin' },
        { from: 'phoenix-dist', to: 'phoenix-dist' },
        { from: '../src-tauri/icons/icon.png', to: 'icon.png' }
    ],

    extraMetadata,

    publish: null,

    linux: {
        target: ['AppImage'],
        category: 'Development',
        icon: '../src-tauri/icons'
    },

    win: {
        target: ['nsis'],
        icon: '../src-tauri/icons/icon.ico',
        // The test runner is left without icon and version info, it does not need them.
        signAndEditExecutable: !isTestRunner
    },

    nsis: {
        // One installer for both kinds of install. It asks "only for me" or "anyone who uses this
        // computer". Only the second one asks for administrator rights (UAC), and installs system wide.
        // Silent install: `/S` or `/S /currentuser` for the user, `/S /allusers` for all users.
        oneClick: false,
        perMachine: false,
        allowElevation: true,
        allowToChangeInstallationDirectory: false,
        shortcutName: productName,
        uninstallDisplayName: productName,
        // Phoenix.Code_5.6.0_x64-setup.exe, Phoenix.Code_5.6.0_arm64-setup.exe
        artifactName: `${dottedName}_\${version}_\${arch}-setup.\${ext}`
    },

    mac: {
        target: ['dmg'],
        icon: '../src-tauri/icons-mac/icon.icns',
        category: 'public.app-category.developer-tools',
        hardenedRuntime: true,
        entitlements: '../entitlements.plist',
        entitlementsInherit: '../entitlements.plist'
    },

    dmg: {
        // Phoenix.Code_5.6.0_x64.dmg, Phoenix.Code_5.6.0_aarch64.dmg
        artifactName: `${dottedName}_\${version}_${macArchName}.\${ext}`
    }
};
