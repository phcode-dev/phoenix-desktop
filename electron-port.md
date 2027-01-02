# Electron port: build, signing, installers and auto update

Handover brief for the agent that will implement this. It was written on 2026-12-25 against
`phoenix-desktop` branch `ai` (commit `78c8fa4`) and the sibling `../phoenix` checkout, and
revised on 2026-12-27 with the branch layout in 12. **Read 12 first: it is the first step.**

## 1. Goal

Windows and macOS now run on the Electron shell (`src-electron/`), but everything that builds,
signs, packages, publishes and updates the Windows and macOS apps still goes through Tauri.
Linux already ships as an Electron AppImage. Port the rest:

1. Release builds for Windows and macOS come from Electron, in GitHub Actions.
2. macOS: sign the external binaries, the app and the DMG, and notarize, as today.
3. Keep the same app id and signing identity, so the keychain entries stay readable.
4. "Open with" works on macOS and Windows.
5. Windows also builds for ARM64.
6. Windows gets a system wide (all users) install option. This is a long standing request.
7. Auto update works on Windows and macOS (`phoenix` repo).
8. **A user on the current Tauri build updates to the Electron build without doing anything.**

Do not change the Linux build output. The Linux update flow stays the same except for the
update JSON it reads (7).

## 2. What was verified in CI (do not re-derive)

These were run on GitHub runners on a throwaway branch that is now deleted.

| Question | Result |
| --- | --- |
| Do the existing Apple secrets work with electron-builder? | Yes. `CSC_LINK=APPLE_CERTIFICATE`, `CSC_KEY_PASSWORD=APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD=APPLE_PASSWORD`, `APPLE_TEAM_ID`. electron-builder 26.18.0 found the Developer ID identity by itself, signed with hardened runtime, notarized and stapled the `.app`. Gatekeeper: "Notarized Developer ID". |
| Is the signing identity the same as the Tauri app? | Yes. With `appId: io.phcode` the designated requirement of the Electron app is byte for byte the same as that of the released Tauri 5.5.13 app. This is what macOS checks for keychain access. |
| Are nested external binaries signed? | Yes on macOS. `Contents/Resources/bin/phnode` was signed with the same identity, hardened runtime and the three entitlements from `entitlements.plist` (through `entitlementsInherit`), and it ran with JIT. |
| Is the DMG signed? | **No.** electron-builder leaves the DMG unsigned and without a notarization ticket by default. See 5.2. |
| Do the existing Azure secrets work with electron-builder? | Yes. A custom sign hook that calls `AzureSignTool` signed the app exe, `elevate.exe`, the uninstaller and the installer. The certificate thumbprint is the same as on the released Tauri installer. |
| Windows ARM64? | electron-builder on `windows-latest` (x64) built and signed both `win-unpacked` and `win-arm64-unpacked`. |
| System wide install? | Yes. NSIS with `oneClick: false`, `perMachine: false`, `allowElevation: true`: `Setup.exe /S /currentuser` installed to `%LOCALAPPDATA%\Programs\<productName>` (uninstall key in HKCU), `Setup.exe /S /allusers` installed to `C:\Program Files\<productName>` (uninstall key in HKLM). |
| Can the old Tauri updater install an Electron `.app` on macOS? | **No.** It runs `cp -r`, which on macOS 15 follows symbolic links. A signed Electron app copied that way had 0 of its 14 symlinks left, grew from 939 MB to 1.5 GB and failed `codesign --verify` ("bundle format is ambiguous"). `cp -R` keeps it valid. See 7. |

Observations from the same runs:

- The sign hook is called twice for each file (once per hash). Sign only when
  `configuration.hash === 'sha256'`, or set `signingHashAlgorithms: ['sha256']`.
- One NSIS target with `arch: [x64, arm64]` makes one combined installer (280 MB for an empty
  app). Build one installer per architecture.
- The probe could not confirm that an exe in `extraResources` (`bin\phnode.exe`) is passed to
  the sign hook. Check it, and sign `phnode.exe` yourself if it is not.
- Electron's own DLLs (`ffmpeg.dll`, `libEGL.dll`, ...) are left unsigned. That is normal.
  `signDlls` exists if wanted.

Layout of the current Tauri install on Windows (5.5.13, silent install):

```
Install dir:   %LOCALAPPDATA%\Phoenix Code\   (Phoenix Code.exe, phnode.exe, uninstall.exe, src-node\)
Uninstall key: HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Phoenix Code   (Publisher "phcode")
Install key:   HKCU\Software\phcode\Phoenix Code   (default) = install dir
Classes:       HKCU\Software\Classes\.js = phcodeJS, phcodeJS\shell\open\command, phcodeJS\shell\phcode ("Open with Phoenix Code")
               HKCU\Software\Classes\Directory\shell\phcode ("Open as Phoenix Code project")
```

The Tauri uninstaller only deletes app data when its checkbox is ticked, so `uninstall.exe /S`
keeps the user's data.

The current Tauri app on macOS is `Phoenix Code.app`, flat (no frameworks, no symlinks),
identifier `io.phcode`, with `Contents/MacOS/Phoenix Code` and `Contents/MacOS/phnode`.

## 3. Current state

### Tauri pipeline (to be replaced)

- `.github/workflows/tauri-build-{dev,staging,prod}.yml`: on push to `dev` / `staging` / `prod`.
  Creates a draft release, builds macOS (x64 and arm64 on `macos-15-intel`, with `src-node`
  modules built on an arm64 runner) and Windows x64 with `tauri-apps/tauri-action`, builds the
  Linux AppImage with Electron and signs it with minisign.
- macOS: `src-build/mac/filesToSign` lists native files that are signed by hand before the
  build. tauri-action signs and notarizes the app.
- Windows: the certificate is in Azure Key Vault. `src-build/win/copy_sign_tool.exe` replaces
  `signtool.exe` with `src-build/win/signtool.exe`, which reads `secrets.json` and runs
  `AzureSignTool sign -kvu -kvi -kvt -kvs -kvc -tr ...`. None of this is needed with the
  electron-builder sign hook.
- `src-build/ci-setupDistFolders.js` sets the stage: product name, bundle identifier and update
  endpoint in `tauri.conf.json`, `Info.plist` and `main.rs`. For Electron it only writes
  `config-effective.json` and patches `productName` / `desktopName` for Linux.
- `src-tauri/src/bundle/windows/nsis/installer.nsi` is the Tauri NSIS template plus
  `SetupPhcode` / `un.CleanPhcode`, which write and remove the file association and context
  menu registry entries. `src-build/win/reg_gen.js` generates those entries.
- `src-tauri/Info.plist` has `CFBundleDocumentTypes` (the macOS "Open with" list).
- `.github/workflows/updateNotification.{yml,js}`: when a release is published it reads the
  `latest.json` that tauri-action uploaded, adds the Linux entry, writes
  `docs/tauri/update-latest-*.json` and `docs/install.json`, and opens a PR. Merging `main` into
  `update-notifications` publishes them at `https://updates.phcode.io/`.

