import { stripVTControlCharacters } from "node:util";
import { formatTooltipKey } from "@oh-my-pi/pi-coding-agent";
import type { JSX, KeyEvent, TextEdit, UiKind } from "@oh-my-pi/pi-tui";
import { batch, computed, createRoot, nativeRendering, signal, UiNode } from "@oh-my-pi/pi-tui";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import {
	BatchCleanupError,
	type BatchMessage,
	type ChatTitles,
	type CommentImage,
	type CommentStore,
	chatName,
	lineRange,
	type Note,
	revision,
	sendBatch,
	sourceLabel,
} from "./comments";
import { localImages } from "./image-input";
import { imageTray } from "./image-tray";
import { quoteContext } from "./quote-context";

const EMPTY = "No comments yet. Make a selection and press Alt+C";
const listActions = { click: "select", dblclick: "activate" };

export interface CommentDraft {
	text: string;
	images: readonly CommentImage[];
}

interface FieldOptions {
	detail?: boolean;
	writable: () => boolean;
	changed?: (text: string, images?: readonly CommentImage[]) => void;
}

let nextSheet = 0;

function node<K extends UiKind>(
	kind: K,
	props: JSX.IntrinsicElements[K] & Readonly<Record<string, unknown>>,
): UiNode<K> {
	return new UiNode(kind, props);
}

/** The native surface takes literal text. Only the display copy going to terminal rows loses escapes. */
function display(value: string): string {
	return nativeRendering()
		? value
		: stripVTControlCharacters(value)
				.replace(/\r\n?/g, "\n")
				.replace(/(?![\t\n])\p{Cc}/gu, "");
}

/** A plain multiline editor, independent of the message composer. Edits and cursor offsets are UTF-16. */
function textField(options: FieldOptions, tray?: { pending(): boolean; open(): void }) {
	const line = signal({ text: "", cursor: 0 });
	const undo: { from: number; to: number; text: string; cursor: number }[] = [];
	let wordEnd = -1;
	const { writable } = options;
	const apply = (edit: TextEdit) => {
		const before = line.peek();
		if (!writable() || edit.len !== before.text.length) return;
		if (edit.from < 0 || edit.to < edit.from || edit.to > edit.len) return;
		const text =
			edit.from === edit.to && !edit.text
				? before.text
				: before.text.slice(0, edit.from) + edit.text + before.text.slice(edit.to);
		const cursor = Math.max(0, Math.min(edit.cursor, text.length));
		if (text !== before.text) {
			const word = edit.from === edit.to && cursor === edit.from + edit.text.length && /^\S$/u.test(edit.text);
			const previous = undo.at(-1);
			if (word && wordEnd === edit.from && previous) previous.to = cursor;
			else
				undo.push({
					from: edit.from,
					to: edit.from + edit.text.length,
					text: before.text.slice(edit.from, edit.to),
					cursor: before.cursor,
				});
			wordEnd = word ? cursor : -1;
			options.changed?.(text);
		} else wordEnd = -1;
		line.set({ text, cursor });
	};
	const editor = node("editor", {
		key: tray ? "input" : "image-path",
		role: tray && localImages ? "stencil-highlighter.local-comment" : undefined,
		buttons: tray
			? () => [
					{
						act: "attach",
						text: "\u{1f4ce}\ufe0e",
						title: "Add image",
						variant: "quiet",
						busy: tray.pending(),
					},
				]
			: undefined,
		onAction: act => {
			if (act === "attach" && writable()) tray?.open();
		},
		// Keep UTF-16 offsets intact: native edits and terminal widget edits both index the stored draft.
		// A control glyph neutralizes every terminal escape without changing adjacent editable text.
		text: () => (nativeRendering() ? line().text : line().text.replace(/(?![\t\n])\p{Cc}/gu, "�")),
		cursor: () => line().cursor,
		placeholder: tray ? "Comment…" : "Image path…",
		aria: tray ? "Comment" : "Image path",
		sendable: false,
		readonly: () => !writable(),
		min: options.detail ? { h: "3lines" } : undefined,
		maxLines: options.detail ? 8 : undefined,
		onEdit: apply,
		onUndo: () => {
			if (!writable()) return;
			const edit = undo.pop();
			if (!edit) return;
			const before = line.peek().text;
			const text = before.slice(0, edit.from) + edit.text + before.slice(edit.to);
			wordEnd = -1;
			line.set({ text, cursor: edit.cursor });
			options.changed?.(text);
		},
	});
	// custom() focuses the screen, not necessarily its editor. Forward raw input through the very
	// same SDK widget as a directly focused field (motions, selection, undo, kill ring and paste).
	// Only key and paste are forwarded; neither requests pointer focus.
	const cx = widgetContext([editor], { pageRows: 8, focus: () => {} });
	return {
		editor,
		text: () => line.peek().text,
		key: (key: KeyEvent) => widgetFor(editor)?.key?.(editor, key, cx) ?? false,
		paste: (text: string) => widgetFor(editor)?.paste?.(editor, { text }, cx) ?? false,
		reset(text: string) {
			undo.length = 0;
			wordEnd = -1;
			if (editor.fieldSelection) editor.fieldSelection.anchor = null;
			line.set({ text, cursor: text.length });
		},
	};
}

