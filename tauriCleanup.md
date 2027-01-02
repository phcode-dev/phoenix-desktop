# Tauri cleanup of `phoenix-desktop`

What to delete, what to change and what to leave alone now that the desktop app is Electron on
every platform.

Written on 2027-01-02 from a read of `phoenix-desktop` `main` (`a477cc0`) and of the sibling
`../phoenix` checkout (branch `ai`, `b47cad7fa`).

**Status: sections 4 (steps 1 to 6) are done in the change that adds this file.** The paths and
line numbers below describe `main` before that change. Still open: the checks of section 5 that
need CI (signed dev build, the `update-phcode-build` dispatch) and section 9.

## 1. Where things stand

- `main`, `dev`, `staging` and `prod` build Electron only. No workflow on `main` builds Tauri.
- The Tauri line lives on the `tauri` and `prodTauri` branches, which have their own
  `tauri-build-prod.yml` and their own copy of `src-tauri/`. This cleanup is for `main` and does
  not touch those branches.
- The bridge release 5.5.14 was published on 2027-01-02. The first production Electron release
  is still a draft (`prod-app-v26.0.1`), and `docs/electron/` has no update JSON yet.
- On `main`, Tauri is still there as:
  - `src-tauri/`, the Rust shell (47 tracked files), and `src/`, the Tauri template page;
  - a `tauri` branch in every local build script, and steps that write into `src-tauri/`
    in scripts that Electron builds run;
  - the `@tauri-apps/cli` dependency and two npm scripts;
  - what `main` still does for the Tauri line (section 3).
- Electron still reads four things from `src-tauri/`: the icons, in
  `src-electron/electron-builder.config.js` and `src-electron/project-tabs.js`. They must move
  before the folder is deleted (step 1).

## 2. Do not break these

They have "tauri" in the name but are part of the Electron app or of the install base.

| What | Why it stays |
| --- | --- |
| `docs/tauri/**` | Every Tauri install and the bridge read `https://updates.phcode.io/tauri/...`. `docs/linux/installer.sh` reads it too. It is the tombstone that moves old installs to the bridge. Never delete or rename it. |
| `phtauri://` scheme (`src-electron/main.js`, `config*.json`, `src-electron/package.json` `trustedElectronDomains`) | It is the origin of the app page. A new scheme means a new origin: web storage is lost, and `phoenix` checks for this origin. |
| `src-electron/tauri-cred-port.js` and its callers in `main.js` and `main-cred-ipc.js` | Ports the login from the Tauri keychain entries at the first Electron start. Users will cross over for a long time. |
| `PhoenixUninstallTauri` in `src-electron/installer/installer.nsh` | Removes the Tauri install on Windows. Needed for as long as anyone can still have one. |
| `"macOSEvent"` arguments in `src-electron/main-app-ipc.js` | `phoenix` expects this shape. |
| `/tauri` path prefix in `src-electron/test-tabs/run-isolated.js` | It is the mount point of the `phoenix` virtual file system. |
| App ids, product names, asset names (`_aarch64.dmg`, `_x64-setup.exe`) | Keychain access, app data folders and the site links depend on them. |
| `TAURI_PRIVATE_KEY`, `TAURI_KEY_PASSWORD` secrets | `electron-build.yml` signs the Linux AppImage with them (minisign). The `tauri` branch uses them too. Do not delete the secrets. |
| `entitlements.plist` (repo root) | Used by electron-builder for macOS signing. |
| `src-electron/installer/license.txt`, `macDocumentTypes.json`, `openWith.nsh` | The Electron copies of the EULA, of `Info.plist` and of the NSIS registry code. Checked: the EULA is identical to `src-tauri/license/phoenix-eula`, and both lists have 31 document types. |

Comments such as "mirrors Tauri's ..." in `src-electron/` explain why the code behaves as it
does. Leave them.

## 3. What `main` keeps for the Tauri line

A Tauri release (5.5.15 or later) is still built from the `tauri` and `prodTauri` branches,
which have their own workflow and their own `src-tauri/`. Two things around such a release run
code from `main`:

1. **Update notification. Keep it (owner decision, 2027-01-02).** When a release is published,
   the workflow checks out `main` and runs `updateNotification.js`. Its path for a release
   without `isElectron` writes `docs/tauri/`. This stays, with `docs/tauri/**` in `add-paths` of
   `updateNotification.yml` and `UPDATE_NOTIFICATION_LATEST_JSON_FILE_PATH` in
   `src-build/constants.js`. It harms nothing and keeps Tauri releases possible.
2. **Version bump pull request. Keep it (owner decision, 2027-01-02).**
   `update-phcode-build.yml`: the `refs/heads/tauri` case, and `src-tauri/Cargo.toml` and
   `src-tauri/tauri.conf.json` in `add-paths`. It stays until the production Electron release
   is out and for some time after, so that an emergency fix on the Tauri line needs no manual
   steps. Section 9 says what to remove when the owner retires it.