### Stage identity (keep exactly)

| Stage | appId / bundle id | Product name | Update JSON file name |
| --- | --- | --- | --- |
| dev | `io.phcode.dev` | Phoenix Code Experimental Build | `update-latest-experimental-build.json` |
| stage | `io.phcode.staging` | Phoenix Code Pre-release | `update-latest-pre-release.json` |
| production | `io.phcode` | Phoenix Code | `update-latest-stable-prod.json` |

Today the files are under `https://updates.phcode.io/tauri/`. Electron builds read the same
file names under `https://updates.phcode.io/electron/` (12).

`src-electron/electron-builder.yml` has `appId: io.phcode.dev` for every stage, and
`productName` is the kebab-case Linux name. Both must be set per stage and per platform for
Windows and macOS. The macOS bundle id must be the stage id above, or the keychain entries of
the Tauri app will prompt or be unreadable. The macOS app must be named `<Product name>.app`.

The app data folder already matches Tauri (`getAppDataDir` in `src-electron/main-fs-ipc.js`
uses the identifier), and `src-electron/tauri-cred-port.js` already ports the Tauri keychain
entries once. It relies on the same designated requirement to read them without a prompt.

### Electron shell today

- `electron-builder` `^24.13.3`, AppImage target only, `publish: null`.
- Windows and macOS are built only as an unpacked test runner (`build:dirForTest`). The pull
  request test workflows already use it.
- `main.js` has `second-instance` handling. It has no `open-file` handler and no
  `setAppUserModelId`.
- `src-build/createDistRelease.js`, `createSrcRelease.js` and `createDistTestRelease.js` pick
  Tauri for Windows and macOS unless told otherwise.
- `src-build/downloadNodeBinary.js` and `getSideCarBinName` in `utils.js` do not know
  Windows ARM64, and `phcode-dev/phnode` releases have no `win-arm64` asset
  (they have darwin-arm64, darwin-x64, linux-arm64, linux-x64, win-x64).

### Updater in `phoenix` (`src/extensionsIntegrated/appUpdater/`)

- `main.js` is the Tauri updater. It is our own code, not Tauri's updater. It reads the update
  JSON, takes `platforms["<os>-<arch>"].url` (`windows-x86_64`, `darwin-x86_64`,
  `darwin-aarch64`), and downloads it with `src-node/installer/download-file.js`. Nothing
  checks the `signature` field.
  - Windows: the url is a zip with exactly one `.exe`. At quit,
    `src-node/installer/launch-windows-installer.js` runs it with `/P`.
  - macOS: the url is a `.app.tar.gz` with exactly one `.app`. At quit it runs `tar -xzf`,
    `rm -r <current .app>` and `cp -r <new .app> <current .app>`. The commands are fixed in the
    shell scope of `src-tauri/tauri.conf.json`.
- `update-electron.js` is the Electron updater, for all three platforms. Linux runs the online
  installer script at quit. Windows and macOS: see 8.
- In Electron, `Phoenix.app.getPlatformArch()` returns `x64` / `arm64`, so the Electron keys
  are `windows-x64`, `windows-arm64`, `darwin-x64`, `darwin-arm64`. They do not clash with the
  Tauri keys, so one JSON file can serve both.
- `shell.js` `setSingleInstanceCLIArgsHandler`: the Electron branch has a comment that the
  macOS open with handling is not implemented.

## 4. Does Electron have an auto update mechanism?

- Built in `autoUpdater`: on macOS it is Squirrel.Mac. It needs a signed app and a `.zip` of
  the app, checks the code signature of the update and swaps the app when it quits. On Windows
  the built in module only works with Squirrel.Windows installers (and MSIX on recent
  versions). It does not work with an NSIS installer.
- `electron-updater` (from the electron-builder project): works with NSIS on Windows, including
  elevation for an all users install, with zip plus Squirrel.Mac on macOS, and with AppImage.
  It reads `latest.yml` / `latest-mac.yml`, checks sha512 and the Windows publisher, and can
  download only changed blocks.

**Decision (owner, 2026-12-28): do not use `electron-updater`. Use our own flow on Windows and
macOS too**: download the installer, check its signature, install at quit, as the Tauri app
did. One update JSON and one set of dialogs for all platforms, no yml files and no second feed.
Keep the Linux flow as it is. Details in 8.

## 5. Build and signing

Upgrade `electron-builder` to 26.x (26.18.0 was used in the probes). Replace the regex patching
of `electron-builder.yml` with a config that is computed from `config-effective.json`
(for example `electron-builder.config.js`): `appId`, `productName` and artifact names per stage
and platform. Linux values must come out exactly as they are now.

Artifact names must have no spaces. GitHub turns a space into a dot in an asset name, but
electron-builder writes a hyphen in `latest.yml`, and the update then fails with a 404. Keep
today's names so the website and `updateNotification.js` keep working:

```
Phoenix.Code_5.6.0_x64-setup.exe      Phoenix.Code_5.6.0_arm64-setup.exe
Phoenix.Code_5.6.0_x64.dmg            Phoenix.Code_5.6.0_aarch64.dmg
```

`updateNotification.js` finds the stage from the asset name prefix
(`Phoenix.Code.Experimental.Build`, `Phoenix.Code.Pre-release`), so keep those too.

### 5.1 Workflows

Replace the `build-tauri` job with native jobs, one per target. A native runner installs the
right native modules for `src-node` and for `keytar`, so the trick of building `src-node` on
another runner goes away.

| Target | Runner |
| --- | --- |
| macOS arm64 | `macos-15` |
| macOS x64 | `macos-15-intel` |
| Windows x64 | `windows-latest` |
| Windows arm64 | `windows-11-arm` |
| Linux x64 | `ubuntu-22.04` (unchanged) |

Keep the release flow: draft release, upload assets, `updateNotification` on publish. The three
stage workflows differ only in names. Consider one reusable workflow.

The Tauri workflows and `src-tauri/` live on in the `tauri` branch (12). Remove them from
`main` only after that branch exists and the bridge release has been built from it.

### 5.2 macOS

- Targets: `dmg` and `zip` (the zip is what Squirrel.Mac installs), per architecture.
- `hardenedRuntime: true`, `entitlements` and `entitlementsInherit` = `entitlements.plist`,
  `notarize: true`, env vars as in the table in 2.
- Signing walks the whole bundle, so `phnode` and the native files in `src-node` get signed.
  Notarization fails on any unsigned binary, which makes it the check. Keep
  `src-build/mac/filesToSign` as a list to verify against, and keep the step in
  `makeSrcNode.js` that removes the JetBrains plugin (it has unsigned binaries in an archive).
