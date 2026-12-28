/**
 * Builds the signed Electron installers of a release in GitHub Actions (npm run
 * _ci-releaseElectronInstaller). Run it after `npm run _ci-release:<stage>`, which sets up
 * src-electron. It builds for the architecture of the runner.
 *
 * Windows: the NSIS installer and the portable zip. The files are signed with the certificate in
 * Azure Key Vault (src-electron/installer/winSign.js). Needs AzureSignTool in the path and the
 * environment variables AZURE_KEY_VAULT_URI, AZURE_CLIENT_ID, AZURE_TENANT_ID,
 * AZURE_CLIENT_SECRET, AZURE_CERT_NAME.
 *
 * macOS: the DMG, and the `.app.tar.gz` that the app updater installs. electron-builder signs the app and every binary in it with the Developer ID
 * certificate and has Apple notarize the app. This script then has Apple notarize the DMG and
 * staples the ticket to it. Needs APPLE_CERTIFICATE (the .p12 file in base64),
 * APPLE_CERTIFICATE_PASSWORD, APPLE_ID, APPLE_PASSWORD (an app specific password) and
 * APPLE_TEAM_ID. These are the secrets that the Tauri release builds used.
 *
 * The build fails if a signature is missing or not valid. Nothing here prints a secret or the
 * Apple team id.
 */
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join, basename } from 'path';
import fs from 'fs';
import * as os from 'os';
import { getPlatformDetails, buildElectronApp } from './utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const electronDir = join(__dirname, '..', 'src-electron');
const distDir = join(electronDir, 'dist');
const { platform } = getPlatformDetails();

const REQUIRED_ENV = {
    win: ['AZURE_KEY_VAULT_URI', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_CERT_NAME'],
    darwin: ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID']
};

/**
 * Runs a command and returns what it printed (standard output and standard error). The error of a
 * failed command has the output but not the command line, which can hold a secret.
 */
function runQuiet(command, args) {
    const result = spawnSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.error || result.status !== 0) {
        throw new Error(`${command} ${args[0]} failed (${result.error ? result.error.code : `exit code ${result.status}`}):\n${output}`);
    }
    return output;
}

/** The text without the Apple team id, for the log. */
function withoutTeamId(text) {
    return text.split(process.env.APPLE_TEAM_ID).join('<team id>');
}

function findInDist(extension) {
    const files = fs.readdirSync(distDir).filter(name => name.endsWith(extension));
    if (files.length !== 1) {
        throw new Error(`Expected one ${extension} file in ${distDir}, found: ${files.join(', ') || 'none'}`);
    }
    return join(distDir, files[0]);
}

