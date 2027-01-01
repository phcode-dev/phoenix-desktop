/**
 * User visible text of the shell: the project tab strip, its menus and the tab limit dialogs.
 *
 * ./nls/root.json is the English text, and where a text is added. The translations are not in this repository:
 * the translation run of the phoenix repository takes root.json along (see nls/README.md), and a Phoenix instance
 * sends its translated text and language with 'set-tab-info' when it has started. What it sends is saved, so
 * that the next start is in that language from the first moment. English is used for what was never sent.
 */

const path = require('path');
const fs = require('fs');
const { getAppDataDir } = require('./main-fs-ipc');

const SAVED_FILE = 'shell-strings.json';
const STRING_MAX_LENGTH = 300;
const LOCALE_MAX_LENGTH = 20;

const ROOT_STRINGS = JSON.parse(fs.readFileSync(path.join(__dirname, 'nls', 'root.json'), 'utf8'));
// The text in use. One object for the life of the app: other modules hold on to it.
const STRINGS = Object.assign({}, ROOT_STRINGS);

let savedLoaded = false;
let currentLocale = null;

function savedFilePath() {
    return path.join(getAppDataDir(), SAVED_FILE);
}

// Only the keys of root.json are taken, and no text that is too long. A key with no text gets English: Phoenix
// sends all it has, so what is missing is not translated (any more). Returns true if a text changed.
function take(strings) {
    let changed = false;
    for (const key of Object.keys(ROOT_STRINGS)) {
        const sent = strings[key];
        const value = (typeof sent === 'string' && sent && sent.length <= STRING_MAX_LENGTH) ? sent : ROOT_STRINGS[key];
        if (STRINGS[key] !== value) {
            STRINGS[key] = value;
            changed = true;
        }
    }
    return changed;
}

/**
 * Uses the text that the last run saved. Call before the first window is shown. Does its work once.
 */
function loadSaved() {
    if (savedLoaded) {
        return;
    }
    savedLoaded = true;
    try {
        const filePath = savedFilePath();
        if (!fs.existsSync(filePath)) {
            return;
        }
        const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (saved && saved.strings && typeof saved.strings === 'object') {
            take(saved.strings);
            currentLocale = typeof saved.locale === 'string' ? saved.locale : null;
        }
    } catch (err) {
        console.warn('Failed to load the saved shell strings:', err.message);
    }
}

/**
 * Takes the text of a Phoenix instance and saves it for the next start.
 * @param {Object<string, string>} strings key of root.json -> translated text
 * @param {string} [locale] the language of Phoenix, Eg. "de"
 * @return {boolean} true if a text changed
 */
function setStrings(strings, locale) {
    loadSaved();
    if (!strings || typeof strings !== 'object') {
        return false;
    }
    const changed = take(strings);
    const newLocale = (typeof locale === 'string' && locale.length <= LOCALE_MAX_LENGTH) ? locale : currentLocale;
    if (!changed && newLocale === currentLocale) {
        return false;
    }
    currentLocale = newLocale;
    try {
        const filePath = savedFilePath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify({ locale: currentLocale, strings: STRINGS }, null, 2));
    } catch (err) {
        console.warn('Failed to save the shell strings:', err.message);
    }
    return changed;
}

module.exports = { STRINGS, loadSaved, setStrings, getLocale: () => currentLocale };
