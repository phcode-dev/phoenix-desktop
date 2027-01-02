export const PRODUCT_NAME_SUFFIX_FOR_STAGE = {
    // keys are the `environment` field of files in phoenix repo: config.json, brackets.config.dist.json
    // and brackets.config.staging.json. The product name suffix corresponding to each stage are values.
    dev : "Experimental Build",
    stage: "Pre-release",
    production: "" //  Prod has no suffix. !!!DO NOT use any beta/alpha/rc etc here in name as it will nuke update!!!
};

// The update json files of the Tauri line (5.5.x, built from the `tauri` branch). updateNotification.js
// writes them when a Tauri release is published. Installed Tauri apps read them: never remove them.
export const UPDATE_NOTIFICATION_LATEST_JSON_FILE_PATH = {
    // do not change any of these names unless you want to nuke the updater for all the whole installation base!!
    // or you know what you are doing.
    dev: "tauri/update-latest-experimental-build.json",
    stage: "tauri/update-latest-pre-release.json",
    production: "tauri/update-latest-stable-prod.json"
};

// The Electron line (5.6 and up) has its own update json files. The Tauri files above stay frozen
// at the last Tauri release, which is how the Tauri install base is moved over to Electron.
// A release is an Electron release if its latest.json has `isElectron: true`.
export const UPDATE_NOTIFICATION_ELECTRON_LATEST_JSON_FILE_PATH = {
    // do not change any of these names unless you want to nuke the updater for all the whole installation base!!
    dev: "electron/update-latest-experimental-build.json",
    stage: "electron/update-latest-pre-release.json",
    production: "electron/update-latest-stable-prod.json"
};

export const UPDATE_NOTIFICATIONS_BASE_URL = "https://updates.phcode.io/";

// latest.json file that every GitHub release has. electron-build.yml writes it (tauri-action on the `tauri` branch).
export const LATEST_JSON_GITHUB_RELEASE = "latest.json";