function commentField(options: FieldOptions) {
	const tray = imageTray({
		writable: options.writable,
		changed: images => options.changed?.(field.text(), images),
		paste: text => field.paste(text),
	});

	const field = textField(options, tray);
	const path = textField({ writable: () => options.writable() && !tray.pending() });
	const editor = node("col", {
		role: "omp.field",
		children: [
			() => (tray.pathMode() ? path.editor : field.editor),
			tray.row,
			() => {
				const error = tray.error();
				return error && node("text", { text: display(error), tone: "error", wrap: "word" });
			},
		],
	});

	return {
		editor,
		text: field.text,
		images: tray.images,
		pending: tray.pending,
		key: field.key,
		paste: (text: string) => (tray.pathMode() ? path : field).paste(text),
		handleImageKey(key: KeyEvent) {
			if (!tray.pathMode()) return tray.key(key.id);
			if (key.id === "escape") tray.showPath(false);
			else if (key.id === "enter") {
				const value = path.text();
				if (value.trim())
					void tray.load(value).then(() => {
						if (!tray.pathMode()) path.reset("");
					});
				else tray.showPath(false);
			} else path.key(key);

			return true;
		},
		reset(text = "", images?: readonly CommentImage[]) {
			tray.reset(images);
			field.reset(text);
			path.reset("");
		},
	};
}

export function commentInput(done: (draft: CommentDraft | undefined) => void, abort?: AbortSignal): UiNode {
	return createRoot(dispose => {
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			abort?.removeEventListener("abort", close);
			field.reset();
			dispose();
		};
		const field = commentField({ writable: () => !closed });
		const root = node("overlay", {
			key: "stencil-highlighter-comment-input",
			role: "stencil-highlighter.comment-input",
			anchor: "center",
			size: "md",
			modal: true,
			children: field.editor,
			onKey: key => {
				if (closed || key.kind === "release" || field.handleImageKey(key)) return true;
				if (key.id === "escape" || (key.id === "enter" && key.raw !== "\n")) {
					if (key.id === "enter" && field.pending()) return true;
					const value = key.id === "escape" ? undefined : { text: field.text(), images: field.images() };
					try {
						done(value);
					} finally {
						close();
					}
				} else if (key.id === "shift+enter" || key.raw === "\n") field.paste("\n");
				else field.key(key);
				return true;
			},
			onPaste: paste => field.paste(paste.text),
		});
		root.onDispose(close);
		if (abort?.aborted) close();
		else abort?.addEventListener("abort", close, { once: true });
		return root;
	});
}

function fileName(path: string): string {
	return path.slice(path.search(/[^/\\]*$/));
}

function compactSource(note: Note, titles: ChatTitles): string {
	const { source } = note.capture;
	if (source.kind === "terminal") return "Terminal";
	if (source.kind === "chat") return chatName(note.capture, titles) || "Chat";
	return fileName(source.path) + (source.kind === "file" ? lineRange(source.lines) : "");
}

/** A git capture names a local file, so it joins that file's group. */
function sourceGroup({ capture: { source } }: Note): string {
	if (source.kind === "git") return JSON.stringify(["file", "", source.path]);
	if (source.kind === "file") return JSON.stringify(["file", source.host ?? "", source.path]);
	return source.kind;
}

