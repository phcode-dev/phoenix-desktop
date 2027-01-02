# Phoenix Desktop
This repo deals with Windows, Mac and Linux Desktop builds of [Phoenix Code Editor](https://github.com/phcode-dev/phoenix).

Please see https://github.com/phcode-dev/phoenix on how to Contribute or get in touch with the community.

## Status
Experimental development- Work in progress, Track status here: https://github.com/orgs/phcode-dev/projects/1/views/1

# Development Setup
We use [Electron](https://www.electronjs.org/) as our app shell (`src-electron/`). We maintain the
[shell](https://github.com/phcode-dev/phoenix-desktop) and the
[phcode static website](https://github.com/phcode-dev/phoenix) code in two separate repositories. This
separation is intended to simplify development by distinctly isolating the shell and phcode.

Follow the below
instructions to set up development environment.

## Prerequisites

1. Setup [node and npm 16+](https://nodejs.org/en/download/).
2. Setup Install gulp globally once with `npm install -g gulp-cli` (use `sudo npm install -g gulp-cli` in *nix systems)

## Get the code for development
Get [phoenix](https://github.com/phcode-dev/phoenix) and [phoenix-desktop](https://github.com/phcode-dev/phoenix-desktop) into two folders in your computer.
```bash
git clone https://github.com/phcode-dev/phoenix-desktop.git
git clone https://github.com/phcode-dev/phoenix.git
```
> **_IMPORTANT:_**  `phoenix` and `phoenix-desktop` should be within the same parent directory!!!

## Running Phoenix Desktop Development Builds
For development, the shell loads phcode from the `src` folder of the phoenix repo next to it. So you
can quickly iterate changes without rebuilding the shell for each change. Just a simple reload will suffice.

1. Setup and run `phoenix` by following the steps.
   ```bash
   cd phoenix
   npm install
   npm run build
   npm run serve
   ```
   > Detailed instructions on how to setup and run phoenix are available [here](https://github.com/phcode-dev/phoenix#running-phoenix)
2. To build desktop development build after starting phoenix server:
   ```bash
   cd phoenix-desktop
   npm install
   npm run serve
   ``` 
   The editor window should appear.
3. Now you can make changes to [phoenix](https://github.com/phcode-dev/phoenix) and [phoenix-desktop](https://github.com/phcode-dev/phoenix-desktop) independently and see changes live.
   * To load changes in the `phoenix-desktop/src-electron` folder, quit and run `npm run serve` again.
   * To load changes in `phoenix` folder, just reload Phoenix by pressing `f5` in the Phoenix window just like you would do on the browser versions of Phoenix.

## Building release binaries locally for development/testing

> Note: For the majority of development tasks, it's not necessary to build the release artifacts locally,
> as outlined in this section. Most development requirements can be met by simply following the instructions
> provided in the [Running Phoenix Desktop Development Builds](#running-phoenix-desktop-development-builds) section.
> This process is mainly required when you want to test something specific that might behave differently in a packaged app.

Development builds load phcode from the phoenix source folder. The release build loads the assets that are packaged in
the app. Both use the `phtauri://` url. There may be some cases where the behavior is different between the release
builds and development builds.

> **_IMPORTANT:_**  `phoenix` and `phoenix-desktop` projects should be within the same parent directory for the below commands to work!!!

### generate release builds from the `phoenix/src` folder
If you want to generate the release builds locally directly while you are editing the `phoenix/src` folder, run the following command.
```bash
cd phoenix-desktop
# To generate debug builds:
npm run releaseSrc
# OR to generate debug builds, just run `npm run releaseSrcDebug`
```
This is the easiest way to quickly debug issues directly from the phoenix source folder.

### generate dev, staging and prod release builds from `phoenix/dist` folder
These builds are faithful to the actual binaries that are generated from the github CI pipelines shipped to users.
If you want to generate the dev, staging and prod builds locally of phcode, run the following command:
```bash
# You should first build the appropriate release build in `phoenix`.
cd phoenix
npm install
npm run build
npm run release:prod
# Other release options are `npm run release:dev` and `npm run release:staging` 

# Now generate the release builds:
cd ../phoenix-desktop
npm run releaseDist
# OR to debug, just run `npm run releaseDistDebug`
```
This builds the Electron app into `src-electron/dist/`:

| Platform | Output |
| --- | --- |
| Linux | `phoenix-code_<version>.AppImage` |
| Windows | `win-unpacked/Phoenix Code.exe` (`win-arm64-unpacked` on ARM) |
| macOS | `mac/Phoenix Code.app` (`mac-arm64` on Apple Silicon) |

The names follow the release stage, for example `Phoenix Code Experimental Build` after `npm run release:dev`.
Local builds are not code signed.

#### Generating installers/AppImage and DMGs locally from `phoenix/dist` folder
To generate the installers, use the commands
```bash
# You should first build the appropriate release build in `phoenix`.
cd phoenix
npm install
npm run build
npm run release:prod
# Other release options are `npm run release:dev` and `npm run release:staging` 

# Now generate the bundles
cd ../phoenix-desktop
npm run releaseDistBundle
```
This builds the app as above and also the installer, into `src-electron/dist/`:

| Platform | Installer |
| --- | --- |
| Linux | `phoenix-code_<version>.AppImage` |
| Windows | `Phoenix.Code_<version>_x64-setup.exe` (NSIS). It asks whether to install only for the current user or for all users of the computer; only the second asks for administrator rights. Silent install: `/S` for the current user, `/S /allusers` for all users |
| Windows | `Phoenix.Code_<version>_x64_windows_portable.zip`: the portable app. Unzip it to any folder and start `Phoenix Code.exe`; nothing is installed. |
| macOS | `Phoenix.Code_<version>_aarch64.dmg` (`_x64.dmg` on Intel) |

The installers are not code signed. Windows SmartScreen and macOS Gatekeeper will warn about them.

To build for the other processor architecture, add `-- arch=x64` or `-- arch=arm64`
(`npm run releaseDistBundle -- arch=x64` makes the Intel build on an Apple Silicon Mac). The
build takes the prebuilt native modules of that architecture.


## Building release binaries and installers in GitHub actions
The npm commands that begin with `_ci-*` are exclusively designed to execute in a GitHub Actions environment.
These commands are not typically executed on your local machine unless you're actively working on the GitHub
Actions workflows.

> NB: Make sure not to check in any artists created by the build process!!!

### Primary GitHub Actions Targets
There are three primary targets for our GitHub actions:
1. `npm run _ci-release:prod`
2. `npm run _ci-release:dev`
3. `npm run _ci-release:staging`

To run the ci-release script, you can use the following steps:
```bash
# Example on how to run the ci-release script locally.
cd phoenix-desktop
npm install
npm run _ci-release:prod
# Linux: builds the AppImage
npm run _ci-releaseElectronApp
# Windows and macOS: builds the signed installers. It needs the signing secrets, see electron-port.md
npm run _ci-releaseElectronInstaller
```

### Execution Workflow
The script will begin by cloning the repository identified in the `phoenixRepo` section of the `package.json` file.
Next, it will build the corresponding stage as specified in the `npm run _ci-release:<stage>` command and will
generate the necessary distribution folders in `phoenix/dist`. Following this, it copies the distribution folder and
`src-node` into `src-electron/` and writes the config of the stage (`src-electron/config-effective.json`).

The actual release artifacts are then built with electron-builder by the `electron-build.yml` workflow, which is
called by `electron-build-dev.yml`, `electron-build-staging.yml` and `electron-build-prod.yml` on a push to the `dev`,
`staging` and `prod` branches. Finally, it will generate a draft release.

Remember, the `npm run _ci-*` commands are designed to execute in the GitHub Actions environment.
They're not typically used for local machine executions unless you're working on or testing the GitHub Actions workflows themselves.

# License

GNU AGPL-3.0 License

Copyright (c) 2022 - present Core.ai

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License along with this program. If not, see https://opensource.org/licenses/AGPL-3.0.
