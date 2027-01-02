import {getPlatformDetails} from "./utils.js";
import {execa} from "execa";
import {resolve} from "path";
import {copyFileSync, readFileSync, writeFileSync} from "fs";

const {platform} = getPlatformDetails();

// `npm run serve electron` is still accepted: Electron is the only desktop shell.
const cliArgs = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
if (cliArgs.length && cliArgs[0] !== 'electron') {
    console.error(`Unknown target: ${cliArgs[0]}`);
    console.error('Usage: npm run serve [--dist]');
    process.exit(1);
}

const serveDist = process.argv.includes('--dist');

console.log(`Platform: ${platform}`);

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
