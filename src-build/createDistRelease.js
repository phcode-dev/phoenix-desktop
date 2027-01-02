import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';
import chalk from 'chalk';
import { getPlatformDetails, patchElectronStageBranding, buildElectronApp, removeLinkedNodeModules } from './utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = join(__dirname, '..');

// Parse command line args
const args = process.argv.slice(2);
const isBundle = args.includes('--bundle');
const isDebug = args.includes('--debug');
const { platform, arch: hostArch } = getPlatformDetails();
// The architecture to build for: `npm run releaseDistBundle -- arch=x64`. The default is the
// architecture of this machine.
const archArg = args.find(arg => arg.startsWith('arch='));
const targetArch = archArg ? archArg.split('=')[1] : hostArch;
if (!['x64', 'arm64'].includes(targetArch)) {
    console.error(`Unsupported arch "${targetArch}". Use arch=x64 or arch=arm64.`);
    process.exit(1);
}
const isCrossBuild = targetArch !== hostArch;
if (isCrossBuild && platform === 'linux') {
    console.error('Building for another architecture is only supported on Windows and macOS.');
    process.exit(1);
}

// Print build info
console.log(chalk.cyan('\n=== Phoenix Code Dist Release Build ===\n'));
console.log(`Platform: ${platform}, Arch: ${targetArch}${isCrossBuild ? ` (built on ${hostArch})` : ''}, Bundle: ${isBundle}${isDebug ? ' (debug)' : ''}\n`);
console.log(chalk.gray('To build for another architecture (x64 or arm64):'));
console.log(chalk.gray(`  npm run releaseDist -- arch=x64\n`));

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
    if (isCrossBuild) {
        // --cpu installs the packages that hold the prebuilt native binaries of the target
        // architecture. --ignore-scripts: the install scripts of the native modules (lmdb,
        // msgpackr-extract) test their binary with the node of this machine, find that it does
        // not load, and compile from source. A build on the target machine uses the prebuilt
        // binaries, so do the same here.
        execSync(`npm ci --production --cpu=${targetArch} --ignore-scripts`, { cwd: destPath, stdio: 'inherit' });
        if (fs.existsSync(join(destPath, 'postinstall.js'))) {
            // the script of src-node itself, which --ignore-scripts skipped too
            execSync('node postinstall.js', { cwd: destPath, stdio: 'inherit' });
        }
    } else {
        execSync('npm ci --production', { cwd: destPath, stdio: 'inherit' });
    }
    // Remove unsupported musl binaries
    execSync(`shx rm -f "${destPath}/node_modules/@msgpackr-extract/msgpackr-extract-linux-*/*.musl.node"`, { stdio: 'pipe' });
    execSync(`shx rm -f "${destPath}/node_modules/@lmdb/lmdb-linux-*/*.musl.node"`, { stdio: 'pipe' });
    removeLinkedNodeModules(destPath);
}

function createElectronConfig() {
    console.log(chalk.cyan('\n=== Creating Electron Config ===\n'));
    const electronDir = join(projectRoot, 'src-electron');
    const configPath = join(electronDir, 'config.json');
    const configEffectivePath = join(electronDir, 'config-effective.json');

    // Read ../phoenix/dist/config.json to get environment
    const phoenixDistConfigPath = join(projectRoot, '..', 'phoenix', 'dist', 'config.json');
    console.log('Reading Phoenix dist config:', phoenixDistConfigPath);
    const phoenixDistConfig = JSON.parse(fs.readFileSync(phoenixDistConfigPath));
    const environment = phoenixDistConfig.config.environment; // "dev", "stage", or "production"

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

/**
 * Puts the phnode binary of the given architecture into src-electron/bin. `npm install` puts the
 * one of this machine there.
 */
function downloadPhNode(arch) {
    run(`node src-build/downloadNodeBinary.js ${JSON.stringify(JSON.stringify({ platform, arch }))}`, { cwd: projectRoot });
}

async function buildElectron() {
    console.log(chalk.cyan('\n=== Building Electron app ===\n'));
    if (isCrossBuild) {
        console.log(`Getting phnode for ${targetArch}...`);
        downloadPhNode(targetArch);
    }
    try {
        await buildElectronForArch();
    } finally {
        if (isCrossBuild) {
            // leave the folder as npm install made it, for the next build and for npm run serve
            console.log(`Putting back phnode for ${hostArch}...`);
            downloadPhNode(hostArch);
        }
    }
}

async function buildElectronForArch() {
    setupSrcNode('src-electron');
    createElectronConfig();

    const phoenixDistSrc = join(projectRoot, '..', 'phoenix', 'dist');
    const phoenixDistDest = join(projectRoot, 'src-electron', 'phoenix-dist');

    // Copy dist to electron
    console.log('Copying phoenix dist...');
    run(`shx rm -rf "${phoenixDistDest}"`);
    run(`shx cp -r "${phoenixDistSrc}" "${phoenixDistDest}"`);

    // linux: AppImage. windows and macOS: the unpacked app, and the installer too with --bundle
    console.log('Building the Electron app...');
    await buildElectronApp(join(projectRoot, 'src-electron'), isBundle, targetArch);
}

async function main() {
    await buildElectron();
    console.log(chalk.green('\n=== Dist release build complete! ===\n'));
}

main().catch(err => {
    console.error(chalk.red('Build failed:'), err);
    process.exit(1);
});
