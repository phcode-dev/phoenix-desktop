/**
 * Runs the scripted checks of the project tabs (run-isolated.js) and gives a verdict: exit code 0 only if
 * every run passed. For CI, and for a full check by hand before a change is handed over.
 *
 *   node src-electron/test-tabs/run-ci.js [--only=updater,together] [--out=<dir>] [--retries=1] [--light] [--dev-config]
 *
 * run-isolated.js starts the real shell with a profile of its own and drives it. The app quits by itself at
 * the end of a run, so its exit code says little; what the steps saw is in results.json, which is judged here.
 * Every way of closing the windows needs a launch of its own, so there are several runs:
 *   updater            the updater chip and page, then the window is closed with an update waiting
 *   extension-window   an extension window keeps the app alive when the tabs are gone
 *   together, one-by-one, quit, file-quit   two windows, closed in these ways: one install of the update
 *   full               every step
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ELECTRON_DIR = path.join(__dirname, '..');
const SCRIPT = path.join(__dirname, 'run-isolated.js');
// the Phoenix that the dev config of the shell loads
const PHOENIX_DIR = path.join(ELECTRON_DIR, '..', '..', 'phoenix');
// A Phoenix from before the updater page has none: the checks of the updater are left out then.
const HAS_UPDATER_PAGE = fs.existsSync(path.join(PHOENIX_DIR, 'src', 'desktop-updater.html'));

// On the hosted runners of CI, which have little memory, the steps open only as many tabs as they need to see
// what they look for. A run by hand opens as many as a user may have. --light / --no-light override.
const LIGHT = process.argv.includes('--light') || (!!process.env.CI && !process.argv.includes('--no-light'));

const STEP_INSTALLS = 'close the window (installs of the update at quit)';
const STEP_EXTENSION_LEFT = 'close the window (extension window left)';
const STEP_BEFORE_CLOSE = 'close the window (before)';
const STEP_NOT_CLOSED = 'close the window: every tab is asked, the app quits';
const STEP_UPDATER = 'updater: chip in the strip, page as a tab, help menu command';
const MINUTE = 60 * 1000;

const RUNS = [
    // --steps=zzz matches no step: only the steps that set things up run, then the windows are closed
    { name: 'updater', args: ['--steps=updater'], timeoutMs: 5 * MINUTE },
    { name: 'extension-window', args: ['--steps=zzz', '--close=extension-window'], timeoutMs: 5 * MINUTE },
    { name: 'together', args: ['--steps=zzz', '--close=together'], timeoutMs: 5 * MINUTE },
    // restored: after the run the app is started again with the same profile. It must open the windows and tabs
    // that the run left: one window after the windows were closed one by one, both after a quit.
    // one-by-one: the starts after the first follow a run that ended without a quit (crash: true ends a start
    // that way), so the user is asked before the session is opened again, and can start fresh.
    // quit: with the setting to open the session again turned off (setReopen), the next start is a fresh one.
    { name: 'one-by-one', args: ['--steps=zzz', '--close=one-by-one'], timeoutMs: 5 * MINUTE,
        restored: [
            { windows: 1, tabs: 3, crash: true },
            { windows: 1, tabs: 3, asked: true, answer: 'reopen', crash: true },
            { windows: 1, tabs: 1, fresh: true, asked: true, answer: 'fresh' }
        ] },
    { name: 'quit', args: ['--steps=zzz', '--close=quit'], timeoutMs: 5 * MINUTE,
        restored: [{ windows: 2, tabs: 4, setReopen: false }, { windows: 1, tabs: 1, fresh: true }] },
    { name: 'file-quit', args: ['--steps=zzz', '--close=file-quit'], timeoutMs: 5 * MINUTE },
    // 2 to 4 minutes when all is well (the hosted macOS runner is the slow one)
    { name: 'full', args: [], timeoutMs: 7 * MINUTE, minSteps: 25 }
];

function arg(name, fallback) {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
}

function killTree(child) {
    try {
        if (process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            child.kill('SIGKILL');
        }
    } catch (e) {
        // already gone
    }
}

function launch(run, dir, restored, restoredIndex) {
    const outRestored = path.join(dir, `out-restored-${restoredIndex}`);
    const projects = ['pa', 'pb'].map(name => {
        const project = path.join(dir, name);
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(path.join(project, 'index.html'), `<h1>${name}</h1>\n`);
        return project;
    });
    const electron = require(path.join(ELECTRON_DIR, 'node_modules', 'electron'));
    const args = restored
        ? [SCRIPT, `--data=${path.join(dir, 'data')}`, `--scenario=${outRestored}`, '--restored',
            `--expect-windows=${restored.windows}`, `--expect-tabs=${restored.tabs}`,
            `--expect-asked=${!!restored.asked}`, `--reopen-answer=${restored.answer || 'reopen'}`,
            ...(restored.fresh ? ['--expect-fresh'] : []), ...(restored.crash ? ['--end=crash'] : []),
            ...(typeof restored.setReopen === 'boolean' ? [`--set-reopen=${restored.setReopen}`] : [])]
        : [SCRIPT, `--data=${path.join(dir, 'data')}`, `--scenario=${path.join(dir, 'out')}`,
            `--tabs=${projects.join(',')}`, ...run.args];
    if (process.platform === 'linux') {
        // the checks read window ids of X11
        args.unshift('--ozone-platform=x11');
    }
    if (!HAS_UPDATER_PAGE) {
        args.push('--update=none');
    }
    if (LIGHT) {
        args.push('--light');
    }
    // All that the app prints goes to log.txt. The lines of the steps are shown here as they come, so that a
    // run can be followed while it goes; the rest (the logs of the shell and of Phoenix) would bury them.
    const log = fs.openSync(path.join(dir, restored ? `log-restored-${restoredIndex}.txt` : 'log.txt'), 'w');
    let pending = '';
    const onOutput = chunk => {
        fs.writeSync(log, chunk);
        pending += chunk.toString();
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
            if (line.startsWith('[scenario]')) {
                console.log(`      ${line.slice(0, 300)}`);
            }
        }
    };
    return new Promise(resolve => {
        const child = spawn(electron, args, { cwd: ELECTRON_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', onOutput);
        child.stderr.on('data', onOutput);
        const timer = setTimeout(() => {
            killTree(child);
            resolve({ timedOut: true });
        }, run.timeoutMs);
        // 'close' and not 'exit': all of its output is read by then
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
        });
        child.on('error', err => {
            clearTimeout(timer);
            resolve({ error: String(err) });
        });
    }).finally(() => fs.closeSync(log));
}

/** For a run that failed: the last lines the app printed, which usually say why. */
function showEndOfLog(dir) {
    try {
        const lines = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8').split('\n');
        console.log(`      ---- the last lines of ${path.join(dir, 'log.txt')} ----`);
        for (const line of lines.slice(-40)) {
            console.log(`      | ${line.slice(0, 400)}`);
        }
    } catch (e) {
        console.log(`      no log: ${e.message}`);
    }
}