- DMG: set `dmg.sign: true`, then notarize and staple the DMG in a step after the build
  (`xcrun notarytool submit --wait`, `xcrun stapler staple`). Fail the job if
  `stapler validate` fails on the DMG.
- Licence: the Tauri DMG shows `src-tauri/license/phoenix-eula` (now on the `tauri` branch only;
  the copy here is `src-electron/installer/license.txt`). Keep that.
- Icons: `src-electron/installer/icons-mac/icon.icns` (moved from `src-tauri/icons-mac/`).
- Pull request test builds must stay unsigned (`CSC_IDENTITY_AUTO_DISCOVERY=false`).

### 5.3 Windows

- NSIS: `oneClick: false`, `perMachine: false`, `allowElevation: true`. The installer then asks
  "only for me" or "anyone who uses this computer". This is the system wide installer.
  Per user stays the default.
- Sign hook (`win.signtoolOptions.sign`), sha256 only:
  `AzureSignTool sign -kvu $AZURE_KEY_VAULT_URI -kvi $AZURE_CLIENT_ID -kvt $AZURE_TENANT_ID -kvs $AZURE_CLIENT_SECRET -kvc $AZURE_CERT_NAME -tr http://timestamp.globalsign.com/tsa/advanced -td sha256 -fd sha256 <file>`.
  Install it with `dotnet tool install --global AzureSignTool`. The certificate import step,
  `copy_sign_tool.exe`, `signtool.exe` and `secrets.json` are not needed.
- Licence page and the language list from `tauri.conf.json` (`nsis.license`, languages).
- ARM64:
  - Done 2026-12-27: `phcode-dev/phnode` releases have a `win-arm64` asset, and
    `getSideCarBinName` knows it.
  - Native dependencies of `phoenix/src-node` on Windows ARM64, checked in a build on
    2026-12-27: lmdb, node-pty, the `claude.exe` of claude-agent-sdk and keytar (in the shell)
    have ARM64 binaries. msgpackr-extract has none; msgpackr then uses its JavaScript code.
    Still to do: build on `windows-11-arm` and run the test suite there.
  - A build for the other architecture (`arch=` option of `createDistRelease.js`) installs
    `src-node` with `npm ci --cpu=<arch> --ignore-scripts`. With the install scripts, lmdb and
    msgpackr-extract compile from source, because their prebuilt binary does not load in the
    node of the build machine.
  - Add `windows_arm64` to `docs/install.json`. The website needs a change to use it.
- Per user install folder: the electron-builder default, `%LOCALAPPDATA%\Programs\<Product name>`
  (owner decision, 2026-12-27; the Tauri install folder `%LOCALAPPDATA%\<Product name>` is not
  kept). What must stay the same is the app data: the Electron app uses the folders of the Tauri
  app (`%LOCALAPPDATA%\<bundle id>`, `%APPDATA%\<Product name>`). The all users install is in
  `C:\Program Files`.
- Portable zip: releases have `Phoenix.Code_<v>_x64_windows_portable.zip`. Today the owner
  makes it by hand: install the Tauri app, zip the installed folder, upload it to the release.
  Make it in CI now: zip the signed unpacked app folder (electron-builder `zip` target or a zip
  of `win-unpacked`) and upload it with the same name, for x64 and for arm64. A portable copy
  has no installer entry, so in it the updater must not run the installer. Detect it (no
  uninstaller next to the exe) and open the download page, as for a missing platform entry.

### 5.4 Things to check in the shell

- `app.getPath('userData')` and the single instance lock are derived from the app name. The
  packaged `package.json` has `productName: "Phoenix Code Experimental Build"` for every stage,
  so dev, staging and prod installs may share one profile and block each other. Check this on
  Windows and macOS, and set the name or `userData` per stage before
  `requestSingleInstanceLock()`. Do not change it on Linux, users have data there.
- Windows: call `app.setAppUserModelId(<appId>)` so the taskbar and notifications match the
  shortcut that NSIS creates.

### 5.5 Local build scripts

`createDistRelease.js`, `createSrcRelease.js` and `createDistTestRelease.js`: Electron on every
platform. Add build scripts for Windows and macOS installers next to `build:appimage`. Update
`README.md`, which still describes Tauri.

### 5.6 Signed build in CI (done 2026-12-27)

`npm run _ci-releaseElectronInstaller` builds the signed installers for the architecture of
the runner. electron-builder stays at 24.13.3; the options below are those of that version.

- Windows: `win.sign` is `src-electron/installer/winSign.js`, which calls `AzureSignTool` with
  the `AZURE_` secrets, sha256 only. The workflow installs it with
  `dotnet tool install --global AzureSignTool`. electron-builder gives it the app exe, every
  exe in the resources (so also in `src-node`), `elevate.exe`, the uninstaller and the
  installer. A file that has a valid signature of its publisher keeps it: `phnode.exe`
  (OpenJS Foundation), `OpenConsole.exe` of node-pty (Microsoft), `claude.exe` (Anthropic).
  `winpty-agent.exe` of node-pty has none and gets ours. The portable zip is made from the
  signed app folder.
- macOS: `CSC_LINK` = `APPLE_CERTIFICATE`, `CSC_KEY_PASSWORD` = `APPLE_CERTIFICATE_PASSWORD`,
  `APPLE_APP_SPECIFIC_PASSWORD` = `APPLE_PASSWORD`, `APPLE_ID`, and `mac.notarize.teamId` =
  `APPLE_TEAM_ID`. electron-builder signs every binary in the app and notarizes and staples
  the app. `dmg.sign` signs the DMG; the script then runs `notarytool submit --wait` and
  `stapler staple` on the DMG.
- The script checks the result and fails the build otherwise: `codesign --verify --deep
  --strict`, Gatekeeper (`spctl`) and `stapler validate` for the app and the DMG;
  a valid signature with a time stamp for the installer, the app exe, `elevate.exe` and
  `phnode.exe`.
- Results of the test run (dev stage, version 5.6.0), about 11 to 20 minutes a job:

  | Runner | Result |
  | --- | --- |
  | `windows-latest` | installer 269 MB and zip 354 MB, signed by CORE.AI SCIENTIFIC TECHNOLOGIES PRIVATE LIMITED |
  | `windows-11-arm` | installer 267 MB and zip 345 MB, signed the same. First native ARM64 build |
  | `macos-15` | DMG 329 MB; app and DMG "Notarized Developer ID", stapled |
  | `macos-15-intel` | DMG; app and DMG "Notarized Developer ID", stapled |

- Not checked yet: that the signed installers install and run on a clean machine, and that the
  macOS keychain entries of the Tauri app are readable (the probe in 2 found the same
  designated requirement with 26.18.0).

## 6. Open with

### macOS

