/**
 * What the app opens when it is given several files and folders at once: a start of the app with arguments,
 * "Open With" on a selection in the file manager, a drop.
 * - files and folders mixed: the files open, the folders are left out
 * - folders only: the first one opens
 */

const fs = require('fs');

/**
 * @param {string} fullPath
 * @return {string|null} 'folder', 'file', or null if there is no such file or folder
 */
function kindOfPath(fullPath) {
    try {
        const stat = fs.statSync(fullPath);
        return stat.isDirectory() ? 'folder' : (stat.isFile() ? 'file' : null);
    } catch (err) {
        return null;
    }
}

/**
 * @param {string[]} fullPaths absolute paths
 * @return {{files: string[], folder: string|null}} the files to open, or the one folder to open if there
 * are no files
 */
function pickWhatToOpen(fullPaths) {
    const files = [];
    let folder = null;
    for (const fullPath of fullPaths || []) {
        const kind = kindOfPath(fullPath);
        if (kind === 'file' && !files.includes(fullPath)) {
            files.push(fullPath);
        } else if (kind === 'folder' && !folder) {
            folder = fullPath;
        }
    }
    return { files, folder: files.length ? null : folder };
}

module.exports = { kindOfPath, pickWhatToOpen };
