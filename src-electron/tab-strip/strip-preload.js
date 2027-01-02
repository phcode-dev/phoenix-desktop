const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * The calls of the tab strip page (strip.html), the page of a project window. See ../project-tabs.js.
 * A tab id is the label of the Phoenix instance in that tab.
 */
contextBridge.exposeInMainWorld('tabStrip', {
    // state: { tabs: [{ id, title, tooltip, active, dirty }], strings, platform, captionMode, fullscreen, maximized,
    //     updater: { visible, open, status, text, percent }, closing }
    onState: (callback) => ipcRenderer.on('tab-strip-state', (_event, state) => callback(state)),
    activate: (id) => ipcRenderer.send('tab-strip-activate', id),
    close: (id) => ipcRenderer.send('tab-strip-close', id),
    add: () => ipcRenderer.send('tab-strip-add'),
    // the updater chip. action: 'open' shows the updater page in this window, 'close' hides it
    updater: (action) => ipcRenderer.send('tab-strip-updater', action),
    // Files and folders dropped on the strip. pathOfFile takes one File of the drop event at a time: a FileList
    // does not come across from the page.
    pathOfFile: (file) => webUtils.getPathForFile(file),
    // files are dragged over the page of a tab of this window
    onFileDrag: (callback) => ipcRenderer.on('tab-strip-file-drag', () => callback()),
    // onTabId: the tab they were dropped on, null if beside the tabs
    dropPaths: (paths, onTabId) => ipcRenderer.send('tab-strip-drop', paths, onTabId),
    reorder: (ids) => ipcRenderer.send('tab-strip-reorder', ids),
    showContextMenu: (id) => ipcRenderer.send('tab-strip-context-menu', id),
    // position: { x, y } in the page, where the menu opens
    showAllTabsMenu: (position) => ipcRenderer.send('tab-strip-all-tabs-menu', position),
    // action: 'minimize', 'maximize' (toggles) or 'close'
    // The size of the page in CSS pixels. The page fills the window, so this is the content size of the
    // window as the renderer sees it; the shell sizes the tabs with it.
    reportSize: (width, height) => ipcRenderer.send('tab-strip-size', width, height),
    windowAction: (action) => ipcRenderer.send('tab-strip-window', action)
});