- Put the `CFBundleDocumentTypes` of `src-tauri/Info.plist` into `mac.extendInfo` (or
  `fileAssociations`). The `file-scheme` URL type was only for the Tauri deep link plugin.
- Finder sends `open-file` events, not arguments. `main.js` registers `app.on('open-file')`
  before the app is ready. A file that arrives before a window has read the arguments is added
  to what `get-cli-args` returns, so the app opens it as a file from the command line. A file
  that arrives later goes to the windows as a `single-instance` event with the arguments
  `["macOSEvent", path]` and an empty cwd, which is what the Tauri shell sent. No change in
  `phoenix` is needed: the Electron branch of `setSingleInstanceCLIArgsHandler` already listens
  for `single-instance`.
- `window-all-closed` quits the app today, so `activate` has nothing to do. Leave that.

### Windows

- A file opened from Explorer arrives as an argument, at start (`get-cli-args`) or through
  `second-instance`. Both exist. Only the registry entries are missing.
- `src-electron/installer/openWith.nsh` (included by `installer.nsh`) writes in `customInstall`
  and removes in `customUnInstall` what `SetupPhcode` / `un.CleanPhcode` did, with
  `SHELL_CONTEXT` in place of `HKCU`, so an all users install writes to HKLM. It keeps the
  "Open with Phoenix Code" verb and `Directory\shell\phcode`. The uninstaller leaves an
  extension alone if another app has taken it. The list of file types is in that file;
  `src-build/win/reg_gen.js` was the generator for the Tauri template.
- Removal of the Tauri install: `src-electron/installer/installer.nsh`. Before the files are
  copied, if the user has a Tauri install (`uninstall.exe` in the folder named by
  `HKCU\Software\phcode\<Product name>`), it runs `uninstall.exe /S _?=<dir>` and waits, then
  deletes what is left (the uninstaller itself, the folder, the two registry keys). Otherwise
  Apps would list the app twice. This also covers a user who downloads the new installer by
  hand. The Tauri uninstaller keeps the user's data in silent mode (see 2). It removes the
  shortcuts and the taskbar pin of the Tauri app; the installer writes new shortcuts. In an all
  users install the elevated copy of the installer does this as the user who started it.

## 7. Tauri to Electron update (the bridge)

Existing installs run the updater code that is inside them. That code cannot be changed, and on
macOS it breaks an Electron app (`cp -r`, see 2). So go through one last Tauri release. The
owner has accepted this two step update.

The two lines publish to two folders (12): Tauri releases write `docs/tauri/`, Electron
releases write `docs/electron/`. Nothing is hard coded to switch over. The bridge reads both.

1. **Bridge release**, built from the `tauri` line and `prodTauri` (for example 5.5.14). All of
   it is in `phoenix` (branch `tauri`), nothing changes in `src-tauri`:
   - `appUpdater/main.js`: the update check fetches both JSON files, the `tauri/` one and the
     `electron/` one with the same file name (or `app_update_url_electron` from the override
     file), and uses the one with the higher `version`. The Electron file is ignored when it
     cannot be fetched (it does not exist at first), when it does not parse, or when it has no
     entry for this platform. On equal versions the Tauri file wins.
   - From the Electron file it reads the **Electron keys** (`windows-x64`, `darwin-x64`,
     `darwin-arm64`), mapped from the Tauri key of the running app. So Electron releases need
     no extra assets and no Tauri key names for the bridge. The x64 Tauri app on Windows on ARM
     moves to the x64 Electron app.
   - `download-file.js` saves the Electron download with the name prefix `electron-`. That
     prefix is how the install step at quit, in any window, knows what it has. A bare setup exe
     (not zipped) is put where the unzipped Tauri installer would be.
   - Windows, `launch-windows-installer.js`: the Electron installer is started with
     `--updated /currentuser` (the update mode of 8: only the progress page) in place of `/P`.
     The installer removes the Tauri install.
   - macOS: `electron-install-mac-update.js` (the script of 8, run with the `phnode` sidecar)
     unpacks the archive and swaps the apps. The Tauri steps (`rm -r`, `cp -r` from the shell
     scope) are not used for it, as `cp -r` breaks the symbolic links of an Electron app.
   - Both check that the download has a valid code signature (8).
   - `update-electron.js` has the same two file rule, because the bridge release also builds
     the Linux AppImage. That AppImage is then the bridge for Linux.
   - Everything else as today. A later Tauri fix release works the same way and needs no
     special care.
2. **`docs/tauri/`** gets the bridge release through the normal flow and is then left alone.
   It is the tombstone: every older install, on all three platforms, updates to the bridge.
3. **`docs/electron/`**, written by every Electron release, has for each stage the Electron
   keys (`windows-x64`, `windows-arm64`, `darwin-x64`, `darwin-arm64`), used by both the bridge
   and the Electron app, and `linux-x86_64` as today.

An old install then updates to the bridge release, and the bridge release updates to Electron
once an Electron release with a higher version is published in `docs/electron/`. Both steps are
the normal background update. Electron versions must always be higher than Tauri versions (12).

The first Electron start then ports the keychain entries (`tauri-cred-port.js`), and the NSIS
include removes the old Windows install.

The Tauri line has no dev or staging build (owner decision), so the bridge exists for the
production channel only:

- Tauri installs of the dev and staging channels are not moved over. Their files in
  `docs/tauri/` stay as they are, and those users install the Electron build by hand.
- The chain cannot be tried on the dev channel, and it does not need production either. Test
  it with the admin override file (`phoenix` `src/utils/SystemConfigOverride.js`, sample in
  `src/extensionsIntegrated/appUpdater/unit-tests/localOverride.json`):
  `phoenix_override_config.json` in the admin owned control folder sets `app_update_url`. The
  released 5.5.13 build already honours it, so every step can be tested on a test machine
  against mock JSON files served from localhost, pointing at the assets of the draft releases:
  1. released Tauri build, `app_update_url` at a mock `tauri/` file that names the bridge;
  2. bridge, with a mock `electron/` file that names the Electron draft;
  3. Electron, with a mock `electron/` file that names a higher test version.
  Run it on Windows x64, macOS x64, macOS arm64 and Linux, before the production Electron
  JSON is merged to `update-notifications`.
- The override has one update url today. The bridge reads two files, so add an overridable key
  for the second one (for example `app_update_url_electron`) to `OVERRIDABLE_KEYS`, in the
  bridge and on the Electron line. Without the override the second url is the first with
  `/tauri/` replaced by `/electron/`. Linux also needs `app_update_linux_installer_url`, as the
  sample explains. The file is read once per session and the boot check is throttled to 24 h,
  so restart and use Help > Check for Updates.
- On a real Mac, check that the first Electron start reads the Tauri keychain entries without
  a prompt and that `codesign --verify --deep --strict` passes on the installed app.

### Test of the bridge (2026-12-28)

