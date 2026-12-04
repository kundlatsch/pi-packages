# Changelog

## [0.1.0] - 2026-12-04

- First release: `Alt+K` / `/shell` opens a shell overlay on top of Pi.
- Runs commands in the user's shell (PowerShell, `cmd`, or `$SHELL`) and streams
  stdout and stderr into the panel.
- Persistent working directory across commands and panel toggles (`cd`, `cd -`).
- Command history with arrows, output scrolling with PageUp/PageDown and
  Ctrl+Home/Ctrl+End.
- Pages long output like `less`: follows the newest line while running, then
  jumps to the command's first line when it finishes.
- Cancels running commands with Ctrl+C.
