# pi-packages

Personal [Pi](https://pi.dev) extensions, kept in one repository and packaged so
each one can be installed, versioned, and updated on its own.

Pi loads extensions from TypeScript/JavaScript files and can install them as
packages from npm, git, or a local folder. This repository is the source of
truth for the extensions below; `~/.pi/agent` is **not** tracked here (see
[Security](#security)).

## Packages

| Package | Directory | Trigger | What it does |
|---|---|---|---|
| [`pi-shell-panel`](./shell-panel) | `shell-panel/` | `Alt+K` or `/shell` | Opens a shell overlay on top of Pi. Run commands, watch output stream, keep Pi visible. |
| [`pi-screenshot-paste`](./screenshot-paste) | `screenshot-paste/` | `Ctrl+V` / `Alt+V` | Pastes clipboard images into prompts as attachments, or falls back to clipboard text. |

Each directory is a standalone Pi package (`package.json` with a `pi` manifest),
so the repository can grow without forcing every extension on every machine.

## Installation

Clone the repository somewhere stable, then install the packages you want:

```bash
git clone https://github.com/kundlatsch/pi-packages.git
cd pi-packages
pi install ./shell-panel
pi install ./screenshot-paste
```

`pi install` records a local source in `~/.pi/agent/settings.json`; it does not
copy the code. Re-run it after moving the repository.

Other options:

```bash
pi -e ./shell-panel             # try one extension for a single run
pi install npm:pi-shell-panel   # once a package is published to npm
```

### Development (auto-discovery + hot reload)

Pi auto-discovers `~/.pi/agent/extensions/<name>/index.ts`. Link the package
directory there and edit the repository in place; `/reload` picks up changes.

macOS/Linux:

```bash
ln -s "$HOME/Desktop/CodeVault/pi-packages/shell-panel" "$HOME/.pi/agent/extensions/shell-panel"
```

Windows (directory junction, no admin rights needed):

```bat
mklink /J "%USERPROFILE%\.pi\agent\extensions\shell-panel" ^
  "C:\Users\Taguma\Desktop\CodeVault\pi-packages\shell-panel"
```

Only one mechanism per extension: do not keep both an auto-discovered link and a
`pi install ./shell-panel` entry for the same package, or Pi loads it twice.

## Repository layout

```
pi-packages/
├── .githooks/pre-commit       # blocks agent state, secrets, and large binaries
├── package.json               # npm workspaces + typecheck script
├── tsconfig.json              # typechecks every extension
├── shell-panel/
│   ├── package.json
│   ├── index.ts
│   ├── README.md
│   └── CHANGELOG.md
└── screenshot-paste/
    ├── package.json
    ├── index.ts
    ├── README.md
    └── CHANGELOG.md
```

## Development commands

Requires Node.js 22.19 or newer (the same floor as Pi).

```bash
npm install          # dev-only: TypeScript and Pi's type packages
npm run typecheck    # tsc --noEmit over every extension
npm run check        # alias for typecheck
```

Extension code runs inside Pi through jiti, so there is no build step. Host
packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) are
declared as `peerDependencies`; never list them in `dependencies`, or Pi's
module mapping can load a duplicate copy.

## Adding a new package

1. Create `my-extension/` with `package.json`, `index.ts`, `README.md`, and
   `CHANGELOG.md`.
2. Use a `pi-` prefixed, kebab-case package name and the `pi-package` keyword.
3. Declare the entry point:

   ```json
   {
     "name": "pi-my-extension",
     "version": "0.1.0",
     "keywords": ["pi-package"],
     "pi": { "extensions": ["./index.ts"] }
   }
   ```

4. Add the directory to the `workspaces` array in the root `package.json`.
5. Update the table in this README.
6. Bump the package `version` and add a `CHANGELOG.md` entry; Pi shows package
   changelogs after updates.

## Security

This repository contains source code only. Pi's agent directory holds
credentials, transcripts, and machine state that must never be committed:

- `~/.pi/agent/auth.json` — API keys and OAuth tokens
- `~/.pi/agent/sessions/` — full conversation transcripts
- `~/.pi/agent/npm/` — installed packages
- `~/.pi/agent/*.log` — diagnostics (the screenshot extension writes one)
- `~/.pi/agent/models-store.json`, `bin/`, and anything else outside the
  extension sources

Safeguards in this repository:

- The repository lives outside `~/.pi/agent`; links into the agent directory
  are one-way and live in `~/.pi`, not here.
- `.gitignore` ignores `auth.json`, `sessions/`, `.pi/`, logs, `.env`, and
  dependencies.
- `.githooks/pre-commit` rejects staged agent-state paths, `.env` files, logs,
  and files larger than 1 MiB. Enable it once per clone:

  ```bash
  git config core.hooksPath .githooks
  ```

Verify at any time:

```bash
git status --short --ignored        # nothing sensitive staged or untracked
cd ~/.pi/agent && git rev-parse --show-toplevel   # must fail
```

If you want to version Pi configuration (settings, keybindings), do it in a
separate private repository with an explicit allowlist — never by initializing
a repository in `~/.pi/agent`.

## License

MIT. See [LICENSE](./LICENSE).