/** @returns {string[]} what is wrong with the run, empty if it passed */
function judge(run, exit, dir) {
    const problems = [];
    if (exit.timedOut) {
        problems.push(`the app did not quit within ${run.timeoutMs / MINUTE} minutes`);
    } else if (exit.error || exit.code !== 0) {
        problems.push(`the app ended with ${exit.error || `exit code ${exit.code}, signal ${exit.signal}`}`);
    }
    let results;
    try {
        results = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'results.json'), 'utf8'));
    } catch (e) {
        problems.push(`no results.json: ${e.message}`);
        return problems;
    }
    const steps = results.steps || {};
    const names = Object.keys(steps);
    for (const name of names) {
        const result = steps[name];
        if (result && result.error) {
            problems.push(`step "${name}" threw: ${String(result.error).split('\n')[0]}`);
        } else if (result && result.ok === false) {
            problems.push(`step "${name}" did not see what it expects: ${JSON.stringify(result).slice(0, 600)}`);
        }
    }
    for (const needed of ['first tab', 'open projects in new tabs', STEP_BEFORE_CLOSE]) {
        if (!steps[needed]) {
            problems.push(`step "${needed}" did not run`);
        }
    }
    if (steps[STEP_NOT_CLOSED]) {
        problems.push(`the app was still running after its windows were closed: ${JSON.stringify(steps[STEP_NOT_CLOSED])}`);
    }
    if (run.minSteps && names.length < run.minSteps) {
        problems.push(`only ${names.length} steps ran, at least ${run.minSteps} expected`);
    }
    const closeMode = (run.args.find(a => a.startsWith('--close=')) || '').slice('--close='.length);
    const before = steps[STEP_BEFORE_CLOSE] || {};
    if (closeMode === 'file-quit') {
        const cancel = before.fileQuitCancel;
        if (!cancel || cancel.asked.length !== 1 || cancel.tabs !== before.tabs) {
            problems.push(`File > Quit: one question and no tab closed on cancel expected, got ${JSON.stringify(cancel)}`);
        }
    }
    if (closeMode === 'extension-window') {
        const left = steps[STEP_EXTENSION_LEFT];
        if (!left || left.tabsLeft !== 0 || left.installs.length !== 0 ||
            !left.windowsLeft.some(title => String(title).startsWith('extn-'))) {
            problems.push(`extension window: it should be left alone with no tabs and no install, got ${JSON.stringify(left)}`);
        }
    } else if (HAS_UPDATER_PAGE) {
        // the update is installed once, after the last tab is gone, with the last window still there
        const installs = steps[STEP_INSTALLS] || [];
        const titles = installs.map(install => install.title).join(',');
        if (titles !== 'UPDATE_INSTALL_START,UPDATE_INSTALL_END' ||
            installs.some(install => install.tabsOpen !== 0 || install.heldWindows !== 1)) {
            problems.push(`one install of the update at quit expected, got ${JSON.stringify(installs)}`);
        }
    }
    if (HAS_UPDATER_PAGE && run.args.length < 2 && !(steps[STEP_UPDATER] && steps[STEP_UPDATER].ok === true)) {
        problems.push('the updater step did not pass');
    }
    return problems;
}