The bridge code is phcode-dev/phoenix#3345 (branch `tauri-electron-bridge`, off `tauri`,
5.5.14). It was built into a Tauri test app (dev stage, "Phoenix Code Experimental Build" 5.5.14) on macOS arm64
and Windows x64 and run against mock `tauri/update.json` (5.5.14) and `electron/update.json`
files on localhost. Test only changes in those builds, not in the branch: the update url, no
24 h throttle, a trace file, and on macOS a quit trigger and other keychain entry names.

| Step | macOS arm64 | Windows x64 |
| --- | --- | --- |
| Check at start reads both files and picks the Electron one | yes, 26.0.0 over 5.5.14 | yes |
| Silent download, saved with the `electron-` prefix | `.app.tar.gz`, 316 MB, within seconds of the start | setup exe in `installer/extracted/`, 269 MB, within seconds of the start |
| Install at quit | app replaced 6 s after the quit command, no process left | installer started with `--updated /currentuser` as the app exited, only the "Installing" page, closed by itself after 159 s |
| Result | Electron 26.0.0 at the path of the Tauri app, 49 symbolic links kept, `codesign --verify --deep --strict` passes, the app starts | Tauri install and its uninstall entry gone, Electron 26.0.0 in `Programs\`, both shortcuts point to it, app not restarted |
| Download without a valid signature | refused by the check (run on the script, with the signed released app as the running app): ad hoc build and tampered app refused, signed app accepted | unsigned installer refused (launcher exit 2), not started, the app stays open with the update failed dialog |

Notes from the test:

- Windows used the signed installer of a CI run of the `electron-app-update` branch (temporary
  branch, draft release, deleted after). A signed installer from before the update mode (8)
  stops at the language dialog when started with `--updated`: **the first Electron release that
  the bridge points at must have the update mode.**
- macOS used the local unsigned Electron build. An unsigned Tauri build skips the signature
  check, as in 8. A signed bridge to a signed Electron archive was not run end to end; the
  archive of the CI run passes the check on its own (table in 8).
- The stage of the Electron download decides what is installed. The mock handed the dev stage
  Tauri app a prod stage archive on macOS, and the app at that path became "Phoenix Code"
  inside the old bundle name. In production both are the prod stage.
- On Windows the downloaded installer stays in `<app data>\installer\` after the handover. The
  Electron app deletes that folder when its own update check finds it up to date (8).
- On macOS a quit that does not go through the app's quit command (an Apple event quit, for
  example from the Dock or at log out) skips the install, as it does for Tauri updates today.
  The download stays, and the next normal quit installs it.
- An unsigned Tauri build cannot be tested on a Mac that has the signed app's keychain
  entries: macOS asks for permission to read them and the start hangs on that prompt. The test
  build used other entry names.

Not tested: Intel Mac, the Linux two file rule in `update-electron.js`, the manual
Help > Check for Updates dialog in the bridge, an update while several windows are open, and
the released 5.5.13 updating to the bridge (that is the unchanged Tauri flow; part of 10).

Linux: find out where the online installer script takes the AppImage from, and make sure it
keeps working for both the bridge and the Electron releases.

Web view storage (localStorage, IndexedDB) is not shared between WebView2 / WKWebView and
Electron. Check that nothing the user would miss lives only there.

### Test of the whole chain (2026-12-28)

Released 5.5.13 → bridge 5.5.14 → Electron 26.0.0 → Electron 26.0.2, on Windows x64 and macOS
arm64 (14.6.1). All three later builds are signed CI builds from temporary branches (draft
releases, deleted after). The apps were pointed at mock update JSONs on localhost with the
admin override file (`app_update_url`, `app_update_url_electron`). Every update was started
with Help > Check for Updates and "Update On Exit".

| Step | Windows x64 | macOS arm64 |
| --- | --- | --- |
| 5.5.13 → bridge 5.5.14 (unchanged Tauri flow) | offered "5.5.14", installer started with `/P` 4 s after the quit, done in about 80 s, exe signature valid | app replaced 10 s after the quit command, `codesign --verify` passes, notarized |
| Bridge 5.5.14 → Electron 26.0.0 | read both JSONs, offered 26.0.0, installer started with `--updated /currentuser` 9 s after the quit, done at 155 s. Electron in `Programs\Phoenix Code`, uninstall entry "Phoenix Code 26.0.0", both shortcuts point to it, signature valid, not restarted | archive downloaded, at quit unpacked, signature checked and swapped in 8 s. Electron at the path of the Tauri app, `codesign` passes, notarized, staple validates, 49 symbolic links kept |
| Electron 26.0.0 → Electron 26.0.2 | offered 26.0.2, the stale installer of the bridge removed by the download, installer started 15 s after the quit, done at 171 s, signature valid | installed, `codesign` passes, notarized, stapled, 49 symbolic links. The login carried over from the Tauri app |
| Electron 26.0.2 checks again | "up to date", installer folder deleted, quits with no process left | "up to date", installer folder deleted |

This is the first run of a signed bridge to a signed Electron archive end to end on macOS.

Notes from the test:

- Windows, 5.5.13 → 5.5.14: the Tauri installer stopped at its "Installer Language" dialog.
  5.5.13 was installed with `/S` for the test, so no language was saved in the registry. This
  is how Tauri updates behave today after a silent install; a normal install saves the language.
- Windows: the old Tauri folder `%LOCALAPPDATA%\Phoenix Code` is removed only when it is empty
  after the uninstall. Files that the user put there stay.
- The test Electron builds pin phoenix `main`, so the app reported app version 26.0.0 with
  phoenix 26.0.1. A test artefact, not a defect.
- The Electron app reads only `app_update_url`. The bridge reads both urls.
- CI: the macOS arm64 job of one build failed in `codesign` with "The timestamp service is not
  available". A rerun passed. The signed build step in `electron-build.yml` now tries three
  times.
- **macOS: the Electron app did not exit after the 26.0.0 → 26.0.2 update.** The update itself
  was installed, the window closed, but the main process and two helpers stayed, with the icon
  in the Dock. Cause: a keychain read that had not returned. macOS holds a read for as long as
  its permission prompt is on screen, and it asks when the entry was saved by an app with
  another signature (on the test Mac: `phcode_electron_*` entries saved by unsigned local
  builds, read by the signed app). The read sits in a worker thread of Node, and Node waits for
  that thread at exit: `app.exit()` and `process.exit()` never return, only a kill ends the
  process. The entries of the signed Tauri app are read by the signed Electron app without a
  prompt, so a user who only ever ran released builds should not see this.
  Fix in the shell (`main.js`, `main-cred-ipc.js`): keychain calls are counted, and when one is
  still out at quit the app stops its processes, closes the windows, writes the web storage to
  disk and kills itself. Tested on the Mac with a patched copy of the local build: with the
  prompt waiting the app is gone 1 s after the quit command and after `app.quit()`, before the
  fix it stayed in both cases; with no keychain call out the normal exit runs as before.
  Changed after that test: a quit no longer forces the exit for any call that is out. Each
  call gets up to 10 s, counted from its own start (`KEYCHAIN_CALL_MAX_WAIT_MS` in `main.js`,
  `waitForPendingKeychainCalls` in `main-cred-ipc.js`). When the calls return in that time the
  normal exit runs, only a call that is out for longer forces the exit. This version was not
  run on the Mac with a prompt waiting.
- Windows quits cleanly in every step.

Not tested: Intel Mac, Windows ARM64, an all users install on Windows, an update while several
windows are open, `app_update_disabled`, and the automatic check at start in the Electron app
(the manual check was used).

## 8. Update for Electron on Windows and macOS

Our own flow, no `electron-updater` (see 4). The update JSON is the single source: it gates the
rollout (PR, then merge to `update-notifications`), carries the release notes and honours the
admin override `app_update_url`. `update-electron.js` in `phoenix` has the check, the dialogs,
"update on exit" and "What's New" for all platforms. The shell only gives primitives
(`spawnProcess`, paths, `set-update-scheduled`), nothing in `src-electron` changed for this.

**What a release has to provide.** `platforms["<windows|darwin>-<x64|arm64>"].url` in the JSON:

| Key | File | Made by |
|---|---|---|
| `windows-x64`, `windows-arm64` | `..._<arch>-setup.exe`, the installer itself | electron-builder |
| `darwin-x64`, `darwin-arm64` | `..._<x64\|aarch64>.app.tar.gz` | `ciReleaseElectronInstaller.js`, with `tar` after the app is notarized and stapled |

`electron-build.yml` uploads the `.app.tar.gz`, `updateNotification.js`
(`addElectronInstallerPlatforms`) writes the four entries. The DMG stays the download page file.

**Flow in the app** (`update-electron.js`, scripts in `phoenix/src-node/installer/`, run with
phnode):

1. Check: reads the JSON. If the version is higher, the dialog offers "Update On Exit" (or the
   auto update preference starts step 2 without a dialog).
2. Download while the user works: `electron-download-update.js` into
   `<app data>/installer/`, progress in the status bar. A complete download is used again.
3. At quit, when the last window closes:
   - Windows: `electron-launch-windows-installer.js` starts the setup exe with
     `--updated /currentuser` (or `/allusers`) and returns. The installer waits up to 15 s for
     the app to exit, then installs. In this update mode (`installer.nsh`) it shows only the
     progress page: no language, licence, install mode or finish page, and it does not start
     the app again. An all users install asks for administrator rights (UAC) at this point.
   - macOS: `electron-install-mac-update.js` unpacks the archive, moves the running app aside,
     puts the new one in its place, and a detached shell deletes the old app and the download
     once the app has exited. (Deleting the old app while it still runs leaves its main process
     hanging: seen in the test.) If the new app cannot be put in place, the old one is put back.

**Signature check** (`electron-update-common.js`). The update must have a valid code
signature, or it is not installed and the download is deleted. Owner decision (2026-12-28): the
publisher is **not** compared with that of the running app, so that a new certificate or name
on our side can never block updates. The update url, from our update JSON over https, is what
says whose file it is.

- Windows: `Get-AuthenticodeSignature` must be `Valid` (signed with a certificate that Windows
  trusts, file not changed). Checked after the download and again before the installer starts.
- macOS: `codesign --verify --deep --strict` on the unpacked app, and it must have a
  `TeamIdentifier` (a Developer ID signature, not an ad hoc one).
- A running app that is not signed (a local build) skips the check, so local builds can be
  tested. The JSON `signature` field is not used.

**Who is offered the update** (`isUpgradableLocation`):

- Windows per user install: yes.
- Windows all users install (exe not under the user's home folder): only a user in the
  Administrators group (`whoami /groups`, SID `S-1-5-32-544`). Other users get no prompt; "Check
  for Updates" tells them to ask their administrator.
- Windows portable copy (no `Uninstall <product>.exe` next to the exe): the dialog opens the
  download page, no installer is run.
- macOS: the app and its folder must be writable by the user, and the app must not run from a
  disk image or from App Translocation. Else the download page.
- Admin switch: `"app_update_disabled": true` in `phoenix_override_config.json` turns the check
  and the prompts off on that machine.

**Test notes.** A mock update server must send `Access-Control-Allow-Origin: *` (the page
origin is `phtauri://localhost`; `python3 -m http.server` does not, and the check then fails
with "Update Failed"). A packaged app accepts `--remote-debugging-port`, which is how the test
build was driven.

