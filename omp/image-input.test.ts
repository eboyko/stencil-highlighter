import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./fixtures/profile";
import { ImageError, type ImageErrorCode, readImage } from "./image-input";

const directory = mkdtempSync(join(tmpdir(), "stencil-highlighter-image-"));
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const png = await new Bun.Image(gif).resize(64, 64).png().bytes();
const jpeg = await new Bun.Image(png).jpeg().bytes();
const webp = await new Bun.Image(png).webp().bytes();

let files = 0;

function file(bytes: Uint8Array, name = `image-${++files}.png`): string {
	const path = join(directory, name);
	writeFileSync(path, bytes);
	return path;
}

/** A PNG whose header declares `width`, with a valid header checksum so only the size is wrong. */
function widePng(width: number): Uint8Array {
	const bytes = Buffer.from(png);
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(Bun.hash.crc32(bytes.subarray(12, 29)), 29);
	return bytes;
}

async function failure(path: string): Promise<ImageErrorCode | undefined> {
	try {
		await readImage(path, new AbortController().signal);
	} catch (error) {
		if (error instanceof ImageError) return error.code;
		throw error;
	}

	return undefined;
}

afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("readImage", () => {
	test("names each supported format by its content, not by the file name", async () => {
		const signal = new AbortController().signal;
		for (const [bytes, mimeType] of [
			[png, "image/png"],
			[jpeg, "image/jpeg"],
			[gif, "image/gif"],
			[webp, "image/webp"],
		] as const) {
			const image = await readImage(file(bytes, `image-${++files}.gif`), signal);
			expect(image.mimeType).toBe(mimeType);
			expect(Buffer.from(image.data, "base64").equals(bytes)).toBe(true);
		}
	});

	test("rejects content that is no supported image", async () => {
		expect(await failure(file(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")))).toBe(
			"unsupported-format",
		);
	});

	test("rejects damage the header does not show", async () => {
		expect(await failure(file(png.subarray(0, png.length >> 1)))).toBe("invalid-image");
		// The decoder pads a JPEG without its end marker, which providers reject.
		expect(await failure(file(jpeg.subarray(0, jpeg.length - 2)))).toBe("invalid-image");
	});

	test("rejects a canvas beyond the bounds before decoding it", async () => {
		expect(await failure(file(widePng(16385)))).toBe("too-many-pixels");
	});

	test("rejects a file above the size limit without reading it", async () => {
		const path = join(directory, "large.png");
		writeFileSync(path, png);
		truncateSync(path, 20 * 1024 * 1024 + 1);
		expect(await failure(path)).toBe("too-large");
	});

	test("rejects a missing path and a directory as unreadable", async () => {
		const folder = join(directory, "folder.png");
		mkdirSync(folder);
		expect(await failure(join(directory, "missing.png"))).toBe("unreadable");
		expect(await failure(folder)).toBe("unreadable");
	});

	test("an aborted read rejects with the abort reason, not as a rejected image", async () => {
		const controller = new AbortController();
		const reason = new Error("closed");
		controller.abort(reason);
		await expect(readImage(file(png), controller.signal)).rejects.toBe(reason);
	});
});
