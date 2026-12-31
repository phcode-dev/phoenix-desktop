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
 * A local build is unsigned (the build scripts set CSC_IDENTITY_AUTO_DISCOVERY=false). The release
 * build in CI is signed: src-build/ciReleaseElectronInstaller.js sets PHOENIX_SIGN=true and the
 * environment variables with the certificates. macOS: the app is signed and notarized, the DMG is
 * signed (and notarized by that script). Windows: installer/winSign.js signs the files.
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
const isSigned = process.env.PHOENIX_SIGN === 'true';

// "phoenix-code-experimental-build": the linux product name, binary name and StartupWMClass
const kebabName = productName.toLowerCase().replace(/\s+/g, '-');
// "Phoenix.Code.Experimental.Build": prefix of the Windows and macOS release assets. No spaces: GitHub
// turns a space in an asset name into a dot, and the update files must have the name that is uploaded.
// updateNotification.js finds the stage of a Tauri release from this prefix.
const dottedName = productName.split(/\s+/).join('.');
// Tauri named the Apple Silicon build aarch64. The site download links use that name.
// PHOENIX_TARGET_ARCH is set by the build scripts when they build for another architecture.
const macArchName = (process.env.PHOENIX_TARGET_ARCH || process.arch) === 'arm64' ? 'aarch64' : 'x64';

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

// The languages of the Windows installer: those of the Tauri installer (tauri.conf.json,
// bundle.windows.nsis.languages) that electron-builder can build. Left out, because
// electron-builder has no usable id for them: Asturian, Bosnian, Esperanto, Farsi, Kurdish,
// Luxembourgish, Norwegian Nynorsk, Scots Gaelic, Serbian (Latin), Slovenian, Uzbek. Hindi is left
// out because its language file in the NSIS that electron-builder uses (3.0.4.1) does not compile.
// Also left out (owner decision, 2026-12-27): the languages whose NSIS language file lacks some
// texts, which makes NSIS warn and electron-builder fail the build: Afrikaans, Breton, Bulgarian,
// Catalan, Croatian, Estonian, Galician, Georgian, Greek, Icelandic, Irish, Latvian, Lithuanian,
// Macedonian, Malay, Pashto, Romanian, Serbian, Welsh. The installer is in English for them.
// electron-builder has its own texts (the install for one user or all users, the app is running)
// in the languages it bundles; in the other languages these few texts are in English.
const WINDOWS_INSTALLER_LANGUAGES = [
    'en_US', 'sq_AL', 'ar_SA', 'hy_AM', 'eu_ES', 'be_BY', 'co_FR', 'cs_CZ', 'da_DK', 'nl_NL', 'fi_FI',
    'fr_FR', 'de_DE', 'he_IL', 'hu_HU', 'id_ID', 'it_IT', 'ja_JP', 'ko_KR', 'mn_MN', 'nb_NO', 'pl_PL',
    'pt_PT', 'pt_BR', 'ru_RU', 'zh_CN', 'sk_SK', 'es_ES', 'sv_SE', 'tt_RU', 'th_TH', 'zh_TW', 'tr_TR',
    'uk_UA', 'vi_VN'
];

// The lines of text that our additions to the Windows installer (installer/installer.nsh) show above the
// progress bar are in installer/installerStrings.json, per installer language. NSIS needs them as
// LangString lines, with the Windows id of the language. That file is written here, each time the
// config is loaded, and installer.nsh includes it. A language or a line that is missing in the JSON
// file is in English: NSIS fails the build when a text is missing for a language of the installer.
const INSTALLER_STRINGS_NSH = path.join(__dirname, 'installer', 'installerStrings.generated.nsh');
// placeholder in the JSON file -> what stands there in the NSIS script
const INSTALLER_STRING_PLACEHOLDERS = {
    '{product}': '${PRODUCT_NAME}',
    '{version}': '${VERSION}',
    '{folder}': '$R8' // the folder of the earlier install, see PhoenixUninstallTauri
};

