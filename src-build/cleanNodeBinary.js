import {fileURLToPath} from "url";
import {dirname} from "path";
import fs from "fs";

import {removeDir, listFilesAndFolders, getPlatformDetails} from "./utils.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function cleanNodeBinary() {
    const platform = getPlatformDetails().platform;
    console.log('cleaning current node used by phcode from workspace');

    const buildScriptsFolder = (platform === "win") ? `${__dirname}\\..\\src-build`
        : `${__dirname}/../src-build`;
    const listOfNodeFolders = await listFilesAndFolders(buildScriptsFolder, "node-");
    console.log("remove all node*", listOfNodeFolders);
    for (let files of listOfNodeFolders) {
        await removeDir(files);
    }
    const electronBinFolder = (platform === "win") ? `${__dirname}\\..\\src-electron\\bin`
        : `${__dirname}/../src-electron/bin`;
    if (!fs.existsSync(electronBinFolder)) {
        return;
    }
    const listOfNodeBinsToDelete = await listFilesAndFolders(electronBinFolder, "phnode");
    console.log("removing all src-electron/bin/phnode*", listOfNodeBinsToDelete);
    for (let files of listOfNodeBinsToDelete) {
        await removeDir(files);
    }
}

await cleanNodeBinary();