## 4. The cleanup, in order

Steps 1 to 5 must land as **one commit or one pull request**. `npm install` runs
`downloadNodeBinary.js`, which copies into `src-tauri/` and throws if the folder is missing, so
deleting the folder without step 3 breaks every build and every CI job.

### Step 1: move what Electron still uses out of `src-tauri/`

| From | To (suggested) | Used by |
| --- | --- | --- |
| `src-tauri/icons/` (16 files) | `src-electron/installer/icons/` | Linux icon folder, Windows `icon.ico`, `icon.png` as an extra resource, and the window icon of an unpackaged run |
| `src-tauri/icons-mac/` (12 files) | `src-electron/installer/icons-mac/` | macOS `icon.icns` |
| `src-tauri/license/readme.md` | `src-electron/installer/license-readme.md` | Says that licences are changed in the `legal-docs` repo |

`installer/**` is already left out of the packaged app by `files` in the builder config, so the
icons do not end up in the asar. Use `git mv` and move the icon folders whole: the Linux build
takes the whole folder, and its output must not change.

Then change the paths:

- `src-electron/electron-builder.config.js`
  - line 177: `../src-tauri/icons/icon.png` → `installer/icons/icon.png`
  - line 187: `../src-tauri/icons` → `installer/icons`
  - line 196: `../src-tauri/icons/icon.ico` → `installer/icons/icon.ico`
  - line 228: `../src-tauri/icons-mac/icon.icns` → `installer/icons-mac/icon.icns`
  - lines 212-213: the comment names `src-tauri/license/...`; point it at the new readme.
  - lines 81-82: the comment names `tauri.conf.json` as the source of the language list. Reword
    it, the list now stands on its own.
- `src-electron/project-tabs.js` line 538: `path.join(__dirname, '..', 'src-tauri', 'icons', 'icon.png')`
  → `path.join(__dirname, 'installer', 'icons', 'icon.png')`.

### Step 2: delete

| Path | Note |
| --- | --- |
| `src-tauri/` (all of it, after step 1) | `Cargo.toml`, `Cargo.lock`, `build.rs`, `rust-toolchain`, `tauri.conf.json`, `Info.plist`, `src/*.rs`, `src/bundle/windows/nsis/installer.nsi`, `app/hello.js`, `license/agpl`, `license/phoenix-eula`, `.gitignore` |
| `src/` | The Tauri template page (`index.html` "Welcome to Tauri!", `main.js` with `window.__TAURI__`, `style.css`, `assets/tauri.svg`, `assets/javascript.svg`). Nothing refers to it. |
| `src-build/createDemoReleaseConfig.js` | Only used by `tauriBuildDemoApp`. |
| `src-build/win/copy_sign_tool.exe`, `src-build/win/signtool.exe` | The `signtool` replacement of the Tauri Windows build. `winSign.js` calls `AzureSignTool` directly. |
| `src-build/win/reg_gen.js` | Generated registry code for the Tauri NSIS template. `openWith.nsh` now holds the list itself. |
| `src-build/mac/filesToSign` | List of `src-tauri/src-node/...` files that were signed by hand. No script reads it. `electron-port.md` 5.2 suggested keeping it as a check list, but it is already out of date and notarization is the real check. Delete it, or rewrite its paths to `src-electron/src-node/` if the owner wants the list. |

`src-build/win/` and `src-build/mac/` are then empty and go too. `src-build/linux/install-readme.txt`
goes as well: it is the install guide of the Tauri Linux binaries (GLIBC specific tar.gz, WebKitGTK
and GStreamer packages), and nothing refers to it.

### Step 3: build scripts (`src-build/`)

