import {getPlatformDetails} from "./utils.js";
import {execa} from "execa";
import chalk from "chalk";
import {resolve} from "path";
import {copyFileSync, readFileSync, writeFileSync} from "fs";

const {platform} = getPlatformDetails();

function createTauriDevConfig() {
    const tauriDir = resolve("src-tauri");
    const tauriConfigPath = resolve(tauriDir, "tauri.conf.json");
    const tauriLocalConfigPath = resolve(tauriDir, "tauri-local.conf.json");

    console.log('Creating Tauri dev config...');
    const configJson = JSON.parse(readFileSync(tauriConfigPath, 'utf8'));

    // Override window URLs for dev mode
    const devUrl = configJson.build.devPath; // "http://localhost:8000/src/"

    // Main window - remove hardcoded URL so devPath is used
    if (configJson.tauri.windows[0]) {
        delete configJson.tauri.windows[0].url;
    }

    // fileDrop window - point to dev server
    if (configJson.tauri.windows[2]) {
        configJson.tauri.windows[2].url = devUrl + "drop-files.html";
    }

    writeFileSync(tauriLocalConfigPath, JSON.stringify(configJson, null, 4));
    console.log('Dev config written to:', tauriLocalConfigPath);
}

// Get target from CLI arg, or detect from platform
const cliArgs = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const cliArg = cliArgs[0];
let target;

if (cliArg === 'tauri' || cliArg === 'electron') {
    target = cliArg;
} else if (cliArg) {
    console.error(`Unknown target: ${cliArg}`);
    console.error('Usage: npm run serve [tauri|electron] [--dist]');
    process.exit(1);
} else {
    // Electron is the desktop shell in all platforms. Tauri is only available on request.
    target = "electron";
}

// Warn about non-standard platform/target combinations
const recommendedTarget = "electron";
if (target !== recommendedTarget) {
    const y = chalk.yellow;
    const b = chalk.bold.yellow;
    const line1 = `  Running ${target} on ${platform} is not officially supported.`;
    const line2 = `  Recommended: npm run serve (auto-detects ${recommendedTarget} for ${platform})`;
    const width = Math.max(50, line1.length, line2.length) + 2;
    const border = '═'.repeat(width);
    const pad = (str) => str + ' '.repeat(width - str.length);

    console.warn(y(`\n╔${border}╗`));
    console.warn(y('║') + b(pad('  ⚠️  NON-STANDARD PLATFORM CONFIGURATION')) + y('║'));
    console.warn(y(`╠${border}╣`));
    console.warn(y('║') + y(pad(line1)) + y('║'));
    console.warn(y('║') + y(pad(line2)) + y('║'));
    console.warn(y(`╚${border}╝\n`));
}

const serveDist = process.argv.includes('--dist');

if (serveDist && target === "tauri") {
    console.error('Error: --dist flag is only supported with Electron, not Tauri.');
    process.exit(1);
}

console.log(`Platform: ${platform}, target: ${target}`);

// Run platform-specific command
if (target === "tauri") {
    console.log('\nEnsure to start phoenix server at http://localhost:8000 for development.');
    console.log('Follow https://github.com/phcode-dev/phoenix#running-phoenix for instructions.\n');
    console.log('Setting up src-node...');
    await execa("npm", ["run", "_make_src-node"], {stdio: "inherit"});

    createTauriDevConfig();

    console.log('Starting Tauri dev server...');
    await execa("npx", ["tauri", "dev", "--config", "./src-tauri/tauri-local.conf.json"], {stdio: "inherit"});
} else {
    const srcNodePath = resolve("../phoenix/src-node");
    console.log(`Running "npm install" in ${srcNodePath}`);
    await execa("npm", ["install"], {cwd: srcNodePath, stdio: "inherit"});

    // Copy config.json to config-effective.json (dev config for serve)
    const electronDir = resolve("src-electron");
    const configSrc = resolve(electronDir, "config.json");
    const configDest = resolve(electronDir, "config-effective.json");
    console.log('Copying config.json to config-effective.json...');
    copyFileSync(configSrc, configDest);

    // Inject version from package.json
    const packageJsonPath = resolve(electronDir, "package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const effectiveConfig = JSON.parse(readFileSync(configDest, 'utf8'));
    effectiveConfig.version = packageJson.version;

    // When --dist flag is passed, serve from ../phoenix/dist instead of ../phoenix/src
    if (serveDist) {
        console.log('Serving from ../phoenix/dist (--dist mode)');
        effectiveConfig.phoenixLoadURL = effectiveConfig.phoenixLoadURL.replace('/src/', '/dist/');
    }

    writeFileSync(configDest, JSON.stringify(effectiveConfig, null, 2));

    console.log('Starting Electron...');
    // Run the electron cli script with node, the `.bin/electron` shim is a `.cmd` file in windows
    // that cannot be spawned directly.
    const electronCli = resolve(electronDir, "node_modules", "electron", "cli.js");
    await execa(process.execPath, [electronCli, "src-electron/main.js"], {stdio: "inherit"});
}