/** @returns {string[]} what is wrong with the start that opens the session of the run again, empty if it passed */
function judgeRestored(exit, dir, restored, restoredIndex) {
    const problems = [];
    // a start that ends as a crash does is killed: no exit code
    const endedAsAsked = restored.crash ? (exit.code !== 0 || !!exit.signal) : exit.code === 0;
    if (exit.timedOut) {
        problems.push('restored: the app did not quit in time');
    } else if (exit.error || !endedAsAsked) {
        problems.push(`restored: the app ended with ${exit.error || `exit code ${exit.code}, signal ${exit.signal}`}`);
    }
    try {
        const results = JSON.parse(fs.readFileSync(path.join(dir, `out-restored-${restoredIndex}`, 'results.json'), 'utf8'));
        const step = results.steps['session restored'];
        if (!step || step.ok !== true) {
            problems.push(`start ${restoredIndex + 1} after the run did not open what is expected ` +
                `(${JSON.stringify(restored)}): ${JSON.stringify(step).slice(0, 1200)}`);
        }
    } catch (e) {
        problems.push(`restored: no results.json: ${e.message}`);
    }
    return problems;
}

/**
 * --dev-config: the shell reads config-effective.json, which a build of the app or of the test runner
 * rewrites. These checks need the development one (Phoenix from the sources in ../phoenix/src), so it is put
 * in place for the runs as `npm install` does it, and what was there is put back afterwards.
 * @returns {function} puts the config back
 */
function useDevConfig() {
    const effectivePath = path.join(ELECTRON_DIR, 'config-effective.json');
    const previous = fs.existsSync(effectivePath) ? fs.readFileSync(effectivePath) : null;
    const config = JSON.parse(fs.readFileSync(path.join(ELECTRON_DIR, 'config.json'), 'utf8'));
    config.version = JSON.parse(fs.readFileSync(path.join(ELECTRON_DIR, 'package.json'), 'utf8')).version;
    fs.writeFileSync(effectivePath, JSON.stringify(config, null, 2));
    return () => {
        if (previous) {
            fs.writeFileSync(effectivePath, previous);
        }
    };
}

async function main() {
    const restoreConfig = process.argv.includes('--dev-config') ? useDevConfig() : () => {};
    try {
        return await runAll();
    } finally {
        restoreConfig();
    }
}

async function runAll() {
    const only = (arg('only') || '').split(',').filter(Boolean);
    const retries = Number(arg('retries', '1'));
    // absolute: the app runs in another folder, and Electron takes no relative path for its profile
    const outRoot = path.resolve(arg('out') || fs.mkdtempSync(path.join(os.tmpdir(), 'phoenix-tab-checks-')));
    const runs = RUNS.filter(run => !only.length || only.includes(run.name));
    console.log(`Project tab checks: ${runs.map(run => run.name).join(', ')}. Output in ${outRoot}`);
    if (!HAS_UPDATER_PAGE) {
        console.log(`${PHOENIX_DIR} has no updater page: the checks of the updater are left out.`);
    }
    const failed = [];
    for (const run of runs) {
        let problems = [];
        for (let attempt = 1; attempt <= retries + 1; attempt++) {
            const dir = path.join(outRoot, `${run.name}-${attempt}`);
            fs.mkdirSync(dir, { recursive: true });
            const started = Date.now();
            const exit = await launch(run, dir);
            problems = judge(run, exit, dir);
            for (let index = 0; !problems.length && index < (run.restored || []).length; index++) {
                const restored = run.restored[index];
                problems = judgeRestored(await launch(run, dir, restored, index), dir, restored, index);
            }
            const seconds = Math.round((Date.now() - started) / 1000);
            console.log(`${problems.length ? 'FAIL' : 'PASS'}  ${run.name}  (attempt ${attempt}, ${seconds} s)`);
            for (const problem of problems) {
                console.log(`      ${problem}`);
            }
            if (problems.length) {
                showEndOfLog(dir);
            }
            if (!problems.length) {
                break;
            }
        }
        if (problems.length) {
            failed.push(run.name);
        }
    }
    console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll project tab checks passed.');
    return failed.length ? 1 : 0;
}

main().then(code => process.exit(code), err => {
    console.error(err);
    process.exit(2);
});