Tested 2026-12-28 with local (unsigned) builds of 26.0.0 and a mock JSON on localhost that
names 26.0.1:

| Case | Result |
|---|---|
| macOS arm64: check, dialog, download, quit | App replaced in about 5 s, no process left, download and old app deleted, updated app starts |
| macOS signature check, with a copy of a signed app as the running app | Signed app accepted. Ad hoc signed app and a signed app with one changed file rejected (exit 2), download deleted, installed app untouched |
| macOS app at a disk image path | Not offered the update (download page) |
| Windows x64 per user install: check, dialog, download, quit | Installer starts as the app exits, shows only the "Installing" page, closes by itself after about 155 s, app not started again, a deleted file of the install is back |
| Windows signature check, with a signed exe as the running app | Signed installer accepted. Unsigned and tampered (one byte) rejected |
| Windows portable copy | Dialog has "Get it now!" (download page), no installer at quit |
| macOS archive made in CI (2026-12-28, signed run of this branch, Apple Silicon) | `_aarch64.app.tar.gz` is a release asset next to the DMG. Unpacked with `tar`: 49 symbolic links, `codesign --verify --deep --strict` passes, Gatekeeper "Notarized Developer ID", the staple validates, and the signature check accepts it |

Not tested: a Windows all users install (the UAC prompt needs a person), the "ask your
administrator" path with a standard user, `app_update_disabled`, the auto update flow at app
start (only the manual check was run), Windows ARM64, Intel Mac, and an update between two
signed builds of a real release. On Windows the setup exe stays in `<app data>/installer/`
after the install; the next update check that finds nothing new deletes it (written after the
test builds, not run).

## 9. Order of work

1. Branch layout in 12, in both repos, before anything else. Check that a push to the phoenix
   `tauri` branch still ends in a Tauri draft release from `prodTauri`.
2. Electron build config per stage and platform, signed builds for all five targets in CI.
3. Open with on both platforms, NSIS include (registry, removal of the Tauri install).
4. Electron updater for Windows and macOS, `latest.json` from the Electron workflow, new
   `updateNotification`. Dev and staging Electron releases can ship from here on.
