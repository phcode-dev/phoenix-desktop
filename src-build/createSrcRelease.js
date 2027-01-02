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
const isDebug = args.includes('--debug');
const isBundle = args.includes('--bundle');
const { platform } = getPlatformDetails();

// Print build info
console.log(chalk.cyan('\n=== Phoenix Code Release Build ===\n'));
console.log(`Platform: ${platform}${isDebug ? ' (debug)' : ''}\n`);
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
    removeLinkedNodeModules(destPath);
}

function createElectronConfig() {
    console.log(chalk.cyan('\n=== Creating Electron Config ===\n'));
    const electronDir = join(projectRoot, 'src-electron');
    const configPath = join(electronDir, 'config.json');
    const configDevPath = join(electronDir, 'config-dev.json');
    const configEffectivePath = join(electronDir, 'config-effective.json');

    console.log('Merging config.json + config-dev.json -> config-effective.json');
    const baseConfig = JSON.parse(fs.readFileSync(configPath));
    const devConfig = JSON.parse(fs.readFileSync(configDevPath));

    // Merge: config-dev.json overrides config.json
    const effectiveConfig = { ...baseConfig, ...devConfig };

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

async function buildElectron() {
    console.log(chalk.cyan('\n=== Building Electron app ===\n'));
    setupSrcNode('src-electron');
    createElectronConfig();

    const phoenixDir = join(projectRoot, '..', 'phoenix');
    const phoenixDistSrc = join(phoenixDir, 'src');
    const phoenixDistDest = join(projectRoot, 'src-electron', 'phoenix-dist');

    // Build phoenix dev src
    console.log('Building Phoenix');
    run('npm run build', { cwd: phoenixDir });

    // Copy dist to electron
    console.log('Copying phoenix dist...');
    run(`shx rm -rf "${phoenixDistDest}"`);
    run(`shx cp -r "${phoenixDistSrc}" "${phoenixDistDest}"`);

    // linux: AppImage. windows and macOS: the unpacked app, and the installer too with --bundle
    console.log('Building the Electron app...');
    await buildElectronApp(join(projectRoot, 'src-electron'), isBundle);
}

async function main() {
    await buildElectron();

    console.log(chalk.green('\n=== Release build complete! ===\n'));
}

main().catch(err => {
    console.error(chalk.red('Build failed:'), err);
    process.exit(1);
});
