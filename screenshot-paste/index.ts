/**
 * screenshot-paste
 *
 * Paste screen captures (or any clipboard image) directly into Pi.
 *
 * Trigger: Ctrl+V or Alt+V (Pi's "paste image" bindings).
 *  - Reads the OS clipboard (native helper, PowerShell fallback on Windows).
 *  - If it holds an image, stores it in memory and inserts `[[image N]]`.
 *  - On submit, the `input` hook turns the placeholders back into image
 *    attachments and strips them from the prompt text.
 *  - If the clipboard has no image, clipboard text is pasted instead.
 *
 * Diagnostics are written to `~/.pi/agent/screenshot-paste.log`.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings, getNativeClipboard } from "@earendil-works/pi-tui";

const LOG_FILE = join(homedir(), ".pi", "agent", "screenshot-paste.log");
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MARKER_SOURCE = "\\[\\[image (\\d+)\\]\\]";
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|webp|gif)$/i;

function log(...parts: unknown[]): void {
  try {
    const line = parts
      .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
      .join(" ");
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Never let logging break the extension.
  }
}

type ClipImage = { data: string; mimeType: string };

/** Detect an image MIME type from its magic bytes. */
function detectMimeType(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

/** Read an image from the Windows clipboard with PowerShell (fallback path). */
function readWindowsClipboardViaPowerShell(): ClipImage | null {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "Add-Type -AssemblyName System.Drawing | Out-Null",
    "$img = [System.Windows.Forms.Clipboard]::GetImage()",
    "if ($img -eq $null) { exit 2 }",
    "$ms = New-Object System.IO.MemoryStream",
    "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
    "[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))",
  ].join("; ");

  try {
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { timeout: 8000, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    log("powershell clipboard status:", result.status);
    if (result.status !== 0) return null;
    const data = (result.stdout ?? "").trim();
    if (!data) return null;
    return { data, mimeType: "image/png" };
  } catch (error) {
    log("powershell clipboard error:", String(error));
    return null;
  }
}

/** Read an image from the system clipboard, or null when there is none. */
async function readClipboardImage(): Promise<ClipImage | null> {
  try {
    const clipboard = getNativeClipboard();
    log("native clipboard:", clipboard ? "present" : "missing");
    if (clipboard?.getImage) {
      const bytes = await clipboard.getImage();
      log("native getImage bytes:", bytes ? bytes.length : bytes);
      if (bytes && bytes.length > 0) {
        if (bytes.length > MAX_IMAGE_BYTES) return null;
        const mimeType = detectMimeType(bytes);
        if (mimeType) {
          return { data: Buffer.from(bytes).toString("base64"), mimeType };
        }
      }
    }
  } catch (error) {
    log("native clipboard error:", String(error));
  }

  if (process.platform === "win32") {
    return readWindowsClipboardViaPowerShell();
  }
  return null;
}

/** Read plain text from the clipboard, used when there is no image. */
async function readClipboardText(): Promise<string | null> {
  try {
    const text = await getNativeClipboard()?.getText?.();
    return text ?? null;
  } catch {
    return null;
  }
}

/** Load an image file from an absolute path (fallback for pasted paths). */
function readImageFile(filePath: string): ClipImage | null {
  try {
    if (!existsSync(filePath)) return null;
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_BYTES) return null;
    const bytes = readFileSync(filePath);
    const mimeType = detectMimeType(bytes);
    if (!mimeType) return null;
    return { data: bytes.toString("base64"), mimeType };
  } catch {
    return null;
  }
}

