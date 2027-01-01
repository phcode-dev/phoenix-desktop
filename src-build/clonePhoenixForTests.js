import {$} from 'execa'; // https://www.npmjs.com/package/execa
import fs from 'fs';
import path from 'path'

console.log("Cloning phoenix...");
async function pwd() {
    const pwd =  process.cwd();
    console.log("current dir: ", pwd);
    return pwd;
}

const projectDir = await pwd();
const phoenixProjectPath = path.join(projectDir, "..", "phoenix");

let packageJSONPath = path.join(projectDir, 'package.json');
console.log('loading package.json: ', packageJSONPath);

let packageJSON = JSON.parse(fs.readFileSync(packageJSONPath, 'utf-8'));
const phoenixRepo = packageJSON.phoenixRepo;

process.chdir('..');
await pwd();

console.log(`Cloning`, phoenixRepo);
if(!fs.existsSync(phoenixProjectPath)){
    await $`git clone ${phoenixRepo.gitClonrUrl} --branch ${phoenixRepo.branch}`;
}
process.chdir('phoenix');
await pwd();
console.log('checking out commit: ', phoenixRepo.commit);
await $`git checkout ${phoenixRepo.commit}`;

// A pull request whose change spans both repositories has branches of the same name in both: its tests use
// that branch of phoenix, not the pinned commit, which does not have the change yet. Not for the long lived
// branches, which exist in both repositories and are not such a pair.
const pullRequestBranch = process.env.GITHUB_HEAD_REF;
const LONG_LIVED_BRANCHES = ['main', 'dev', 'staging', 'prod', 'tauri', 'electron'];
if(pullRequestBranch && !LONG_LIVED_BRANCHES.includes(pullRequestBranch)){
    const found = await $({reject: false})`git ls-remote --exit-code --heads origin ${pullRequestBranch}`;
    if(found.exitCode === 0){
        console.log(`Using the phoenix branch of this pull request instead: ${pullRequestBranch}`);
        await $`git fetch origin ${pullRequestBranch}`;
        await $`git checkout FETCH_HEAD`;
    }
}

process.chdir(projectDir);
await pwd();
