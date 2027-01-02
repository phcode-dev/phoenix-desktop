import {fileURLToPath} from "url";
import {dirname, join} from "path";
import fs from 'fs';
import {patchElectronStageBranding} from "./utils.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Writes the phoenix version into the root package.json. The release workflows read it from there.
function ciWritePhoenixVersion() {
    const phoenixConfigPath = join(__dirname, '..', 'phoenix', 'dist', 'config.json');
    const packageJSONPath = join(__dirname, '..', 'package.json');
    console.log("loading phoenix config: ", phoenixConfigPath);

    const configJson = JSON.parse(fs.readFileSync(phoenixConfigPath));
    const phoenixVersion = configJson.version.split("-")[0];
    const phoenixStage = configJson.config.environment;
    console.log("phoenix version detected is: ", phoenixVersion); // "version": "3.2.2-19332"
    console.log("phoenix stage is: ", phoenixStage);
    console.log("write version in package.json", packageJSONPath);
    let packageJson = JSON.parse(fs.readFileSync(packageJSONPath));
    packageJson.version = phoenixVersion;
    fs.writeFileSync(packageJSONPath, JSON.stringify(packageJson, null, 4));
    return phoenixVersion;
}

function createElectronReleaseAssets() {
    console.log("=== Setting up Electron release assets ===");
    const projectRoot = join(__dirname, '..');
    const electronDir = join(projectRoot, 'src-electron');

    // 1. Copy phoenix/dist/ to src-electron/phoenix-dist/
    const phoenixDistSrc = join(projectRoot, 'phoenix', 'dist');
    const phoenixDistDest = join(electronDir, 'phoenix-dist');
    console.log('Copying phoenix dist to:', phoenixDistDest);
    // Remove existing and copy fresh
    if (fs.existsSync(phoenixDistDest)) {
        fs.rmSync(phoenixDistDest, { recursive: true });
    }
    fs.cpSync(phoenixDistSrc, phoenixDistDest, { recursive: true });

    // 2. Create config-effective.json based on environment
    const configPath = join(electronDir, 'config.json');
    const configEffectivePath = join(electronDir, 'config-effective.json');

    // Read phoenix/dist/config.json for environment
    const phoenixDistConfigPath = join(projectRoot, 'phoenix', 'dist', 'config.json');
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

ciWritePhoenixVersion();
createElectronReleaseAssets();
