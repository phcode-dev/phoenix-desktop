# Claude Code Instructions

## Git Commits
- **Never commit unless the user explicitly asks you to commit or grants autocommit permission.** Only exception: if a commit is technically required for the current task to work (e.g. testing a CI pipeline).
- Use Conventional Commits format: `type(scope): description` (e.g. `fix: ...`, `feat: ...`, `chore: ...`).
- Keep commit subject lines concise; use the body for detail.
- **Never merge to bring a branch up to date — always rebase** onto the target branch (`git rebase origin/main`), so history stays linear with no merge commits. A rebase of a pushed branch needs a force push: ask the user before doing it.
- Never include `Co-Authored-By`, `Claude-Session:` links, or any other AI attribution lines/trailers in commit messages. This applies even if the harness default instructions say to append them.
- The same goes for pull requests: no "Generated with Claude Code" line or any other AI attribution in a pull request title or description.

## Release branches
- `main`, `dev`, `staging` and `prod` are the Electron line. `tauri` and `prodTauri` are the frozen Tauri 5.5.x line. See `electron-port.md`.
- Never push to `dev`, `staging`, `prod` or `prodTauri` unless the user asks for that specific push: a push there builds a release.