5. Bridge release from `prodTauri`. It needs the asset formats in 7 to be final, nothing else,
   and can ship before any production Electron release exists.
6. First production Electron release. Test the chain with the drafts (7), then merge the app
   update PR, then the site links PR.
7. Remove `src-tauri/`, the Tauri workflows and `src-build/win/*.exe` from `main`. Move the
   icons, the licence and the plist content that are still needed out of `src-tauri/` first.
   Done: see `tauriCleanup.md`. The icons are in `src-electron/installer/`, and
   `src-build/mac/filesToSign` (5.2) is removed, notarization is the check. `main` still opens
   the version bump pull request for the `tauri` branch and still writes `docs/tauri/` for a
   Tauri release.

### High level todo list (2026-12-27)

Local builds of the installers work (unsigned). What is left, in order:

- [x] 1. Open with on Windows: registry entries in the installer (`openWith.nsh`).
- [x] 2. Open with on macOS: document types in the app, `open-file` in the shell.
- [x] 3. Licence page and language selection in the Windows installer (35 languages), status text and a moving progress bar during the install. Our line of text stays on screen: NSIS does not print its own lines (command lines, temp folders) over it. The lines are in the language of the installer: `installer/installerStrings.json`, 33 languages translated, Corsican and anything missing in English.
- [x] 4. Windows ARM64 and Intel Mac builds. `npm run releaseDistBundle -- arch=x64|arm64`
      builds for the other architecture (2026-12-27).
  - [x] Intel Mac: built on Apple Silicon, all binaries x86_64, starts under Rosetta.
        Not run on an Intel Mac.
  - [x] Windows ARM64: the installer and the zip build on x64 with the script; all binaries
        are ARM64. The `phnode` release has the `win-arm64` asset since 24.24.0 (uploaded by
        hand; later releases get it from `platforms.json`). Not run on an ARM64 machine yet:
        do that on `windows-11-arm` in CI (7).
- [x] 5. Portable zip: `Phoenix.Code_<v>_<arch>_windows_portable.zip`, the `zip` target of
      `releaseDistBundle`. Same layout as the Tauri zip (the exe at the top). The x64 zip
      unpacks and runs. In a portable copy the updater must not run the installer: part of 8.
- [x] 6. Signing in the `_ci` release scripts: `npm run _ci-releaseElectronInstaller`
      (`src-build/ciReleaseElectronInstaller.js`), after `npm run _ci-release:<stage>`. It uses
      the secrets of the Tauri builds. Tested on a temporary branch on 2026-12-27, see 5.6.
- [x] 7. Windows and macOS jobs in `electron-build.yml`: the `build-installers` job builds,
      signs and uploads on four native runners in parallel. `updateNotification.js` fills
      `platforms` (`windows-x64`, `windows-arm64`, `darwin-x64`, `darwin-arm64`, each with the
      `url` of the installer) from the assets when the release is published, and adds
      `windows_arm64` to `install.json`. Run once on a temporary branch on 2026-12-28 (dev
      stage, draft release, since deleted): all jobs passed, the draft had the AppImage, two
      setup exe, two portable zip, two DMG and `latest.json`. The run took 41 minutes; the
      Intel Mac job is the slowest, its DMG step alone took 20 minutes. Not run yet: the
      update notification for a published Electron release (it needs a real release), the
      entries for the bridge (9) and what the updater needs beyond the `url` (8).
- [x] 8. Auto update in the Electron app for Windows and macOS, our own flow (section 8). An
      all users install only prompts users who can get administrator rights. Tested with local
      builds on macOS arm64 and Windows x64; the cases not tested are listed in section 8.
- [ ] 9. Bridge release on the Tauri line: reads both update JSONs and hands over to the
      Electron installer. Code in phcode-dev/phoenix#3345 (against `tauri`), tested in a Tauri
      test build on macOS arm64 and Windows x64 (section 7). Left: merge it, then the release
      from `prodTauri`.
- [x] 10. Test the whole chain with the admin override file and mock JSONs on localhost:
      5.5.13 → bridge 5.5.14 → Electron 26.0.0 → 26.0.2 with signed builds, passes on Windows
      x64 and macOS arm64 (section 7, "Test of the whole chain"). Found and fixed on the way: the
      macOS app did not exit while a keychain prompt was waiting.

Open questions:

- Closed: storage of the Tauri webview (audit of the phoenix `tauri` branch, 2026-12-28). It is not
  carried over, Electron has its own browser profile. No user data is lost: on desktop PhStore
  is a file dump plus LMDB in the app data folder, preferences, extensions and projects are
  files, the login is in the keychain, and IndexedDB and the Cache API are only used in the
  browser build. What the desktop app keeps only in `localStorage`:
  - `PH_HEALTH_DISABLED`, the copy of the "send health data" preference that is read at boot.
    A user who opted out starts the Electron app once with it unset. Metrics run until the
    preference is read at app ready (`HealthDataManager.js`), and Bugsnag, which is decided
    once at boot, stays on for that first session. The copy is written back at app ready, so
    every later start is correct. Accepted as it is: one session per user, anonymous data.
  - `PH_EXTENSION_TAKEDOWN_LIST`, the cached list of extensions that must not load. Empty at
    the first Electron start. No fix needed: the live list is empty and has never been used,
    and the app fetches the list at every start and reloads if an extension on it has already
    loaded.
  - Caches and debug flags that are rebuilt or do not matter: boot variables, cache version
    keys, the extension registry version, the analytics id of the metrics window, the last git
    clone folder, node inspector and logging flags, dev overrides.
  Nothing needs to be copied by the bridge and no code change is planned for either item.
- Not tested yet in the Windows installer: the all users install, the pages of the interactive
  install, an install while the Tauri app runs.

## 10. Testing in the pipeline

The owner allows a temporary branch with an on push workflow for pipeline tests, including
signing with the real secrets. Delete the branch and the workflow when done. Never push to
`prod` or `staging` without being asked. Do not print secrets or the Apple team id in logs.
Do not add AI attribution trailers to commits.

## 11. Decisions by the owner

1. The two step update in 7 (old Tauri build, bridge Tauri build, Electron build) is accepted.
2. Windows per user installs go to the electron-builder default folder; the app data folders of the Tauri app are kept (5.3).
3. The portable zip was made by hand from the installed Tauri folder. It stays as a release
   asset and is now made in CI (5.3).
4. Two release lines with their own branches and their own update folders (12).
5. The bridge reads both update JSON files and takes the higher version (7).
6. No dev or staging build for the Tauri line. It is a stop gap for production only.
7. App update and site links come as two pull requests (12).
8. The update chain is tested with the admin override file and mock JSON files on localhost (7).
9. Versions: the Tauri line only gets patch releases, 5.5.14 and up within 5.5.x. The Electron
   line (`main`) continues at 5.6.0 and higher (12).