/** Find absolute image paths inside arbitrary text (quoted or unquoted). */
function findImagePaths(text: string): Array<{ path: string; start: number; end: number }> {
  const matches: Array<{ path: string; start: number; end: number }> = [];

  const quoted = /(["'])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)[^"']+?)\1/g;
  for (const match of text.matchAll(quoted)) {
    const candidate = match[2] ?? "";
    if (IMAGE_EXTENSIONS.test(candidate)) {
      const start = match.index ?? 0;
      matches.push({ path: candidate, start, end: start + match[0].length });
    }
  }

  const unquoted = /(?:^|[\s(])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)[^\s"']+)/g;
  for (const match of text.matchAll(unquoted)) {
    const candidate = match[1] ?? "";
    if (!IMAGE_EXTENSIONS.test(candidate)) continue;
    const offset = match[0].indexOf(candidate);
    const start = (match.index ?? 0) + offset;
    const end = start + candidate.length;
    if (matches.some((m) => start >= m.start && start < m.end)) continue;
    matches.push({ path: candidate, start, end });
  }

  return matches.sort((a, b) => a.start - b.start);
}

/** True when raw terminal data is one of Pi's "paste image" keybindings. */
function isPasteKey(data: string): boolean {
  if (data === "\x16" || data === "\x1bv" || data === "\x1bV") return true;
  try {
    return getKeybindings().matches(data, "app.clipboard.pasteImage");
  } catch {
    return false;
  }
}

export default function screenshotPaste(pi: ExtensionAPI): void {
  log("=== module loaded ===");

  const pending = new Map<number, ClipImage>();
  let nextId = 1;
  let unsubscribe: (() => void) | undefined;

  const storeClipboard = async (ctx: any): Promise<void> => {
    try {
      const image = await readClipboardImage();
      log("clipboard image:", image ? `${image.mimeType} b64=${image.data.length}` : "none");
      if (image) {
        const id = nextId++;
        pending.set(id, image);
        ctx.ui.pasteToEditor(`[[image ${id}]]`);
        log("inserted marker", id);

        // Warn early when the active model cannot receive images; otherwise the
        // provider silently replaces the image with an "omitted" placeholder.
        const model = (ctx as any).model;
        if (model && Array.isArray(model.input) && !model.input.includes("image")) {
          ctx.ui.notify(
            `screenshot-paste: ${model.provider}/${model.id} does not support images. Switch to a vision model (Ctrl+L) to actually use the screenshot.`,
            "warning",
          );
        }
        return;
      }

      const text = await readClipboardText();
      log("clipboard text len:", text ? text.length : 0);
      if (text) {
        ctx.ui.pasteToEditor(text);
        return;
      }

      ctx.ui.notify("screenshot-paste: clipboard has no image or text", "warning");
    } catch (error) {
      log("storeClipboard error:", String(error));
      ctx.ui.notify(`screenshot-paste: ${String(error)}`, "error");
    }
  };

  pi.on("session_start", (_event, ctx) => {
    pending.clear();
    nextId = 1;
    log("session_start hasUI=", String(ctx.hasUI), "mode=", String((ctx as any).mode));

    unsubscribe?.();
    unsubscribe = undefined;
    if (!ctx.hasUI) return;

    unsubscribe = ctx.ui.onTerminalInput((data: string) => {
      if (!isPasteKey(data)) return undefined;
      log("paste key matched hex=", Buffer.from(data, "utf8").toString("hex"));
      void storeClipboard(ctx);
      return { consume: true };
    });
    log("terminal input listener installed");
  });

  pi.on("session_shutdown", (_event, ctx) => {
    log("session_shutdown");
    unsubscribe?.();
    unsubscribe = undefined;
    pending.clear();
    nextId = 1;
  });

  pi.on("input", async (event) => {
    if (event.source === "extension") return { action: "continue" as const };

    const marker = new RegExp(MARKER_SOURCE, "g");
    const attachments: Array<{ type: "image"; data: string; mimeType: string }> = [];
    const usedIds: number[] = [];

    for (const match of event.text.matchAll(marker)) {
      const id = Number(match[1]);
      const image = pending.get(id);
      if (!image) continue;
      attachments.push({ type: "image", data: image.data, mimeType: image.mimeType });
      usedIds.push(id);
    }

    let text = event.text.replace(new RegExp(MARKER_SOURCE, "g"), "");

    for (const found of findImagePaths(text)) {
      const image = readImageFile(found.path);
      if (!image) continue;
      attachments.push({ type: "image", data: image.data, mimeType: image.mimeType });
      text = text.slice(0, found.start) + text.slice(found.end);
    }

    if (attachments.length === 0) {
      if (marker.test(event.text)) log("input had marker but no stored image:", event.text);
      return { action: "continue" as const };
    }

    for (const id of usedIds) pending.delete(id);
    log("input transform images=", String(attachments.length), "text=", JSON.stringify(event.text));

    const cleaned = text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

    return {
      action: "transform" as const,
      text: cleaned.length > 0 ? cleaned : "(screenshot)",
      images: [...(event.images ?? []), ...attachments],
    };
  });
}
