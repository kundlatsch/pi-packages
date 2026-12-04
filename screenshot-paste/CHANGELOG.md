# Changelog

## [0.1.0] - 2026-12-04

- First release: `Ctrl+V` / `Alt+V` pastes clipboard images into prompts as
  attachments via `[[image N]]` placeholders.
- Falls back to clipboard text when the clipboard holds no image.
- Logs diagnostics to `~/.pi/agent/screenshot-paste.log`.
