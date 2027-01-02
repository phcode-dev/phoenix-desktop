const { contextBridge, ipcRenderer } = require('electron');

/**
 * The calls of the page that the shell lays over a project tab whose page does not respond or crashed
 * (problem.html). See "A tab that hangs or crashed" in ../project-tabs.js.
 */
contextBridge.exposeInMainWorld('tabProblem', {
    // state: { kind: 'hung' | 'crashed', lang, title, message, buttons: [{ action, text, primary }] }
    onState: (callback) => ipcRenderer.on('tab-problem-state', (_event, state) => callback(state)),
    // action: 'wait', 'reload' or 'close'
    act: (action) => ipcRenderer.send('tab-problem-action', action)
});
