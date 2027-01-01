# Text of the shell

User visible text that the Electron shell draws itself: the project tab strip, its menus and the tab limit
dialogs. See `../shell-strings.js`.

`root.json` is the English text. **Edit this file** to add or change a text, and use it in the shell as
`STRINGS.<KEY>`. There are no translations in this repository.

- The translation run of the phoenix repository (`npm run translateLocal`, with this repository checked out
  next to it) copies `root.json` to the end of `src/nls/root/strings.js` of phoenix, with `DESKTOP_` before each
  key, between the comments `phoenix-desktop-repo auto injected translations begin` and `... end`. The strings
  are then translated and kept there with the rest of Phoenix. `npx gulp injectDesktopShellStrings` in phoenix
  does the copy without translating.
- At run time, a Phoenix instance sends its `DESKTOP_` strings and its language to the shell when it has
  started. The shell saves them in the app data folder and starts with them the next time. It uses the English
  of `root.json` for a key it was never sent.