function sourceGroups(notes: readonly Note[]) {
	const groups = new Map<string, { id: string; label: string; count: number; icon: string; path?: string }>();
	const labels = new Set<string>();
	const duplicates = new Set<string>();
	for (const note of notes) {
		const id = sourceGroup(note);
		const existing = groups.get(id);
		if (existing) {
			existing.count++;
			continue;
		}
		const { source } = note.capture;
		let label: string;
		if (source.kind === "file" || source.kind === "git") {
			const host = source.kind === "file" && source.host;
			label = fileName(source.path) + (host ? ` · ${host}` : "");
			groups.set(id, { id, label, icon: "file", count: 1, path: source.path });
		} else {
			const terminal = source.kind === "terminal";
			label = terminal ? "Terminal" : "Chat";
			groups.set(id, { id, label, icon: terminal ? "terminal" : "message", count: 1 });
		}
		if (labels.has(label)) duplicates.add(label);
		labels.add(label);
	}
	for (const group of groups.values()) {
		if (group.path && duplicates.has(group.label))
			group.label += ` · ${group.path.split(/[/\\]/).slice(0, -1).join("/")}`;
	}
	return [{ id: "all", label: "All sources", icon: "files", count: notes.length }, ...groups.values()];
}

interface CollectionOptions {
	store: CommentStore;
	session: string;
	send: (message: BatchMessage) => Promise<void>;
	changed: () => void;
	done: () => void;
	cwd: string;
	titles: ChatTitles;
}

export interface CollectionView {
	root: UiNode;
	/** Mounted beside the dock button so the native reconciler hoists it below the sheet. */
	backdrop: UiNode;
	refreshTitles(): void;
	dispose(): void;
}

export function collectionView(options: CollectionOptions): CollectionView {
	return createRoot(dispose => buildCollection(options, dispose));
}