| File | Change |
| --- | --- |
| `downloadNodeBinary.js` | In `copyLatestNodeForBuild`, remove `destFileName`, `tauriDestNode` and the first `copyFileSync` block (lines 232-241). Keep the copy to `src-electron/bin`. Drop the `getSideCarBinName` import. |
| `makeSrcNode.js` | Remove `src-tauri/src-node` from `targets` (line 18). One target is left; the loop can become a single call. |
| `cleanNodeBinary.js` | Remove the `src-tauri` block (lines 20-27). To keep `npm run cleanNodeBinary` useful, remove `src-electron/bin/phnode*` in its place. Rename `tauriBuildScriptsFolderNode`. |
| `ci-setupDistFolders.js` | Remove `ciCreateTauriDistReleaseConfig`, `replaceBundleIdentifierString`, `_getProductName`, `_removeSuffixesFromName` and the imports that only they use. **Keep the one thing that function did for Electron: writing the phoenix version into the root `package.json`** (lines 61-69). Move it into a small function that runs before `createElectronReleaseAssets()`. |
| `update-phcode-build.js` | Remove the `tauri.conf.json` block (lines 61-67) and the `Cargo.toml` block (lines 70-81), and the unused `EOL` import. This is the copy that runs for `main`; the `tauri` branch has its own. |
| `utils.js` | Remove `patchTauriConfigWithMetricsHTML`, `METRIC_URL_FOR_STAGE` and `getSideCarBinName`. |
| `constants.js` | Only fix the comment on `LATEST_JSON_GITHUB_RELEASE` ("generated by tauri build action"). Remove `BUNDLE_IDENTIFIER_FOR_STAGE`: only the Tauri function in `ci-setupDistFolders.js` uses it. Keep `PRODUCT_NAME_SUFFIX_FOR_STAGE`, `updateNotification.js` uses it. |
| `createDistRelease.js` | Remove the `tauri` argument, `createDistConfig()`, `buildTauri()`, the "non-standard platform" warning block, the `-- tauri` usage line and the `patchTauriConfigWithMetricsHTML` import. `main()` calls `buildElectron()` only. `setupSrcNode` no longer needs its `targetDir` parameter. Fix the comment at line 200 ("and the Tauri sidecar folder"). |
| `createDistTestRelease.js` | The same: remove the `tauri` argument, `createDistTestConfig()`, `buildTauri()`, the warning block and the usage line. |
| `createSrcRelease.js` | The same: remove the `tauri` argument, `createTauriConfig()`, `buildTauri()`, the warning block and the two usage lines. |
| `serveForPlatform.js` | Remove `createTauriDevConfig()`, the `tauri` target, the warning block and the `--dist` with Tauri check. Still accept `electron` as an argument so that `npm run serve:electron` keeps working. |
| `ciReleaseElectronInstaller.js` | Line 15, comment only ("the secrets that the Tauri release builds used"). Optional. |

In the three `create*Release.js` scripts, still accept and ignore an `electron` argument: the
pull request workflows in `phoenix` and old habits may pass it.

### Step 4: `package.json`, `.gitignore`, editor files

- `package.json`
  - remove scripts `tauri`, `tauriBuildDemoApp` and `serve:tauri`;
  - remove devDependency `@tauri-apps/cli`;
  - run `npm install` once so that `package-lock.json` drops the Tauri CLI packages.
- `.gitignore`: remove `src-tauri/node-*`, `src-tauri/src-node-darwin-arm64.tar.gz`,
  `src-tauri/src-node`, `src-tauri/phnode-*`, `src-tauri/tauri-local.conf.json`. Check whether
  `src-node-darwin-arm64/*` and `src-node/*` (root level) are still produced by anything; they
  were for the macOS Tauri build that made `src-node` on another runner.
- `.vscode/extensions.json`: remove `tauri-apps.tauri-vscode` and `rust-lang.rust-analyzer`.

### Step 5: GitHub Actions (`.github/workflows/`)

| File | Change |
| --- | --- |
| `update-phcode-build.yml` | No functional change, the `tauri` case stays (section 3). Check one thing on a test dispatch: `add-paths` still lists `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, which no longer exist on `main`. If `peter-evans/create-pull-request` fails on a path that matches nothing, build the list in the "Pick the branch" step (the two `src-tauri` paths only for the `tauri` target). |
| `updateNotification.yml`, `updateNotification.js` | No change. The Tauri path stays (section 3). |
| `electron-build.yml` | Comment at lines 236-240 ("tauri-action used to upload a latest.json"): reword. The "Sign AppImage with minisign" step keeps the `TAURI_PRIVATE_KEY` / `TAURI_KEY_PASSWORD` secrets. Renaming them means new repository secrets with the same values and a change on the `tauri` branch; not worth it now. `/tmp/tauri_private.key` is a local file name and can be renamed freely. |
| `desktop-linux-test-pull.yml` | Rename the steps "Run tauri unit / integration / mainview / livepreview / LegacyInteg tests" (lines 56-92) and the same names in the summary step (lines 107-119). Review the `apt` line 24 (`build-essential curl wget file libssl-dev`): it is the Tauri prerequisite list. `xvfb` and `libfuse2` are needed. |
| `desktop-mac-test-pull.yml`, `desktop-mac-m1-test-pull.yml`, `desktop-windows-test-pull.yml` | Already Electron (`releaseDistTestDebug`). Check for leftover Rust steps or caches and Tauri step names; I found none that build Tauri. |
| `electron-build-{dev,staging,prod}.yml`, `desktop-tab-checks-pull.yml` | No change. |

Outside the workflow files:

- `.github/ISSUE_TEMPLATE/bug_report.yml` lines 12-13 tell the reporter to update `rustc` and
  the Tauri packages. Remove both lines.
- The remote has open Dependabot branches for `src-tauri` (`dependabot/cargo/src-tauri/...`:
  crossbeam-channel, openssl, tokio). Close those pull requests. They stop coming once
  `Cargo.lock` is gone from `main`.

### Step 6: documents

- `README.md`: the "Development Setup" part still describes Tauri. Rewrite:
  - "We use Tauri as our app shell" and `phcode-tauri-shell` → Electron;
  - prerequisites: drop the Tauri prerequisites link (Rust, WebKit);
  - "Running Phoenix Desktop Development Builds": drop "tauri will directly load" and
    "built with Tauri will be auto compiled and live patched";
  - the `tauri://` paragraphs → `phtauri://` served by Electron;
  - drop "To build the old Tauri shell ... `-- tauri`";
  - "Primary GitHub Actions Targets": drop `npm run tauri build`, the paragraph about patching
    the Tauri config, `tauri-apps/tauri-action@v0` and `tauri-build.yml`; name
    `_ci-releaseElectronApp`, `_ci-releaseElectronInstaller` and `electron-build.yml`;
  - drop "Building the demo app" (`tauriBuildDemoApp`) and the
    `#uncomment_line_for_local_build_1` note, whose marker goes away with step 3.
