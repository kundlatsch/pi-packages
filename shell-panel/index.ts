/**
 * shell-panel
 *
 * A shell that lives inside Pi, over the conversation, without leaving or
 * suspending Pi.
 *
 * Trigger: Alt+K (Ctrl+K is already "delete to line start" in Pi's editor, and
 * Pi reserves that binding against extension shortcuts, so Alt+K is used).
 *   Alt+K / Esc   close the panel and go back to Pi
 *   Enter         run the command in your own shell
 *   Ctrl+C        cancel the running command
 *   Up / Down     browse the command history
 *   PageUp/PageDown  scroll the output
 *   Ctrl+Home/End   jump to the first / latest line
 *
 * `cd` is handled by the panel itself (the working directory survives toggles
 * and later commands), `clear`/`cls` clears the output, `exit`/`quit` closes
 * the panel. Every other command runs through the user's shell in a child
 * process, so output streams in as it is produced.
 *
 * Long output pages like `less`: while a command runs the panel follows the
 * newest line, then jumps back to the command's first line when it finishes.
 * Page down or Ctrl+End to go back to the latest output.
 *
 * Shell selection (first match wins):
 *   1. PI_SHELL environment variable (for example "cmd", "pwsh", "/bin/zsh")
 *   2. PowerShell 7 (pwsh) on Windows, then Windows PowerShell, then cmd.exe
 *   3. $SHELL on Unix (as a login shell)
 * PI_SHELL_ARGS overrides the arguments used to run a command.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve, win32 } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Focusable,
} from "@earendil-works/pi-tui";

type LineKind = "cmd" | "out" | "err" | "info" | "exit";

interface Line {
	kind: LineKind;
	text: string;
}

/** Output kept in memory, enough to scroll a long build log. */
const MAX_LINES = 3000;

/** Windows PowerShell 5.1 needs this to emit UTF-8 for redirected native output. */
const POWERSHELL_UTF8_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

interface ShellConfig {
	/** Shown in the panel header. */
	name: string;
	file: string;
	/** Arguments that run the given command non-interactively. */
	args: (command: string) => string[];
}

function pathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findOnPath(executable: string): string | undefined {
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path");
	const entries = (process.env[pathKey ?? "PATH"] ?? "").split(delimiter).filter(Boolean);
	const names = process.platform === "win32" && !win32.extname(executable) ? [`${executable}.exe`, executable] : [executable];
	for (const entry of entries) {
		for (const name of names) {
			const candidate = join(entry, name);
			if (pathExists(candidate)) return candidate;
		}
	}
	return undefined;
}

function windowsPowerShell(file: string): ShellConfig {
	const base = win32.basename(file).toLowerCase();
	const prefix = base === "powershell.exe" ? POWERSHELL_UTF8_PREFIX : "";
	return {
		name: base.replace(/\.exe$/, ""),
		file,
		args: (command) => ["-NoLogo", "-NoProfile", "-Command", `${prefix}${command}`],
	};
}

function commandPrompt(file: string): ShellConfig {
	return { name: "cmd", file, args: (command) => ["/d", "/s", "/c", command] };
}

function configFor(file: string): ShellConfig {
	const base = win32.basename(file).toLowerCase();
	if (base === "cmd" || base === "cmd.exe") return commandPrompt(file);
	if (base === "pwsh" || base === "pwsh.exe" || base === "powershell" || base === "powershell.exe") {
		return windowsPowerShell(file);
	}
	return { name: basename(file), file, args: (command) => ["-lc", command] };
}

