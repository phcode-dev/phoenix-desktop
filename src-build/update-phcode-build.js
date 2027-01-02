import {$} from 'execa'; // https://www.npmjs.com/package/execa
import fs from 'fs';
import path, {join, dirname} from 'path'
import {fileURLToPath} from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// print process.argv
console.log("Updating phoenix to latest, Received the following arguments: ")
process.argv.forEach(function (val, index, array) {
    console.log(index + ': ' + val);
});

const commitHash = process.argv[2];
console.log("Commit hash to update to is: ", commitHash);
// optional: the phoenix branch that the commit was pushed to (`electron` here, `tauri` on the Tauri branch). When given,
// it is recorded in package.json so that the build clones that branch.
const phoenixBranch = process.argv[3];
console.log("Phoenix branch to update from is: ", phoenixBranch || "(unchanged)");

async function pwd() {
    const pwd =  process.cwd();
    console.log("current dir: ", pwd);
    return pwd;
}

const projectDir = join(__dirname, '..');
const phoenixProjectPath = path.join(projectDir, "phoenix");

let packageJSONPath = path.join(projectDir, 'package.json');
console.log('loading package.json: ', packageJSONPath);
let packageJSON = JSON.parse(fs.readFileSync(packageJSONPath, 'utf-8'));


const phoenixRepo = packageJSON.phoenixRepo;
if(phoenixBranch){
    phoenixRepo.branch = phoenixBranch;
}
console.log(`Cloning`, phoenixRepo);
if(!fs.existsSync(phoenixProjectPath)){
    await $`git clone ${phoenixRepo.gitClonrUrl} --branch ${phoenixRepo.branch}`;
}
process.chdir('phoenix');
await pwd();
console.log('checking out commit: ', commitHash);
await $`git checkout ${commitHash}`;
process.chdir('..');
await pwd();

// update file package.json
const phoenixVersion = JSON.parse(fs.readFileSync("phoenix/package.json")).apiVersion.trim();
console.log("phoenix version and commit detected to update is: ", phoenixVersion, commitHash);
packageJSON.version = phoenixVersion;
packageJSON.phoenixRepo.commit = commitHash;
console.log("Writing updated phoenix-desktop package.json", packageJSONPath);
fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, 4));


// update file src-electron/package.json
const electronPackagePath = join(__dirname, '..', 'src-electron', 'package.json');
console.log("write version in src-electron/package.json", electronPackagePath);
let electronPackageJson = JSON.parse(fs.readFileSync(electronPackagePath));
electronPackageJson.version = phoenixVersion;
fs.writeFileSync(electronPackagePath, JSON.stringify(electronPackageJson, null, 2));