- `electron-port.md`: section 9 step 7 is this cleanup. Mark it done, and fix the paths that
  move (5.2 names `src-tauri/icons-mac/icon.icns`, `src-tauri/license/phoenix-eula` and
  `src-build/mac/filesToSign`).
- `CLAUDE.md`: the "Release branches" lines stay true.
- `docs/tauri/readme.md` and `docs/electron/README.md`: still correct.

## 5. Check after the cleanup

1. `git grep -n -i tauri -- . ':!docs' ':!electron-port.md' ':!package-lock.json'` shows only
   the items of section 2, the items of section 3 and comments.
2. `git grep -n 'src-tauri'` shows only `update-phcode-build.yml` (`add-paths`) and documents.
3. Fresh clone: `npm install` passes (this runs `downloadNodeBinary.js` and `setupElectron.js`).
4. `npm run serve`, `npm run releaseSrc`, `npm run releaseDist`, `npm run releaseDistBundle`
   and `npm run releaseDistTestDebug` work. The app window and the installer show the Phoenix
   icon, also in an unpackaged run (`npm run serve`).
5. Linux AppImage: same file name, same icon, same desktop entry as before.
6. Pull request test workflows pass on all four runners, in this repo and in `phoenix` (its
   workflows clone `phoenix-desktop` `main` and run `releaseDistTestDebug`; they only use
   `src-electron/dist/...` paths, so nothing there needs a change).
7. A dev stage build from a temporary branch (as allowed in `electron-port.md` 10): signed
   installers, DMG, AppImage and `latest.json` as before.
8. A test `update-phcode-build` dispatch for `refs/heads/electron` opens a pull request that
   changes only `package.json` and `src-electron/package.json`.

## 6. Local leftovers (not in git)

Each checkout has ignored files from Tauri builds, 216 MB in this one: `src-tauri/target/`,
`src-tauri/src-node/`, `src-tauri/phnode-*`, `src-tauri/src-node-darwin-arm64.tar.gz`,
`src-tauri/tauri-local.conf.json`. Git keeps ignored files when the tracked ones are deleted,
so remove the `src-tauri` folder by hand after pulling the cleanup. The Rust toolchain and the
Tauri system packages on build machines are no longer needed for this repo.

## 7. Not part of this cleanup: the `phoenix` repo

`phoenix` still has Tauri code paths that are dead on the Electron line. That is a separate,
larger job with its own plan: see `tauriCleanupPhoenix.md` in the `phoenix` repo. Its pull request workflows only use
`src-electron/dist/...` paths of this repo, so nothing there depends on this cleanup.

## 8. Optional later renames (no gain for users, some risk)

- The `TAURI_*` secrets → neutral names.
- `tauri-deploy.yml` in `phoenix`.
- `phtauri://`: do not rename (section 2).

## 9. Later: drop the Tauri version bump from `main`

Not now. Only when the owner says so, some time after the production Electron release.

- `update-phcode-build.yml`: remove the `refs/heads/tauri` case, the two `src-tauri` entries in
  `add-paths` and the header comment about two lines.
- Branches `tauri` and `prodTauri`: keep them. A push to `prodTauri` builds a release, so
  protect it.

These stay for good (section 3): the Tauri path of `updateNotification.js`, `docs/tauri/**` in
`updateNotification.yml`, `UPDATE_NOTIFICATION_LATEST_JSON_FILE_PATH`, and `docs/tauri/**`
itself.