10. Windows installer: one NSIS setup exe for both kinds of install, as in 5.3. It asks "only
    for me" or "anyone who uses this computer", and only the second asks for administrator
    rights. Schools and businesses deploy it with their own tools (`/S /allusers`). An MSI was
    built and tried (it works, about 6 more minutes and 294 MB per architecture) and dropped:
    `electron-updater` cannot update an MSI install, and only Group Policy software installation
    needs one.
11. Update of an all users install: it needs administrator rights. Only a user who can get them
    (member of the Administrators group, SID `S-1-5-32-544` in `whoami /groups`, elevated or
    not) is offered the update; other users are not prompted, their administrator updates the
    machine. Add a key to the admin override file (`SystemConfigOverride.js`) that turns update
    prompts off, for machines where the administrator rolls out the installer.
12. Local builds (`npm run releaseDist`, `releaseDistBundle`) are never code signed. On macOS
    the unsigned app gets an ad-hoc signature so that it still runs. Signing belongs to the
    `_ci` release scripts and workflows.

## 12. Branch layout and release lines (first step)

Tauri and Electron ship side by side for a while. Each has its own branches, so a fix can go
out on either line without touching the other.

| | Tauri line (frozen, stop gap) | Electron line |
| --- | --- | --- |
| `phoenix` release branch | `tauri` | `electron` (new) |
| `phoenix-desktop` source branch | `tauri` (new, cut from `prod` at 5.5.13) | `main` |
| `phoenix-desktop` build branches | `prodTauri` (new) | `dev`, `staging`, `prod` |
| Update JSON folder | `docs/tauri/` | `docs/electron/` (new) |
| Versions | 5.5.x, patch bumps only | 26.0.0 and up: the major version is the year (5.6.0 until `phoenix` `main` is next merged into `electron`) |

### Status (2026-12-27): branches and workflow scaffolding done

Tauri line, live and checked with a 5.5.14 bump (phoenix `tauri` -> pull request against
desktop `tauri` -> `prodTauri` build started; Windows and Linux jobs passed before the test
build was cancelled, and its draft release was deleted):

- `phoenix-desktop` `tauri`: cut from `prod` at the 5.5.13 release (not from `main`, which
  already has Electron shell changes), now at 5.5.14. Its production build workflow runs on a
  push to `prodTauri`, the dev and staging build workflows are removed, and the pull request
  tests run for pull requests against `tauri`.
- `phoenix-desktop` `prodTauri`: merge `tauri` into it to build the draft release.
- `phoenix-desktop` `main`: `update-phcode-build.yml` picks the target branch from the pushed
  phcode branch, and `update-phcode-build.js` records that branch in `package.json`.
- `phoenix` `tauri`: no automatic patch bump any more. Bump by hand, then push.

Electron line, scaffolding written but not run yet:

- `phoenix` `electron` branch exists (at `main`). On `main`, `tauri-deploy.yml`,
  `patch-version-bump.yml` and `tranlate-languages.yml` trigger on `electron`.
- `phoenix-desktop` `main`: the Tauri build workflows are replaced by `electron-build.yml`
  (reusable) and `electron-build-{dev,staging,prod}.yml`. They make the draft release, build
  and sign the Linux AppImage, and upload a `latest.json` with `isElectron` and `stage`.
  **The Windows and macOS installer jobs are still to be added there** (marked TODO).
- `updateNotification`: `isElectron` sends the release to `docs/electron/`, the stage of an
  Electron release comes from `latest.json`, `install.json` gets `isElectron` from an Electron
  production release that has all installers, and the app update and the site links are two
  pull requests. The script was run against mock releases of both lines. The two pull request
  steps have not run in CI yet.

Still to do: everything in 5 to 8 (installers, signing, open with, updater, bridge code), and
`app_update_url` on the Electron line.

First run: the first push to phoenix `electron` opens a pull request against desktop `main`
that moves it from the 5.5.13 Tauri commit to 5.6.x. Do not build `dev`, `staging` or `prod` before
that is merged: the build would be an Electron release of the 5.5.13 Tauri line commit, and on
`prod` its tag would collide with the released 5.5.13.

### phoenix repo

- `.github/workflows/tauri-deploy.yml` runs on a push to `tauri` and sends the
  `update-phcode-build` dispatch to `phoenix-desktop`. Make it run for `electron` as well. The
  payload already has `ref`.
- The `tauri` branch diverges from `main` from now on and only takes fixes for the bridge.
  `electron` takes what `tauri` took before.
- The Electron line reads its updates from `https://updates.phcode.io/electron/...`: change
  `app_update_url` in `src/config.json`, `brackets.config.staging.json` and
  `brackets.config.dist.json` on the Electron line only.
- The `desktop-*-test-pull.yml` workflows only run for pull requests against `main`, so they
  need no change for the `tauri` branch.
- Version bump workflows act on the Electron line. The `tauri` branch is bumped by hand
  (`npm run _patchVersionBump` on that branch).

### phoenix-desktop repo

- `update-phcode-build.yml` runs from `main` whatever the source. Take the target from
  `client_payload.ref`: `refs/heads/tauri` checks out `tauri` and opens the pull request
  against `tauri`; `refs/heads/electron` does the same with `main`. Use a different pull
  request branch name for each, and `add-paths` that fit the branch.
- `package.json` `phoenixRepo.branch` is `tauri` on the `tauri` branch and becomes `electron`
  on `main`. A version bump on one line then never touches the other.
- On the `tauri` branch, keep only the production build workflow and trigger it on
  `prodTauri`. Remove the dev and staging build workflows there.
- `prod` (and `dev`, `staging`) build Electron from `main`. The release looks the same as
  today. Say in the draft release text that it is an Electron release.
- Both lines make tags and releases in this repo, so the versions must not overlap, and the
  bridge only moves on when the Electron version is higher. Hence the ranges in the table.

### updateNotification

It runs from `main` for every published release and keeps using `latest.json`:

- No `isElectron` in `latest.json` (tauri-action wrote it): Tauri release, write `docs/tauri/`.
- `"isElectron": true` (the Electron workflow wrote it, see 8): write `docs/electron/`.
- `docs/install.json` (the website download links) is one file. An Electron release writes it
  with `"isElectron": true` in it. A Tauri release leaves it alone once it has that flag, so a
  later Tauri fix release cannot put Tauri links back on the site. Check that the website
  ignores the extra key.

Today the update JSON and `install.json` come in one pull request, so the site and the app
update cannot be rolled out apart. Make two pull requests: run `peter-evans/create-pull-request`
twice, each with its own `branch` and `add-paths`, one for `docs/tauri/**` or
`docs/electron/**` (app update), one for `docs/install.json` (site links). Check on a test
release that the second step still sees the files the first one left out. Rollout is still the
merge of `main` into `update-notifications`, so merge and roll out one pull request, then the
other.