function toNsisString(text) {
    const placeholders = [];
    // take the placeholders out, escape what NSIS reads as its own ($, quotes), put them back
    let escaped = text.replace(/\{[a-z]+\}/g, (found) => {
        if (!INSTALLER_STRING_PLACEHOLDERS[found]) {
            throw new Error(`installerStrings.json: unknown placeholder ${found} in "${text}"`);
        }
        placeholders.push(INSTALLER_STRING_PLACEHOLDERS[found]);
        return `\u0000${placeholders.length - 1}\u0000`;
    });
    escaped = escaped.replace(/\$/g, '$$$$').replace(/"/g, '$\\"').replace(/\r?\n/g, ' ');
    return escaped.replace(/\u0000(\d+)\u0000/g, (found, index) => placeholders[Number(index)]);
}

function writeWindowsInstallerStrings() {
    const { lcid } = require('app-builder-lib/out/util/langs');
    const strings = readJSON('installer/installerStrings.json');
    const english = strings.en_US;
    const lines = [
        '; Written by electron-builder.config.js from installerStrings.json. Do not edit, not in git.'
    ];
    for (const language of WINDOWS_INSTALLER_LANGUAGES) {
        if (!lcid[language]) {
            throw new Error(`No Windows language id for the installer language ${language}`);
        }
        for (const key of Object.keys(english)) {
            const text = (strings[language] && strings[language][key]) || english[key];
            lines.push(`LangString phoenixText_${key} ${lcid[language]} "${toNsisString(text)}"`);
        }
    }
    fs.writeFileSync(INSTALLER_STRINGS_NSH, lines.join('\r\n') + '\r\n');
}

if (process.platform === 'win32') {
    writeWindowsInstallerStrings();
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
        '!installer/**',
        '!test-tabs/**',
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
        // nsis: the installer. zip: the portable app, the unpacked app folder as it is.
        target: ['nsis', 'zip'],
        // The name of the portable zip. The installer has its own name, see nsis below.
        // Phoenix.Code_5.6.0_x64_windows_portable.zip, Phoenix.Code_5.6.0_arm64_windows_portable.zip
        artifactName: `${dottedName}_\${version}_\${arch}_windows_portable.\${ext}`,
        icon: '../src-tauri/icons/icon.ico',
        // The test runner is left without icon and version info, it does not need them.
        signAndEditExecutable: !isTestRunner,
        // Signed release build: electron-builder gives every file to sign to this function.
        // sha256 only, or it would sign every file twice.
        ...(isSigned ? { sign: require('./installer/winSign.js'), signingHashAlgorithms: ['sha256'] } : {})
    },

    nsis: {
        // One installer for both kinds of install. It asks "only for me" or "anyone who uses this
        // computer". Only the second one asks for administrator rights (UAC), and installs system wide.
        // Silent install: `/S` or `/S /currentuser` for the user, `/S /allusers` for all users.
        oneClick: false,
        perMachine: false,
        allowElevation: true,
        allowToChangeInstallationDirectory: false,
        // The page with the licence agreement, as in the Tauri installer. The text is a copy of
        // src-tauri/license/phoenix-eula. See src-tauri/license/readme.md before changing it.
        license: 'installer/license.txt',
        // The installer asks for its language at start (not in a silent install).
        displayLanguageSelector: true,
        installerLanguages: WINDOWS_INSTALLER_LANGUAGES,
        // removes the Tauri install of the user
        include: 'installer/installer.nsh',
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
        entitlementsInherit: '../entitlements.plist',
        // Signed release build: electron-builder signs every binary in the app with the Developer ID
        // certificate (CSC_LINK) and has Apple notarize the app (APPLE_ID,
        // APPLE_APP_SPECIFIC_PASSWORD).
        notarize: isSigned ? { teamId: process.env.APPLE_TEAM_ID } : false,
        extendInfo: {
            // The file types that Finder offers in "Open With". Finder sends the files as
            // open-file events, see main.js.
            CFBundleDocumentTypes: require('./installer/macDocumentTypes.json')
        }
    },

    dmg: {
        // Signed release build: sign the DMG too. ciReleaseElectronInstaller.js then has Apple
        // notarize it and staples the ticket to it, so that it opens without a warning offline.
        sign: isSigned,
        // no blockmap file: the DMG is not used for updates, and stapling would make it stale
        writeUpdateInfo: false,
        // Phoenix.Code_5.6.0_x64.dmg, Phoenix.Code_5.6.0_aarch64.dmg
        artifactName: `${dottedName}_\${version}_${macArchName}.\${ext}`
    }
};
