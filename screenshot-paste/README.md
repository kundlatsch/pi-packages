# pi-screenshot-paste

Paste a screenshot (or any clipboard image) straight into a Pi prompt.

## Usage

Copy an image to the clipboard, then press `Ctrl+V` (or `Alt+V`). The extension:

1. Reads the OS clipboard through Pi's native clipboard helper, with a
   PowerShell fallback on Windows.
2. If the clipboard holds an image, keeps it in memory and inserts an
   `[[image N]]` placeholder into the prompt.
3. On submit, replaces the placeholders with real image attachments and strips
   them from the prompt text.
4. If the clipboard has no image, pastes the clipboard text instead.

Images larger than 20 MiB are rejected, and only `png`, `jpeg`, `webp`, and
`gif` data is accepted.

## Diagnostics

Non-fatal diagnostics are appended to `~/.pi/agent/screenshot-paste.log`. The log
is outside this repository and must never be committed.
