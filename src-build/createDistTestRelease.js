import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';
import chalk from 'chalk';
import { getPlatformDetails, patchElectronStageBranding } from './utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = join(__dirname, '..');

// Parse command line args
const args = process.argv.slice(2);
const isDebug = args.includes('--debug');
const { platform } = getPlatformDetails();

// Print build info
console.log(chalk.cyan('\n=== Phoenix Code Dist-Test Release Build ===\n'));
console.log(`Platform: ${platform}${isDebug ? ' (debug)' : ''}\n`);
// the app name of the windows and macOS test runner build, see build:dirForTest in src-electron/package.json
const TEST_RUNNER_NAME = 'phoenix-test-runner';

function run(cmd, options = {}) {
    console.log(chalk.blue(`> ${cmd}`));
    execSync(cmd, { stdio: 'inherit', ...options });
}

function setupSrcNode(targetDir) {
    console.log(chalk.cyan('\n=== Setting up src-node ===\n'));
    const srcNodeSource = join(projectRoot, '..', 'phoenix', 'src-node');
    const destPath = join(projectRoot, targetDir, 'src-node');

    console.log(`Setting up ${destPath}...`);
    run(`shx rm -rf "${destPath}"`);
    run(`shx cp -r "${srcNodeSource}" "${destPath}"`);
    console.log('Installing production dependencies...');
    execSync('npm ci --production', { cwd: destPath, stdio: 'inherit' });
    // Remove unsupported musl binaries
    execSync(`shx rm -f "${destPath}/node_modules/@msgpackr-extract/msgpackr-extract-linux-*/*.musl.node"`, { stdio: 'pipe' });
    execSync(`shx rm -f "${destPath}/node_modules/@lmdb/lmdb-linux-*/*.musl.node"`, { stdio: 'pipe' });
}

function createElectronConfig() {
    console.log(chalk.cyan('\n=== Creating Electron Config (dist-test) ===\n'));
    const electronDir = join(projectRoot, 'src-electron');
    const configPath = join(electronDir, 'config.json');
    const configEffectivePath = join(electronDir, 'config-effective.json');

    // Read ../phoenix/dist-test/src/config.json to get environment (note: src subfolder for dist-test)
    const phoenixDistTestConfigPath = join(projectRoot, '..', 'phoenix', 'dist-test', 'src', 'config.json');
    console.log('Reading Phoenix dist-test config:', phoenixDistTestConfigPath);
    const phoenixDistTestConfig = JSON.parse(fs.readFileSync(phoenixDistTestConfigPath));
    const environment = phoenixDistTestConfig.config.environment; // "dev", "stage", or "production"

    // Map environment to config file
    const envConfigMap = {
        'dev': 'config-dev.json',
        'stage': 'config-staging.json',
        'production': 'config-prod.json'
    };
    const envConfigFile = envConfigMap[environment] || 'config-dev.json';
    const envConfigPath = join(electronDir, envConfigFile);

    console.log(`Environment: ${environment} -> using ${envConfigFile}`);

    // Merge config.json + env-specific config
    const baseConfig = JSON.parse(fs.readFileSync(configPath));
    const envConfig = JSON.parse(fs.readFileSync(envConfigPath));
    const effectiveConfig = { ...baseConfig, ...envConfig };

    // Inject version from src-electron/package.json
    const electronPackagePath = join(electronDir, 'package.json');
    const electronPackage = JSON.parse(fs.readFileSync(electronPackagePath));
    effectiveConfig.version = electronPackage.version;

    console.log('phoenixLoadURL:', effectiveConfig.phoenixLoadURL);
    console.log('gaMetricsURL:', effectiveConfig.gaMetricsURL);
    console.log('version:', effectiveConfig.version);
    fs.writeFileSync(configEffectivePath, JSON.stringify(effectiveConfig, null, 2));

    patchElectronStageBranding(electronDir, effectiveConfig.productName);
}

function buildElectron() {
    console.log(chalk.cyan('\n=== Building Electron test runner (dist-test) ===\n'));
    setupSrcNode('src-electron');
    createElectronConfig();

    const phoenixDistTestSrc = join(projectRoot, '..', 'phoenix', 'dist-test');
    const phoenixDistDest = join(projectRoot, 'src-electron', 'phoenix-dist');

    // Copy dist-test to electron
    console.log('Copying phoenix dist-test...');
    run(`shx rm -rf "${phoenixDistDest}"`);
    run(`shx cp -r "${phoenixDistTestSrc}" "${phoenixDistDest}"`);

    const electronDir = join(projectRoot, 'src-electron');
    if (platform === 'linux') {
        console.log('Building AppImage...');
        run('npm run build:appimageForTest', { cwd: electronDir });
        return;
    }
    buildElectronTestRunnerDir(electronDir);
}

/**
 * Windows and macOS: builds the test runner as an unpacked app folder. No installer and no code signing,
 * the tests only need something that runs. In windows the exe is also left without icon and version info
 * (signAndEditExecutable=false): editing it makes electron-builder unpack its winCodeSign tools, which has
 * symbolic links in it and so fails for a user who is not allowed to create them. The result is moved to a fixed place, so that the workflows do
 * not depend on how electron-builder names its output folder (it has the architecture in it):
 *
 *   windows: src-electron/dist/phoenix-test-runner/phoenix-test-runner.exe
 *   macOS:   src-electron/dist/phoenix-test-runner/phoenix-test-runner.app/Contents/MacOS/phoenix-test-runner
 */
function buildElectronTestRunnerDir(electronDir) {
    const distDir = join(electronDir, 'dist');
    const finalDir = join(distDir, TEST_RUNNER_NAME);
    const isUnpackedAppDir = name => /^(win|mac)(-[a-z0-9]+)?(-unpacked)?$/.test(name) &&
        fs.statSync(join(distDir, name)).isDirectory();
    console.log('Building the unpacked test runner app...');
    fs.rmSync(finalDir, { recursive: true, force: true });
    // an unpacked app left from an earlier build must not be taken for this one
    for (const name of (fs.existsSync(distDir) ? fs.readdirSync(distDir) : []).filter(isUnpackedAppDir)) {
        fs.rmSync(join(distDir, name), { recursive: true, force: true });
    }
    run('npm run build:dirForTest', {
        cwd: electronDir,
        // do not look for a signing certificate in the machine. PHOENIX_TEST_RUNNER gives the app the
        // test runner name and leaves the windows exe unedited, see src-electron/electron-builder.config.js
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', PHOENIX_TEST_RUNNER: 'true' }
    });
    // win-unpacked, win-arm64-unpacked, mac, mac-arm64 ...
    const outputDirName = fs.readdirSync(distDir).find(isUnpackedAppDir);
    if (!outputDirName) {
        throw new Error(`No unpacked app folder found in ${distDir}. It has: ${fs.readdirSync(distDir).join(', ')}`);
    }
    fs.renameSync(join(distDir, outputDirName), finalDir);
    const executable = (platform === 'win')
        ? join(finalDir, `${TEST_RUNNER_NAME}.exe`)
        : join(finalDir, `${TEST_RUNNER_NAME}.app`, 'Contents', 'MacOS', TEST_RUNNER_NAME);
    if (!fs.existsSync(executable)) {
        throw new Error(`Test runner executable not found at ${executable}`);
    }
    console.log(chalk.green(`Test runner: ${executable}`));
}

async function main() {
    buildElectron();
    console.log(chalk.green('\n=== Dist-test release build complete! ===\n'));
}

main().catch(err => {
    console.error(chalk.red('Build failed:'), err);
    process.exit(1);
});