function resolveShell(): ShellConfig {
	const override = process.env.PI_SHELL?.trim();
	if (override) return configFor(override);

	if (process.platform === "win32") {
		const pwsh =
			findOnPath("pwsh.exe") ??
			(process.env.ProgramFiles ? join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe") : undefined);
		if (pwsh && pathExists(pwsh)) return windowsPowerShell(pwsh);
		const powershell = findOnPath("powershell.exe") ?? findOnPath("powershell");
		if (powershell) return windowsPowerShell(powershell);
		return commandPrompt(process.env.COMSPEC || "cmd.exe");
	}

	return configFor(process.env.SHELL || "/bin/sh");
}

/** Arguments from PI_SHELL_ARGS, if set; the command is appended as the last argument. */
function customArgs(command: string): string[] | undefined {
	const raw = process.env.PI_SHELL_ARGS?.trim();
	if (!raw) return undefined;
	const args = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
	return [...args.map((arg) => arg.replace(/^(["'])(.*)\1$/s, "$2")), command];
}

/** Kill a child process and its descendants. */
function killTree(pid: number): void {
	if (process.platform === "win32") {
		const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
		try {
			const killer = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
			killer.once("error", () => {});
		} catch {
			// Best effort: the child may already be gone.
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
}

function shortPath(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	if (path.startsWith(home + "/") || path.startsWith(home + "\\")) return `~${path.slice(home.length)}`;
	return path;
}

function stripQuotes(value: string): string {
	const trimmed = value.trim();
	const match = /^(["'])([\s\S]*)\1$/.exec(trimmed);
	return match ? match[2]! : trimmed;
}

interface PanelApi {
	lines: () => Line[];
	partial: () => { out: string; err: string };
	/** Monotonic counter that changes whenever the output changes. */
	version: () => number;
	/** Index in `lines` where the last command's output starts. */
	commandStart: () => number;
	/** Increments every time a command finishes, so the panel can paginate its output. */
	commandSeq: () => number;
	isRunning: () => boolean;
	cwd: () => string;
	shellName: string;
	/** Rows of the terminal the panel is drawn in. */
	terminalRows: () => number;
	/** Commands already run, oldest first. */
	history: string[];
	submit: (command: string) => void;
	cancel: () => void;
	close: () => void;
	requestRender: () => void;
}

class ShellPanel implements Focusable {
	private focusedState = false;

	private theme: Theme;
	private api: PanelApi;
	private input: Input;
	private scroll = 0;
	private seenLines: number;
	private seenSeq: number;
	private userScrolled = false;
	private historyIndex: number;
	private cached?: { version: number; width: number; lines: string[] };
	/** Raw line index to its first wrapped display line. */
	private starts: number[] = [];

	constructor(theme: Theme, api: PanelApi) {
		this.theme = theme;
		this.api = api;
		this.historyIndex = api.history.length;
		this.seenLines = api.lines().length;
		this.seenSeq = api.commandSeq();
		this.input = new Input({ prompt: "› " });
		this.input.onSubmit = (value) => {
			this.input.setValue("");
			this.api.submit(value);
			this.scroll = 0;
			this.userScrolled = false;
			this.api.requestRender();
		};
	}

	get focused(): boolean {
		return this.focusedState;
	}

	set focused(value: boolean) {
		this.focusedState = value;
		this.input.focused = value;
	}

	handleInput(data: string): void {
		// Close on the panel's own shortcut, and on Escape so leaving is always one tap.
		if (matchesKey(data, "alt+k") || matchesKey(data, "ctrl+k") || matchesKey(data, "escape")) {
			this.api.close();
			return;
		}

		if (matchesKey(data, "pageUp")) {
			this.scroll += Math.max(1, this.bodyRows() - 2);
			this.userScrolled = true;
			this.api.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.scroll = Math.max(0, this.scroll - Math.max(1, this.bodyRows() - 2));
			this.userScrolled = this.scroll > 0;
			this.api.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+home")) {
			this.scroll = Number.MAX_SAFE_INTEGER;
			this.userScrolled = true;
			this.api.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+end")) {
			this.scroll = 0;
			this.userScrolled = false;
			this.api.requestRender();
			return;
		}

		const history = this.api.history;
		if (matchesKey(data, "up")) {
			if (this.historyIndex > 0) {
				this.historyIndex--;
				this.input.setValue(history[this.historyIndex] ?? "");
			}
			this.api.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			if (this.historyIndex < history.length - 1) {
				this.historyIndex++;
				this.input.setValue(history[this.historyIndex] ?? "");
			} else {
				this.historyIndex = history.length;
				this.input.setValue("");
			}
			this.api.requestRender();
			return;
		}

		if (matchesKey(data, "ctrl+c")) {
			if (this.api.isRunning()) this.api.cancel();
			this.api.requestRender();
			return;
		}

		this.input.handleInput(data);
	}

	invalidate(): void {
		this.input.invalidate();
		this.cached = undefined;
	}

	/** Output rows available between the borders and the input line. */
	private bodyRows(): number {
		const rows = Math.max(10, Math.floor(this.api.terminalRows() * 0.8));
		return Math.max(4, rows - 3);
	}

	private displayLines(width: number): string[] {
		const version = this.api.version();
		if (this.cached && this.cached.version === version && this.cached.width === width) return this.cached.lines;

		const display: string[] = [];
		const starts: number[] = [];
		const wrap = (kind: LineKind, text: string) => {
			const clean = stripTerminalSequences(text).replace(/\t/g, "  ");
			for (const line of wrapTextWithAnsi(clean, Math.max(1, width))) {
				display.push(this.paint(kind, truncateToWidth(line, width)));
			}
		};

		this.api.lines().forEach((line, index) => {
			starts[index] = display.length;
			wrap(line.kind, line.text);
		});
		this.starts = starts;
		const partial = this.api.partial();
		if (partial.out) wrap("out", partial.out);
		if (partial.err) wrap("err", partial.err);

		this.cached = { version, width, lines: display };
		return display;
	}

	private paint(kind: LineKind, text: string): string {
		const theme = this.theme;
		switch (kind) {
			case "cmd":
				return theme.fg("accent", text);
			case "err":
				return theme.fg("error", text);
			case "info":
				return theme.fg("dim", text);
			case "exit":
				return theme.fg("warning", text);
			default:
				return theme.fg("text", text);
		}
	}

	render(width: number): readonly string[] {
		const theme = this.theme;
		const innerWidth = Math.max(20, width - 2);
		const contentWidth = Math.max(1, innerWidth - 2);
		const bodyRows = this.bodyRows();

		const lines = this.displayLines(contentWidth);
		// Like a pager: when a command finishes, show its first lines instead of its last ones,
		// unless the user already scrolled during the run.
		const seq = this.api.commandSeq();
		if (seq !== this.seenSeq) {
			this.seenSeq = seq;
			if (!this.userScrolled) {
				const startDisplay = this.starts[Math.max(0, this.api.commandStart())] ?? 0;
				this.scroll = Math.max(0, lines.length - startDisplay - bodyRows);
			}
		}
		// Keep a scrolled-up viewport anchored while a command keeps printing.
		const newLines = lines.length - this.seenLines;
		if (newLines > 0 && this.scroll > 0) this.scroll += newLines;
		this.seenLines = lines.length;
		const maxScroll = Math.max(0, lines.length - bodyRows);
		this.scroll = Math.min(this.scroll, maxScroll);
		const end = lines.length - this.scroll;
		const start = Math.max(0, end - bodyRows);
		const visible = lines.slice(start, end);

		const pad = (text: string, size: number) => text + " ".repeat(Math.max(0, size - visibleWidth(text)));
		const border = (text: string) => theme.fg("border", text);
		const row = (content: string) => border("│") + ` ${pad(truncateToWidth(content, contentWidth), contentWidth)} ` + border("│");

		const status = this.api.isRunning() ? ` ${theme.fg("warning", "● running")}` : "";
		const scrolled = this.scroll > 0 ? ` ${theme.fg("dim", `↑ ${this.scroll}`)}` : "";
		const title = ` ${theme.fg("accent", "Shell")}${theme.fg("dim", ` · ${this.api.shellName} · ${shortPath(this.api.cwd())}`)}${status}${scrolled} `;
		const titleText = truncateToWidth(title, innerWidth - 2);
		const top = border("╭") + titleText + border("─".repeat(Math.max(0, innerWidth - visibleWidth(titleText)))) + border("╮");

		const output: string[] = [];
		for (let index = 0; index < bodyRows; index++) {
			output.push(row(visible[index] ?? ""));
		}

		const inputLine = this.input.render(contentWidth)[0] ?? "";
		const hintText = " Alt+K close · Enter run · Ctrl+C cancel · PgUp/PgDn scroll ";
		const hint = truncateToWidth(theme.fg("dim", hintText), innerWidth - 2);
		const bottom = border("╰") + hint + border("─".repeat(Math.max(0, innerWidth - visibleWidth(hint)))) + border("╯");

		return [top, ...output, row(inputLine), bottom];
	}
}

export default function (pi: ExtensionAPI) {
	let cwd = process.cwd();
	let previousCwd = cwd;
	let initialized = false;
	let child: ChildProcess | undefined;
	let running = false;
	let open = false;
	let requestRender: (() => void) | undefined;
	const lines: Line[] = [];
	const partial = { out: "", err: "" };
	const history: string[] = [];
	let outputVersion = 0;
	let commandStart = 0;
	let commandSeq = 0;
	let shellConfig: ShellConfig | undefined;

	const getShell = (): ShellConfig => (shellConfig ??= resolveShell());

	const touch = () => {
		outputVersion++;
		requestRender?.();
	};

	const push = (kind: LineKind, text: string) => {
		lines.push({ kind, text });
		if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
		touch();
	};

	const feed = (kind: "out" | "err", chunk: string) => {
		partial[kind] += chunk;
		const parts = partial[kind].split(/\r\n|\n|\r/);
		partial[kind] = parts.pop() ?? "";
		for (const part of parts) push(kind, part);
		touch();
	};

	const flush = () => {
		if (partial.out) push("out", partial.out);
		if (partial.err) push("err", partial.err);
		partial.out = "";
		partial.err = "";
	};

	const changeDirectory = (argument: string) => {
		let target = stripQuotes(argument);
		if (!target) target = homedir();
		if (target === "-") target = previousCwd;
		if (target === "~") target = homedir();
		else if (target.startsWith("~/") || target.startsWith("~\\")) target = join(homedir(), target.slice(2));

		const next = isAbsolute(target) ? target : resolve(cwd, target);
		try {
			if (!statSync(next).isDirectory()) throw new Error("not a directory");
		} catch {
			push("err", `cd: no such directory: ${target}`);
			return;
		}
		previousCwd = cwd;
		cwd = next;
		push("info", `cwd: ${shortPath(cwd)}`);
	};

	const cancel = () => {
		if (!child?.pid) return;
		push("info", "^C");
		killTree(child.pid);
	};

	const run = (command: string) => {
		if (running) {
			push("info", "a command is still running — Ctrl+C cancels it");
			return;
		}

		const shell = getShell();
		const args = customArgs(command) ?? shell.args(command);
		push("cmd", `› ${command}`);
		commandStart = lines.length;
		partial.out = "";
		partial.err = "";
		running = true;
		touch();

		let proc: ChildProcess;
		try {
			proc = spawn(shell.file, args, {
				cwd,
				env: process.env,
				windowsHide: true,
				detached: process.platform !== "win32",
			});
		} catch (error) {
			running = false;
			push("err", error instanceof Error ? error.message : String(error));
			return;
		}
		child = proc;

		proc.stdout?.setEncoding("utf8");
		proc.stderr?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => feed("out", chunk));
		proc.stderr?.on("data", (chunk: string) => feed("err", chunk));

		proc.on("error", (error) => {
			push("err", error.message);
		});
		proc.on("close", (code, signal) => {
			flush();
			running = false;
			child = undefined;
			commandSeq++;
			if (code) push("exit", `(exit ${code})`);
			else if (signal) push("exit", `(${signal})`);
			touch();
		});
	};

	const submit = (value: string) => {
		const command = value.trim();
		if (!command) return;
		if (history[history.length - 1] !== command) history.push(command);

		const lower = command.toLowerCase();
		if (lower === "clear" || lower === "cls") {
			lines.length = 0;
			partial.out = "";
			partial.err = "";
			touch();
			return;
		}
		if (lower === "exit" || lower === "quit") {
			closePanel();
			return;
		}

		const cd = /^cd(?:\s+([\s\S]*))?$/.exec(command);
		if (cd) {
			changeDirectory(cd[1] ?? "");
			return;
		}

		run(command);
	};

	let closePanel = () => {};

	const openShell = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("The shell panel needs the interactive TUI", "warning");
			return;
		}
		if (open) return;

		if (!initialized) {
			initialized = true;
			cwd = ctx.cwd;
			previousCwd = cwd;
		}

		open = true;
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => {
					requestRender = () => tui.requestRender();
					closePanel = () => done();
					return new ShellPanel(theme, {
						lines: () => lines,
						partial: () => partial,
						version: () => outputVersion,
						commandStart: () => commandStart,
						commandSeq: () => commandSeq,
						isRunning: () => running,
						cwd: () => cwd,
						shellName: getShell().name,
						terminalRows: () => tui.terminal.rows,
						history,
						submit,
						cancel,
						close: () => done(),
						requestRender: () => tui.requestRender(),
					});
				},
				{
					overlay: true,
					overlayOptions: () => ({ width: "92%", maxHeight: "80%", anchor: "center", margin: 1 }),
				},
			);
		} finally {
			open = false;
			requestRender = undefined;
			closePanel = () => {};
		}
	};

	pi.registerShortcut("alt+k", {
		description: "Open the shell panel (Ctrl+K is taken by delete-to-line-start)",
		handler: async (ctx) => {
			await openShell(ctx);
		},
	});

	pi.registerCommand("shell", {
		description: "Open the shell panel",
		handler: async (_args, ctx) => {
			await openShell(ctx);
		},
	});

	pi.on("session_shutdown", () => {
		if (child?.pid) killTree(child.pid);
		child = undefined;
		running = false;
	});
}
