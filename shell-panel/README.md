# pi-shell-panel

A shell overlay inside Pi. Press `Alt+K`, run a command, read the output, then
press `Alt+K` again to go back to Pi. Pi stays visible behind the panel; nothing
is suspended or minimized.

## Usage

| Key | Action |
|---|---|
| `Alt+K` | Open the panel; press again to close it |
| `Enter` | Run the typed command |
| `Esc` | Close the panel |
| `Ctrl+C` | Cancel the running command |
| `Up` / `Down` | Browse the command history |
| `PageUp` / `PageDown` | Scroll the output |
| `Ctrl+Home` / `Ctrl+End` | Jump to the first / latest line |

`/shell` opens the panel from the command line too.

Built-in commands handled by the panel:

- `cd <dir>` — changes the panel's working directory (`~`, relative paths, and
  `cd -` work). The directory survives closing and reopening the panel.
- `clear` / `cls` — clears the output.
- `exit` / `quit` — closes the panel.

Everything else runs in a child process of your shell, with stdout and stderr
streaming into the panel. Long output pages like `less`: the panel follows the
newest line while the command runs, then jumps to the command's first line when
it finishes. Scroll down or press `Ctrl+End` to see the latest output.

## Shell selection

1. `PI_SHELL` — explicit path or command name (`cmd`, `pwsh`, `/bin/zsh`).
2. Windows: PowerShell 7 (`pwsh`), then Windows PowerShell, then `cmd.exe`.
3. Unix: `$SHELL`, run as a login shell.

`PI_SHELL_ARGS` overrides the arguments used to run a command; the command is
appended as the last argument. PowerShell runs with `-NoLogo -NoProfile`;
Windows PowerShell 5.1 also gets a UTF-8 output prefix.

## Why `Alt+K` and not `Ctrl+K`

Pi reserves `Ctrl+K` for `tui.editor.deleteToLineStart` and refuses extension
shortcuts that collide with reserved bindings. `Alt+K` is unassigned by default.

## Limitations

The panel is not a PTY, so full-screen programs (`vim`, `htop`, `less` on its
own) and prompts that need raw terminal input will not work. For those, see the
interactive-shell extension that suspends the TUI and hands over the terminal.

## Install

```bash
pi install ./shell-panel
```

or, for development, link `shell-panel/` into `~/.pi/agent/extensions/` and run
`/reload` in Pi.