function buildCollection(
	{ store, session, send, changed, done, cwd, titles }: CollectionOptions,
	retire: () => void,
): CollectionView {
	const key = `stencil-highlighter-comments-${++nextSheet}`;
	const notes = signal(store.list(session));
	const scope = signal("all");
	const sources = computed(() => sourceGroups(notes()));
	const visible = computed(() =>
		scope() === "all" ? notes() : notes().filter(note => sourceGroup(note) === scope()),
	);
	const selected = signal<string | undefined>(notes.peek()[0]?.id);
	const current = computed(() => visible().find(note => note.id === selected()));
	const editing = signal(false);
	const sending = signal(false);
	const error = signal<string | undefined>(undefined);
	const titleRevision = signal(0);
	let disposed = false;
	let blank = false;
	let imageCount = 0;
	const field = commentField({
		detail: true,
		writable: () => !disposed && editing() && !sending(),
		changed: (text, images) => {
			const id = selected.peek();
			if (!id) return;
			if (images) imageCount = images.length;
			// Defer deletion until navigation so a replacement can still be typed.
			const empty = !text.trim() && !imageCount;
			if (!empty) store.update(session, id, text, images ?? (blank ? [] : undefined));
			blank = empty;
			error.set(undefined);
		},
	});

	function flush() {
		const id = selected.peek();
		if (blank && id) {
			store.update(session, id, field.text(), []);
			changed();
		}

		blank = false;
		field.reset();
	}

	function load(note: Note) {
		imageCount = note.imageCount;
		field.reset(note.comment, imageCount ? store.images(session, note.id) : []);
	}
	function reload(preferred = selected.peek()) {
		batch(() => {
			notes.set(store.list(session));
			if (!sources().some(source => source.id === scope.peek())) scope.set("all");
			selected.set(visible().some(note => note.id === preferred) ? preferred : visible()[0]?.id);
			const note = current();
			if (!note) editing.set(false);
			else if (editing()) load(note);
		});
		changed();
	}
	function move(delta: number) {
		const items = visible();
		const index = items.findIndex(note => note.id === selected.peek());
		const next = items[(index + delta + items.length) % items.length];
		if (next && next.id !== selected.peek()) {
			flush();
			reload(next.id);
		}
	}
	function edit(id = selected.peek()) {
		if (disposed || sending() || editing()) return;
		const note = visible().find(note => note.id === id);
		if (!note) return;
		batch(() => {
			selected.set(note.id);
			load(note);
			editing.set(true);
		});
	}
	function filter(item: string) {
		if (disposed || sending() || editing() || !/^source-\d+$/.test(item)) return;
		const source = sources()[Number(item.slice(7))];
		if (source) {
			scope.set(source.id);
			reload();
		}
	}
	function back() {
		flush();
		editing.set(false);
		reload();
	}
	function remove() {
		const note = current();
		if (!note) return;
		const items = visible();
		const index = items.indexOf(note);
		const neighbour = items[index + 1] ?? items[index - 1];
		store.delete(session, note.id);
		field.reset();
		blank = false;
		editing.set(false);
		reload(neighbour?.id);
	}
	async function submit() {
		if (disposed || sending() || editing() || !notes().length) return;
		sending.set(true);
		error.set(undefined);
		try {
			await sendBatch(store, session, send, cwd, titles);
			changed();
			if (!disposed) done();
		} catch (cause) {
			if (!disposed) {
				const reason = cause instanceof Error ? cause.message : String(cause);
				error.set(cause instanceof BatchCleanupError ? reason : `Not sent: ${reason}`);
				reload();
			}
		} finally {
			if (!disposed) sending.set(false);
		}
	}
	function action(act: string) {
		if (disposed || sending()) return;
		switch (act) {
			case "close":
				if (editing()) back();
				else done();
				break;
			case "comments.edit":
				edit();
				break;
			case "comments.back":
				if (editing()) back();
				break;
			case "comments.delete":
				remove();
				break;
			case "comments.send":
				void submit();
				break;
		}
	}
	function onKey(key: KeyEvent): boolean {
		if (disposed || sending() || key.kind === "release") return true;
		if (editing() && field.handleImageKey(key)) return true;
		switch (key.id) {
			case "escape":
				action("close");
				break;
			case "ctrl+enter":
			case "super+enter":
				void submit();
				break;
			case "ctrl+d":
				remove();
				break;
			case "tab":
			case "alt+down":
				move(1);
				break;
			case "shift+tab":
			case "alt+up":
				move(-1);
				break;
			case "enter":
			case "shift+enter":
				if (editing()) field.paste("\n");
				else edit();
				break;
			default:
				if (editing()) field.key(key);
				else if (key.id === "down") move(1);
				else if (key.id === "up") move(-1);
		}
		return true;
	}
	const title = (note: Note, full = false) => {
		titleRevision();
		return display(full ? sourceLabel(note.capture, titles) : compactSource(note, titles));
	};
	const errorText = () => {
		const message = error();
		return message && node("text", { text: display(message), tone: "error", wrap: "word" });
	};
	const button = (act: string, label: string, keys?: string[], tone?: "accent" | "error") => {
		const reason = () => {
			if (sending()) return "Sending";
			if (act === "comments.send" && !notes().length) return "No comments to send";
			if ((act === "comments.edit" || act === "comments.delete") && !current()) return "No comment selected";
			return undefined;
		};
		const text = () => (act === "comments.send" && sending() ? "Sending…" : label);
		return node("button", {
			key: act,
			text,
			role: "omp.btn",
			keys,
			actions: { click: act },
			disabled: reason,
			title: () => reason() ?? (keys ? `${text()}  ${formatTooltipKey(keys.join("+"))}` : text()),
			tone: () => (reason() ? "muted" : tone),
			variant: () =>
				reason() ? undefined : tone === "accent" ? "primary" : tone === "error" ? "danger" : undefined,
			busy: () => act === "comments.send" && sending(),
		});
	};
	const sourceList = node("list", {
		key: "sources",
		actions: listActions,
		aria: "Sources",
		max: { lines: 12 },
		selected: () => `source-${sources().findIndex(source => source.id === scope())}`,
		onSelect: filter,
		onActivate: filter,
		children: () =>
			sources().map((source, index) =>
				node("item", {
					key: `source-${index}`,
					label: display(source.label),
					icon: source.icon,
					value: String(source.count),
					disabled: sending,
				}),
			),
	});
	const commentList = node("list", {
		key: "comments",
		actions: listActions,
		selected,
		max: { lines: 12 },
		aria: "Comments",
		empty: EMPTY,
		onSelect: edit,
		onActivate: edit,
		children: () => {
			const items = visible();
			// The terminal list painter clips from its first item; keep keyboard navigation visible.
			const start = nativeRendering() ? 0 : Math.max(0, items.findIndex(note => note.id === selected()) - 7);
			return (nativeRendering() ? items : items.slice(start, start + 8)).map(note =>
				node("item", {
					key: note.id,
					label: note.comment.trim() ? display(note.comment).replace(/\s+/g, " ") : "Image",
					icon: note.imageCount ? "image" : "message",
					value: note.imageCount ? String(note.imageCount) : undefined,
					detail: () => title(note),
					disabled: sending,
				}),
			);
		},
	});
	const actions = (detail: boolean) =>
		node("row", {
			key: "actions",
			role: "omp.actions",
			gap: "sm",
			align: "center",
			children: [
				button("comments.delete", "Delete", undefined, "error"),
				!detail && button("comments.edit", "Edit", ["enter"]),
				node("spacer", { grow: 1 }),
				!detail && button("close", "Close"),
				detail
					? button("comments.back", "Done", undefined, "accent")
					: button("comments.send", "Send all", ["ctrl", "enter"], "accent"),
			],
		});

	const collection = [
		node("row", {
			gap: "md",
			align: "start",
			wrap: true,
			children: [
				node("col", { basis: 0.25, grow: 1, min: { w: "16ch" }, children: sourceList }),
				node("col", { basis: 0.7, grow: 2, min: { w: "24ch" }, children: commentList }),
			],
		}),
		errorText,
		actions(false),
		() =>
			!nativeRendering() &&
			node("text", { text: "↑/↓ select · Enter edit · Ctrl+Enter send all · Esc close", wrap: "word" }),
	];
	const detail = (note: Note) => {
		const { capture } = note;
		const { source } = capture;
		const quote = quoteContext(capture);
		const file = source.kind === "file" || source.kind === "git" ? source : undefined;
		const lang = file?.lang || file?.path.match(/\.([\w+-]+)$/)?.[1];
		const facts = [
			source.kind === "file" && source.dirty && "Unsaved file",
			source.kind === "file" && source.host,
			source.kind === "git" && `${source.diff ? "Diff" : "Git"} · ${revision(source.rev)}`,
			capture.clipped && "Selection clipped",
		]
			.filter(Boolean)
			.join(" · ");
		return node("col", {
			gap: "lg",
			children: [
				facts && node("text", { text: display(facts), tone: "muted" }),
				node("col", {
					role: "stencil-highlighter.detail.fields",
					gap: "lg",
					children: [
						node("card", {
							inset: true,
							tone: "info",
							children: node("code", {
								role: "stencil-highlighter.detail.source",
								text: display(quote.text),
								start: quote.start,
								marks: quote.kind === "context" ? quote.marks : undefined,
								lang,
								numbers: source.kind === "file" && !!source.lines,
								wrap: true,
								preview: { lines: 8 },
							}),
						}),
						field.editor,
					],
				}),
				errorText,
				() =>
					!nativeRendering() &&
					node("text", { text: "Esc back to list · Enter new line · Ctrl+D delete", wrap: "word" }),
			],
		});
	};
	const closeKey = node("kbd", {
		key: "collection-close",
		keys: ["escape"],
		actions: { click: "close" },
		aria: () => (editing() ? "Back to list" : "Close comments"),
		title: () => (editing() ? "Back to list (Esc)" : "Close (Esc)"),
	});
	const detailActions = actions(true);

	// Keep the host's keyboard focus mounted when the list gives way to the editor.
	const body = node("col", {
		key: "body",
		gap: "md",
		children: () => {
			const note = editing() && current();
			return note ? [detail(note), detailActions] : collection;
		},
	});
	const sheet = {
		key,
		role: () => (editing() ? "omp.overlay.comments-detail" : "omp.overlay.comments"),
		anchor: "center" as const,
		size: "lg" as const,
		modal: true,
		head: () => {
			const note = editing() && current();
			return note ? title(note, !nativeRendering()) : "Comments";
		},
		title: () => {
			const note = editing() && current();
			return note ? title(note, true) : undefined;
		},
		aria: () => {
			const note = editing() && current();
			return note ? title(note, true) : "Comments";
		},
		end: `layer/${key}/collection-close`,
		onAction: action,
		onKey,
		onPaste: ({ text }: { text: string }) => (editing() ? field.paste(text) : true),
		// A pointer may place the caret but must not transfer program focus to a field removed on Back.
		onFocus: () => {},
		children: [body, closeKey],
	};
	return {
		root: node("overlay", sheet),
		backdrop: node("overlay", {
			key: `${key}-dismiss`,
			role: "stencil-highlighter.collection.dismiss",
			size: "full",
			hidden: () => !nativeRendering() || editing(),
			actions: { click: "close" },
			onAction: act => {
				if (!editing() && act === "close") action(act);
			},
		}),
		refreshTitles: () => {
			if (!disposed) titleRevision.update(n => n + 1);
		},
		dispose: () => {
			if (disposed) return;
			disposed = true;
			try {
				flush();
			} finally {
				retire();
			}
		},
	};
}