function notarizeAndVerifyMac() {
    const appDir = fs.readdirSync(distDir).find(name => name.startsWith('mac') &&
        fs.statSync(join(distDir, name)).isDirectory());
    const appName = fs.readdirSync(join(distDir, appDir)).find(name => name.endsWith('.app'));
    const appPath = join(distDir, appDir, appName);
    const dmgPath = findInDist('.dmg');

    console.log(`\nVerifying the signature of ${appName}...`);
    runQuiet('codesign', ['--verify', '--deep', '--strict', appPath]);
    // Gatekeeper, as on the Mac of a user: fails if the app is not notarized
    const appCheck = runQuiet('spctl', ['--assess', '--type', 'execute', '--verbose=2', appPath]);
    console.log(withoutTeamId(appCheck.trim()));
    runQuiet('xcrun', ['stapler', 'validate', appPath]);
    console.log('The app is signed, notarized and stapled.');

    console.log(`\nNotarizing ${basename(dmgPath)}. This can take some minutes...`);
    const submitOutput = runQuiet('xcrun', ['notarytool', 'submit', dmgPath,
        '--apple-id', process.env.APPLE_ID,
        '--password', process.env.APPLE_PASSWORD,
        '--team-id', process.env.APPLE_TEAM_ID,
        '--wait']);
    // only the id and the status of the submission, the rest names the account
    console.log(submitOutput.split('\n').filter(line => /^\s*(id|status):/.test(line)).join('\n'));
    if (!/status:\s*Accepted/.test(submitOutput)) {
        throw new Error(`Apple did not accept ${basename(dmgPath)} for notarization.`);
    }
    runQuiet('xcrun', ['stapler', 'staple', dmgPath]);
    runQuiet('xcrun', ['stapler', 'validate', dmgPath]);
    const dmgCheck = runQuiet('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature',
        '--verbose=2', dmgPath]);
    console.log(withoutTeamId(dmgCheck.trim()));
    console.log('The DMG is signed, notarized and stapled.');

    // The update of an installed app: the app updater downloads this archive and puts the app in
    // it in place of the installed one. tar keeps the symbolic links of the app.
    // Phoenix.Code_26.0.0_aarch64.dmg -> Phoenix.Code_26.0.0_aarch64.app.tar.gz
    const archivePath = dmgPath.replace(/\.dmg$/, '.app.tar.gz');
    console.log(`\nPacking ${basename(archivePath)}...`);
    execFileSync('tar', ['-czf', archivePath, '-C', join(distDir, appDir), appName], {
        stdio: 'inherit',
        env: { ...process.env, COPYFILE_DISABLE: '1' } // no ._ files in the archive
    });
}

function verifyWindows() {
    const unpackedDir = fs.readdirSync(distDir).find(name => name.endsWith('-unpacked'));
    const appDir = join(distDir, unpackedDir);
    const appExe = fs.readdirSync(appDir).find(name => name.endsWith('.exe'));
    const filesToCheck = [
        findInDist('-setup.exe'),
        join(appDir, appExe),
        join(appDir, 'resources', 'elevate.exe'),
        join(appDir, 'resources', 'bin', 'phnode.exe')
    ];
    console.log('\nVerifying the signatures...');
    for (const file of filesToCheck) {
        const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:PHOENIX_FILE_TO_CHECK;' +
            ' "$($s.Status)|$($s.SignerCertificate.Subject)|$($s.TimeStamperCertificate.Subject)"';
        const [status, signer, timeStamper] = execFileSync('powershell',
            ['-NoProfile', '-NonInteractive', '-Command', script],
            { env: { ...process.env, PHOENIX_FILE_TO_CHECK: file }, encoding: 'utf8' }).trim().split('|');
        console.log(`  ${status}  ${basename(file)}  signer: ${signer.split(',')[0]}` +
            `  time stamp: ${timeStamper ? 'yes' : 'NO'}`);
        if (status !== 'Valid' || !timeStamper) {
            throw new Error(`${basename(file)} has no valid signature with a time stamp.`);
        }
    }
    console.log('The installer and the app are signed.');
}

async function main() {
    if (!REQUIRED_ENV[platform]) {
        throw new Error(`The signed installers are built on Windows and macOS only, this is ${platform}.`);
    }
    const missing = REQUIRED_ENV[platform].filter(key => !process.env[key]);
    if (missing.length) {
        throw new Error(`Environment variables not set: ${missing.join(', ')}`);
    }
    // what electron-builder reads (macOS). Windows: winSign.js reads the AZURE_ variables itself.
    const signEnv = platform === 'darwin' ? {
        CSC_LINK: process.env.APPLE_CERTIFICATE,
        CSC_KEY_PASSWORD: process.env.APPLE_CERTIFICATE_PASSWORD,
        APPLE_APP_SPECIFIC_PASSWORD: process.env.APPLE_PASSWORD
    } : {};
    fs.rmSync(distDir, { recursive: true, force: true });
    await buildElectronApp(electronDir, true, os.arch(), signEnv);
    if (platform === 'darwin') {
        notarizeAndVerifyMac();
    } else {
        verifyWindows();
    }
}

main().catch(err => {
    console.error('Signed installer build failed:', err.message);
    process.exit(1);
});
