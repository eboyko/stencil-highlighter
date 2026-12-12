import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import {
	isClipboardTerminalLocal,
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import type { CommentImage } from "./comments";

/** The OMP limit for one input image. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Larger canvases take hundreds of megabytes to decode and exceed what vision models accept. */
const MAX_PIXELS = 50_000_000;
const MAX_SIDE = 16384;
const MIME_TYPES: Partial<Record<Bun.Image.Format, string>> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};
const EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** The clipboard and the pickers belong to this computer: over SSH they are another person's or none at all. */
const DISPLAY = process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
/** True when this process can read the user's clipboard and show a file picker to them. */
export const localImages = DISPLAY && isClipboardTerminalLocal() && !process.env.TERMUX_VERSION;
/** Activating the script process brings its dialog in front of the terminal without an Automation permission. */
const MAC_PICKER = [
	"-e",
	"tell me to activate",
	"-e",
	'POSIX path of (choose file with prompt "Choose an image" of type {"public.png", "public.jpeg", "com.compuserve.gif", "org.webmproject.webp"})',
];
const KDIALOG_PICKER = [
	"--title",
	"Choose an image",
	"--getopenfilename",
	".",
	"image/png image/jpeg image/gif image/webp",
];
/** GTK matches file name patterns case-sensitively. */
const ZENITY_PICKER = [
	"--file-selection",
	"--title=Choose an image",
	"--file-filter=Images | *.png *.PNG *.jpg *.JPG *.jpeg *.JPEG *.gif *.GIF *.webp *.WEBP",
];
const WINDOWS_PICKER = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
$dialog = New-Object System.Windows.Forms.OpenFileDialog -Property @{ Title = 'Choose an image'; Filter = 'Images|*.png;*.jpg;*.jpeg;*.gif;*.webp' }
if ($dialog.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($dialog.FileName) }`;

const MESSAGES = {
	unavailable: "The clipboard and the file picker are unavailable in a remote or headless session",
	"no-picker": "No file picker is installed. Install zenity or kdialog",
	"picker-failed": "The file picker failed",
	unreadable: "The image file cannot be read",
	"too-large": "The image is larger than 20 MB",
	"unsupported-format": "Only PNG, JPEG, GIF and WebP images are supported",
	"too-many-pixels": "The image is larger than 16,384 pixels per side or 50 megapixels",
	"invalid-image": "The image is damaged or incomplete",
} as const;

export type ImageErrorCode = keyof typeof MESSAGES;

/** A rejected image; `code` tells the reasons apart. Cancelling a picker is no error. */
export class ImageError extends Error {
	constructor(readonly code: ImageErrorCode) {
		super(MESSAGES[code]);
	}
}

/** KDE gets its own dialog; elsewhere zenity, whichever is installed otherwise. */
function linuxPicker(): string[] {
	const zenity = Bun.which("zenity");
	const kdialog = Bun.which("kdialog");
	const kde = process.env.XDG_CURRENT_DESKTOP?.includes("KDE") === true;
	if (kdialog && (kde || !zenity)) return [kdialog, ...KDIALOG_PICKER];
	if (zenity) return [zenity, ...ZENITY_PICKER];
	throw new ImageError("no-picker");
}

function pickerCommand(): string[] {
	if (process.platform === "darwin") return ["osascript", ...MAC_PICKER];
	if (process.platform !== "win32") return linuxPicker();
	const script = Buffer.from(WINDOWS_PICKER, "utf16le").toString("base64");
	return ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", script];
}

/**
 * Whether a JPEG stream reaches its end marker. The decoder pads a truncated scan instead of failing,
 * while providers reject such a file. Entropy-coded data is skipped by its byte-stuffing rules, so an end
 * marker inside an embedded thumbnail does not count, and data appended after the end still passes.
 */
function jpegComplete(bytes: Uint8Array): boolean {
	let offset = 2;
	while (offset < bytes.length) {
		if (bytes[offset] !== 0xff) return false;
		let marker = offset + 1;
		while (bytes[marker] === 0xff) marker++;
		if (marker >= bytes.length) return false;
		const code = bytes[marker];
		if (code === 0xd9) return true;
		offset = marker + 1;
		if (code === 0x01 || (code >= 0xd0 && code <= 0xd7)) continue;
		if (code === 0xd8 || offset + 1 >= bytes.length) return false;
		const length = (bytes[offset] << 8) | bytes[offset + 1];
		offset += length;
		if (length < 2 || offset > bytes.length) return false;
		if (code !== 0xda) continue;

		// Scan data: 0xFF is stuffed as FF00, restart markers stand alone, any other marker ends the scan.
		while (true) {
			const next = bytes.indexOf(0xff, offset);
			if (next === -1) return false;
			let scan = next + 1;
			while (bytes[scan] === 0xff) scan++;
			if (scan >= bytes.length) return false;
			const stuffed = bytes[scan] === 0x00 || (bytes[scan] >= 0xd0 && bytes[scan] <= 0xd7);
			if (!stuffed) {
				offset = next;
				break;
			}

			offset = scan + 1;
		}
	}

	return false;
}

/** The image's MIME type, read from its content; the file name may lie. */
async function decodedType(bytes: Uint8Array): Promise<string> {
	const { format, width, height } = await new Bun.Image(bytes).metadata();
	const mimeType = MIME_TYPES[format];
	if (!mimeType) throw new ImageError("unsupported-format");
	if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) throw new ImageError("too-many-pixels");
	if (format === "jpeg" && !jpegComplete(bytes)) throw new ImageError("invalid-image");
	// Only a full decode finds damage past the header; the one-pixel output keeps it from allocating a copy.
	await new Bun.Image(bytes).resize(1, 1).png().bytes();
	return mimeType;
}

function decodeErrorCode(error: unknown): ImageErrorCode {
	const code = error instanceof Error && "code" in error ? error.code : undefined;
	if (code === "ERR_IMAGE_UNKNOWN_FORMAT" || code === "ERR_IMAGE_FORMAT_UNSUPPORTED") return "unsupported-format";
	return code === "ERR_IMAGE_TOO_MANY_PIXELS" ? "too-many-pixels" : "invalid-image";
}

async function decodeImage(bytes: Uint8Array, signal: AbortSignal): Promise<CommentImage> {
	if (bytes.byteLength > MAX_IMAGE_BYTES) throw new ImageError("too-large");
	let mimeType: string;
	try {
		mimeType = await decodedType(bytes);
	} catch (error) {
		throw error instanceof ImageError ? error : new ImageError(decodeErrorCode(error));
	}

	signal.throwIfAborted();
	return { mimeType, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") };
}

async function readBounded(path: string, signal: AbortSignal): Promise<Uint8Array> {
	// Non-blocking: opening a FIFO for reading would otherwise wait for a writer.
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile()) throw new ImageError("unreadable");
		if (info.size > MAX_IMAGE_BYTES) throw new ImageError("too-large");
		return await file.readFile({ signal });
	} finally {
		await file.close();
	}
}

/** Read an image file the user named. Rejects with `ImageError`, or with the signal's reason once aborted. */
export async function readImage(path: string, signal: AbortSignal): Promise<CommentImage> {
	signal.throwIfAborted();
	let bytes: Uint8Array;
	try {
		bytes = await readBounded(path, signal);
	} catch (error) {
		signal.throwIfAborted();
		throw error instanceof ImageError ? error : new ImageError("unreadable");
	}

	return decodeImage(bytes, signal);
}

/** Show the native file picker; undefined when the user cancels it. */
export async function chooseImage(signal: AbortSignal): Promise<CommentImage | undefined> {
	if (!localImages) throw new ImageError("unavailable");
	const picker = Bun.spawn(pickerCommand(), { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal });
	const [output, errors, status] = await Promise.all([
		new Response(picker.stdout).text(),
		new Response(picker.stderr).text(),
		picker.exited,
	]);

	signal.throwIfAborted();
	const path = output.replace(/\r?\n$/, "");
	if (status === 0) return path ? readImage(path, signal) : undefined;
	// The pickers exit with 1 on cancel; osascript also fails with 1 and tells cancel apart by error -128.
	const cancelled = status === 1 && (process.platform !== "darwin" || errors.includes("(-128)"));
	if (cancelled) return undefined;
	throw new ImageError("picker-failed");
}

/**
 * The images on the clipboard; none when it holds no image. Image files copied in Finder come first,
 * since their bytes are what the user copied, then a bitmap.
 */
export async function clipboardImages(signal: AbortSignal): Promise<CommentImage[]> {
	if (!localImages) throw new ImageError("unavailable");
	const files = await readMacFileUrlsFromClipboard();
	signal.throwIfAborted();
	const paths = files.filter(path => EXTENSIONS.has(extname(path).toLowerCase()));
	const images: CommentImage[] = [];
	for (const path of paths) images.push(await readImage(path, signal));
	if (images.length > 0) return images;

	const image = await readImageFromClipboard();
	signal.throwIfAborted();
	return image ? [await decodeImage(image.data, signal)] : [];
}

/** The clipboard's text; empty when it holds none or cannot be read. */
export async function clipboardText(signal: AbortSignal): Promise<string> {
	if (!localImages) throw new ImageError("unavailable");
	const text = await readTextFromClipboard();
	signal.throwIfAborted();
	return text;
}
