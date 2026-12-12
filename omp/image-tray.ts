import { readImageHeaderDimensions } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { signal, UiNode } from "@oh-my-pi/pi-tui";
import { getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { CommentImage } from "./comments";
import { chooseImage, clipboardImages, clipboardText, ImageError, localImages, readImage } from "./image-input";

const PREVIEW_LIMIT = 4096;

interface Thumbnail {
	key: string;
	image: CommentImage;
	blob: () => string | undefined;
	w: number | undefined;
	h: number | undefined;
}

interface TrayOptions {
	writable: () => boolean;
	changed: (images: readonly CommentImage[]) => void;
	paste: (text: string) => void;
}

/** An import belongs to one open editor, never to the next comment in the same sheet. */
export function imageTray({ writable, changed, paste }: TrayOptions) {
	const items = signal<readonly Thumbnail[]>([]);
	const selected = signal<Thumbnail | undefined>(undefined);
	const pending = signal(false);
	const error = signal<string | undefined>(undefined);
	const pathMode = signal(false);
	const owned = new Set<string>();
	let request: AbortController | undefined;
	let serial = 0;

	function register(bytes: Uint8Array, mime: string) {
		const blob = registerBlob(bytes, mime);
		// The SDK shares content addresses with the composer and transcript. Leave existing blobs alone.
		if (getBlob(blob)?.bytes === bytes) owned.add(blob);
		return blob;
	}

	function thumbnail(image: CommentImage): Thumbnail {
		const bytes = Buffer.from(image.data, "base64");
		const size = readImageHeaderDimensions(bytes);
		const blob = signal<string | undefined>(undefined);
		const item = { key: `image-${++serial}`, image, blob, w: size?.width, h: size?.height };
		// Tern cannot draw a larger raster. Only the preview is reduced, never the saved attachment.
		if (size && Math.max(size.width, size.height) > PREVIEW_LIMIT) {
			const scale = PREVIEW_LIMIT / Math.max(size.width, size.height);
			const w = Math.max(1, Math.round(size.width * scale));
			const h = Math.max(1, Math.round(size.height * scale));
			void new Bun.Image(bytes)
				.resize(w, h)
				.jpeg()
				.bytes()
				.then(
					preview => {
						if (items.peek().includes(item)) blob.set(register(preview, "image/jpeg"));
					},
					() => {
						if (items.peek().includes(item)) error.set("Could not preview image");
					},
				);
		} else blob.set(register(bytes, image.mimeType));

		return item;
	}

	function images() {
		return items.peek().map(item => item.image);
	}

	function remove(item: Thumbnail) {
		if (!writable() || !items.peek().includes(item)) return;
		const remaining = items.peek().filter(other => other !== item);
		items.set(remaining);
		const blob = item.blob();
		if (blob && !remaining.some(other => other.blob() === blob) && owned.delete(blob)) releaseBlob(blob);
		selected.set(undefined);
		changed(images());
	}

	function reset(saved: readonly CommentImage[] = []) {
		request?.abort();
		request = undefined;
		pending.set(false);
		pathMode.set(false);
		error.set(undefined);
		selected.set(undefined);
		for (const blob of owned) releaseBlob(blob);
		owned.clear();
		items.set(saved.map(thumbnail));
	}

	async function add(source: "clipboard" | "picker" | { path: string }) {
		if (!writable() || request) return;
		const controller = new AbortController();
		const { signal } = controller;
		request = controller;
		pending.set(true);
		error.set(undefined);
		try {
			let incoming: CommentImage[];
			if (source === "clipboard") {
				incoming = await clipboardImages(signal);
				if (!incoming.length) {
					const text = await clipboardText(signal);
					if (text && !signal.aborted && writable()) paste(text);
					return;
				}
			} else {
				const image = source === "picker" ? await chooseImage(signal) : await readImage(source.path, signal);
				if (!image) return;
				incoming = [image];
			}

			if (signal.aborted || !writable()) return;
			items.set([...items.peek(), ...incoming.map(thumbnail)]);
			selected.set(undefined);
			pathMode.set(false);
			changed(images());
		} catch (cause) {
			if (signal.aborted) return;
			if (cause instanceof ImageError && cause.code === "no-picker") pathMode.set(true);
			else error.set(cause instanceof Error ? cause.message : "Could not add image");
		} finally {
			if (request === controller) {
				request = undefined;
				pending.set(false);
			}
		}
	}

	function showPath(show: boolean) {
		if (pending()) return;
		selected.set(undefined);
		error.set(undefined);
		pathMode.set(show);
	}

	function key(id: string): boolean {
		if (id === "ctrl+o") {
			showPath(true);
			return true;
		}

		if (localImages && (id === "ctrl+v" || id === "super+v" || id === "ctrl+shift+v")) {
			void add("clipboard");
			return true;
		}

		const all = items.peek();
		const current = selected.peek();
		if ((id === "tab" || id === "shift+tab") && all.length) {
			const index = current ? all.indexOf(current) : -1;
			const next = id === "tab" ? index + 1 : index < 0 ? all.length - 1 : index - 1;
			selected.set(all[next]);
			return true;
		}

		if (current && (id === "delete" || id === "backspace")) {
			remove(current);
			return true;
		}

		selected.set(undefined);
		return false;
	}

	function picture(item: Thumbnail, index: number) {
		const active = () => selected() === item;
		const label = `Image ${index + 1}`;
		const button = new UiNode("button", {
			role: "stencil-highlighter.remove-image",
			size: "sm",
			icon: "x",
			on: active,
			title: "Remove image",
			aria: `Remove image ${index + 1}`,
			actions: { click: "remove" },
			onAction: () => remove(item),
		});

		return new UiNode("image", {
			key: item.key,
			role: () => (active() ? "stencil-highlighter.selected-image" : "stencil-highlighter.thumbnail"),
			blob: item.blob,
			w: item.w,
			h: item.h,
			alt: () => (active() ? `[${label}]` : label),
			// A native max height clips the frame in terminal-line units, independently of UI zoom.
			term: { max: { w: "11ch", h: "3lines" } },
			children: new UiNode("row", { justify: "end", children: button }),
		});
	}

	const row = new UiNode("row", {
		role: "stencil-highlighter.images",
		gap: "sm",
		align: "center",
		children: () => items().map(picture),
	});

	return {
		images,
		reset,
		key,
		pending,
		pathMode,
		showPath,
		error,
		row: () => (items().length ? row : undefined),
		open: () => (localImages ? void add("picker") : showPath(true)),
		load: (path: string) => add({ path }),
	};
}
