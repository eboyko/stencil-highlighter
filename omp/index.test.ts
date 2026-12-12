import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionCustomFactory,
	ExtensionCustomOptions,
	ExtensionTheme,
	ExtensionUiHost,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "@oh-my-pi/pi-coding-agent";
import type { Accessor, Surface, UiNode } from "@oh-my-pi/pi-tui";
import type { Reconciler as NativeReconciler } from "@oh-my-pi/pi-tui/native/reconcile";
import { type BatchMessage, type CaptureRecord, type CaptureSource, CommentStore } from "./comments";

// The SDK reads profile settings during import. Even the loader must see an isolated profile.
const profile = mkdtempSync(join(tmpdir(), "stencil-highlighter-profile-"));
// Named profiles override PI_CODING_AGENT_DIR; the default profile honors it.
const originalProfile = process.env.OMP_PROFILE;
const originalDirectory = process.env.PI_CODING_AGENT_DIR;
process.env.OMP_PROFILE = "default";
process.env.PI_CODING_AGENT_DIR = profile;
afterAll(() => {
	if (originalProfile === undefined) delete process.env.OMP_PROFILE;
	else process.env.OMP_PROFILE = originalProfile;
	if (originalDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalDirectory;
	rmSync(profile, { recursive: true, force: true });
});
const { getAgentDir, KeybindingsManager, loadExtensions } = await import("@oh-my-pi/pi-coding-agent");
const { createRoot, createSurface, effect, isUiNode, nativeRendering, resolveChildren, setNativeRenderingForTest } =
	await import("@oh-my-pi/pi-tui");
const { bubbleEvent, bubbleKey, keypathOf, pathTo } = await import("@oh-my-pi/pi-tui/dispatch");
const { Reconciler } = await import("@oh-my-pi/pi-tui/native/reconcile");
const { createTestTerminal } = await import("@oh-my-pi/pi-tui/testing/terminal");
const { PLAIN_THEME } = await import("@oh-my-pi/pi-tui/theme/plain");

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const EXTENSION = "./index.ts";
const NEIGHBOR = "./fixtures/composer-neighbor.ts";
const uiHost: ExtensionUiHost = {
	requestRender() {},
	size: () => ({ columns: 120, rows: 40 }),
	suspend: run => run(),
};
const plain = (text: string) => text;
const theme: ExtensionTheme = {
	...PLAIN_THEME,
	bold: plain,
	italic: plain,
	underline: plain,
	strikethrough: plain,
	inverse: plain,
};
const keys = KeybindingsManager.inMemory();

type Dialog = { root: UiNode; focused: UiNode; closed: boolean };
type Sent = { content: BatchMessage; deliverAs: unknown };
type Widget = {
	content: ExtensionWidgetContent;
	nodes: Accessor<readonly UiNode[]>;
	placement: ExtensionWidgetOptions["placement"];
	dispose: () => void;
};
type NativeCollection = {
	dialog: Dialog;
	comments: () => string[];
	surface: Surface;
	native: NativeReconciler;
};

let serial = 0;

function record(source: CaptureSource = { kind: "terminal" }): string {
	const capture: CaptureRecord = { v: 1, id: `capture-${++serial}`, source, text: `quote ${serial}`, clipped: false };
	return JSON.stringify(capture);
}

function descendants(roots: readonly UiNode[]): UiNode[] {
	return roots.flatMap(root => [root, ...descendants(root.children())]);
}

function find(roots: readonly UiNode[], predicate: (node: UiNode) => boolean, description: string): UiNode {
	const matches = descendants(roots).filter(predicate);
	if (matches.length !== 1) throw new Error(`Expected one ${description}; found ${matches.length}`);
	return matches[0];
}

function role(roots: readonly UiNode[], name: string): UiNode {
	return find(roots, node => node.props().role === name, name);
}

function field(root: UiNode): UiNode {
	return find([root], node => node.kind === "editor" || node.kind === "input", "editable field");
}

function act(roots: readonly UiNode[], node: UiNode, act: string, value?: string): void {
	const path = pathTo(roots, node);
	expect(bubbleEvent(path, { type: "action", key: keypathOf(path), act, value, mods: [] })).toBe(true);
}

function click(root: UiNode, action: string): void {
	const control = find([root], node => node.props().actions?.click === action, action);
	act([root], control, action);
}

function press(dialog: Dialog, id: string): void {
	const path = pathTo([dialog.root], dialog.focused);
	expect(bubbleKey(path, { id, kind: "press", raw: "" })).toBe(true);
}

function replaceText(root: UiNode, text: string): void {
	const editor = field(root);
	const path = pathTo([root], editor);
	const props = editor.props();
	const len = "text" in props && typeof props.text === "string" ? props.text.length : 0;
	const event = { type: "edit", key: keypathOf(path), from: 0, to: len, len, text, cursor: text.length } as const;
	expect(bubbleEvent(path, event)).toBe(true);
}

/** Drains pending dialog and queue promises without a wall-clock delay. */
async function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/** Load through OMP and supply just the interactive host services used by these extensions. */
async function omp(order: readonly string[]) {
	expect(getAgentDir()).toBe(profile);
	const { extensions, errors, runtime } = await loadExtensions(
		order.map(path => resolve(import.meta.dir, path)),
		import.meta.dir,
	);

	expect(errors).toEqual([]);
	const sent: Sent[] = [];
	let admission = Promise.withResolvers<void>();
	runtime.sendUserMessage = async (content, options) => {
		sent.push({ content, deliverAs: options?.deliverAs });
		await admission.promise;
	};

	let session = `session-${++serial}`;
	let idle = true;
	const dialogs: Dialog[] = [];
	const notices: string[] = [];
	const widgets = new Map<string, Widget>();
	const clearWidgets = () => {
		const mounted = [...widgets.values()];
		widgets.clear();
		for (const widget of mounted) widget.dispose();
	};
	let transform: ((text: string) => string | undefined) | undefined;
	let draft = "";
	const ui = {
		composer: {
			setSubmitTransform: (next: typeof transform) => {
				transform = next;
			},
		},
		getEditorText: () => draft,
		setEditorText: (text: string) => {
			draft = text;
		},
		notify: (message: string) => notices.push(message),
		setWidget(key, content, options) {
			widgets.get(key)?.dispose();
			if (content === undefined) {
				widgets.delete(key);
				return;
			}

			// Native widget factories belong to keyed reactive scopes. Clearing or replacing
			// an entry retires its nodes before any session lifecycle handler runs.
			createRoot(dispose => {
				const output = typeof content === "function" ? content(uiHost, theme) : content;
				widgets.set(key, {
					content,
					nodes: resolveChildren(output),
					placement: options?.placement ?? "aboveEditor",
					dispose,
				});
			});
		},
		async custom<T>(make: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
			const { promise, resolve, reject } = Promise.withResolvers<T>();
			let closed = false;
			const finish = () => {
				closed = true;
				options?.signal?.removeEventListener("abort", abort);
			};

			const abort = () => {
				finish();
				reject(options?.signal?.reason);
			};

			options?.signal?.throwIfAborted();
			options?.signal?.addEventListener("abort", abort, { once: true });
			const root = await make(uiHost, theme, keys, value => {
				finish();
				resolve(value);
			});

			if (!isUiNode(root)) throw new Error("Expected a native custom view");
			// A native overlay is its own sheet; interactive mode focuses its first child.
			// In a terminal, the host wraps the view in a sheet and focuses the supplied root.
			const focused = nativeRendering() && root.kind === "overlay" ? (root.children()[0] ?? root) : root;
			dialogs.push({
				root,
				focused,
				get closed() {
					return closed;
				},
			});
			return promise;
		},
	} satisfies Pick<ExtensionContext["ui"], "notify" | "setWidget" | "custom" | "getEditorText" | "setEditorText"> & {
		composer: Pick<NonNullable<ExtensionContext["ui"]["composer"]>, "setSubmitTransform">;
	};

	const ctx = {
		mode: "tui",
		hasUI: true,
		agent: { kind: "main" },
		cwd: "/work",
		isIdle: () => idle,
		setTimeout,
		sessionManager: { getSessionId: () => session },
		ui,
	} as unknown as ExtensionCommandContext;

	const emit = async (name: string) => {
		for (const extension of extensions) {
			for (const handler of extension.handlers.get(name) ?? []) {
				const result = await handler({ type: name, reason: "resume" }, ctx);
				// The host stops before-switch dispatch at the first veto.
				if (name !== "session_before_switch" || !result || typeof result !== "object") continue;
				if ("cancel" in result && result.cancel === true) return true;
			}
		}
		return false;
	};

	const dock = () =>
		[...widgets.values()].filter(widget => widget.placement === "belowEditor").flatMap(widget => widget.nodes());
	const trigger = async (action: string, value?: string) => {
		const roots = dock();
		const button = role(roots, "omp.btn");
		act(roots, button, action, value);
		await settle();
	};

	// A dock render, such as the one showing a queued message, rebuilds every widget in place.
	const render = () => {
		for (const [key, { content, placement }] of widgets) ui.setWidget(key, content, { placement });
	};

	const switchSession = async () => {
		// Extension command actions clear the dock BEFORE AgentSession asks hooks to veto.
		clearWidgets();
		if (await emit("session_before_switch")) return { cancelled: true };
		session = `session-${++serial}`;
		await emit("session_switch");
		return { cancelled: false };
	};
	const command = async (name: string, args = "") => {
		const registered = extensions
			.flatMap(extension => [...extension.commands.values()])
			.find(cmd => cmd.name === name);
		if (!registered) throw new Error(`Expected command ${name}`);
		await registered.handler(args, { ...ctx, switchSession });
		await settle();
	};
	await emit("session_start");
	return {
		sent,
		notices,
		dock,
		draft: ui.getEditorText,
		type: ui.setEditorText,
		resume: async (id: string) => {
			session = id;
			await emit("session_switch");
		},
		submit: async (text: string, images?: { type: "image"; data: string; mimeType: string }[]) => {
			draft = text;
			const value = transform ? transform(text) : text;
			if (value === undefined) return true;
			draft = "";
			if (!value && !images?.length) return false;
			const event = { type: "input", source: "interactive", text: value, images } as const;
			for (const extension of extensions) {
				for (const handler of extension.handlers.get("input") ?? []) {
					const result = await handler(event, ctx);
					if (result && typeof result === "object" && "handled" in result && result.handled) return true;
				}
			}
			return false;
		},
		trigger,
		render,
		command,
		clearWidgets,
		latest: () => {
			const latest = dialogs.at(-1);
			if (!latest || latest.closed) throw new Error("Expected an open dialog");
			return latest;
		},
		notes: (id = session) => {
			const store = new CommentStore(join(profile, "data", "stencil-highlighter", "comments.db"));
			try {
				return store.list(id);
			} finally {
				store.close();
			}
		},
		session: () => session,
		switchTo: async (event: "session_switch" | "session_branch") => {
			if (event === "session_switch") {
				await switchSession();
				await settle();
				return;
			}

			session = `session-${++serial}`;
			await emit(event);
			await settle();
		},
		shutdown: async () => {
			await emit("session_shutdown");
			clearWidgets();
			await settle();
		},
		busy: () => {
			idle = false;
		},
		admit: () => {
			admission.resolve();
			admission = Promise.withResolvers<void>();
		},
		refuse: (error: Error) => {
			admission.reject(error);
			admission = Promise.withResolvers<void>();
		},
	};
}

async function save(dialog: Dialog, text: string): Promise<void> {
	replaceText(dialog.root, text);
	press(dialog, "enter");
	await settle();
	expect(dialog.closed).toBe(true);
}

async function collect(sources: readonly CaptureSource[]) {
	const host = await omp([EXTENSION]);
	for (const [index, source] of sources.entries()) {
		await host.trigger("comments.add", record(source));
		await save(host.latest(), `comment ${index}`);
	}

	await host.trigger("comments.open");
	const dialog = host.latest();
	const comments = () => host.notes().map(note => note.comment);
	expect(host.sent).toEqual([]);
	return { host, dialog, comments };
}

/** Mount like a native session: extension widgets in dock, the custom sheet directly in layer. */
async function withNativeCollection(check: (mounted: NativeCollection) => void | Promise<void>): Promise<void> {
	setNativeRenderingForTest(true);
	try {
		const { host, dialog, comments } = await collect([{ kind: "terminal" }]);
		const surface = createSurface(() => ({ dock: host.dock, layer: dialog.root }));
		const env = { cols: () => 120, rows: () => 40, hasFeature: () => false };
		const native = new Reconciler(surface, "s:1", env, () => {});
		try {
			surface.focus(dialog.focused);
			await check({ dialog, comments, surface, native });
		} finally {
			native.dispose();
			surface.dispose();
		}
	} finally {
		setNativeRenderingForTest(false);
	}
}

describe("composer widgets", () => {
	const orders = [
		[EXTENSION, NEIGHBOR],
		[NEIGHBOR, EXTENSION],
	];

	for (const order of orders) {
		test(`both widgets survive session changes without duplicates: ${order.join(" + ")}`, async () => {
			const host = await omp(order);
			const controls = () => {
				const nodes = descendants(host.dock());
				const buttons = nodes.filter(node => node.props().role === "omp.btn" && node.key() === "omp-comments");
				expect(buttons).toHaveLength(1);
				expect(buttons[0].props().actions?.click).toBe("comments.open");
				expect(nodes.filter(node => node.key() === "neighbor")).toHaveLength(1);
			};

			controls();
			for (const event of ["session_switch", "session_branch", "session_switch"] as const) {
				await host.switchTo(event);
				controls();
			}

			expect(host.sent).toEqual([]);
		});

		test(`capture recovers after an extension command's vetoed switch: ${order.join(" + ")}`, async () => {
			const host = await omp(order);
			const original = host.session();
			await host.trigger("comments.add", record());
			const draft = host.latest();
			replaceText(draft.root, "not submitted");
			await host.command("neighbor-switch", "cancel");
			expect(host.session()).toBe(original);
			expect(draft.closed).toBe(false);
			expect(field(draft.root).props()).toMatchObject({ text: "not submitted" });
			press(draft, "escape");
			await settle();
			const nodes = descendants(host.dock());
			expect(nodes.filter(node => node.key() === "omp-comments")).toHaveLength(1);
			expect(nodes.filter(node => node.key() === "neighbor")).toHaveLength(1);
			const capture = record();
			await host.trigger("comments.add", capture);
			await save(host.latest(), "original session after veto");
			expect(host.notes(original)).toMatchObject([
				{ capture: JSON.parse(capture), comment: "original session after veto" },
			]);
			expect(host.sent).toEqual([]);
			expect(host.notices).toEqual([]);
			await host.shutdown();
			expect(host.dock()).toEqual([]);
		});

		test(`an extension command's successful switch keeps capture and neighboring widgets: ${order.join(" + ")}`, async () => {
			const host = await omp(order);
			const original = host.session();
			await host.command("neighbor-switch");
			expect(host.session()).not.toBe(original);
			const nodes = descendants(host.dock());
			expect(nodes.filter(node => node.key() === "omp-comments")).toHaveLength(1);
			expect(nodes.filter(node => node.key() === "neighbor")).toHaveLength(1);
			await host.trigger("comments.add", record());
			await save(host.latest(), "switched session");
			expect(host.notes(original)).toEqual([]);
			expect(host.notes().map(note => note.comment)).toEqual(["switched session"]);
			expect(host.sent).toEqual([]);
			expect(host.notices).toEqual([]);
			await host.shutdown();
		});
	}

	test("the mounted button's count follows saved comments and the active session", async () => {
		const host = await omp([EXTENSION, NEIGHBOR]);
		const mounted = role(host.dock(), "omp.btn");
		expect(mounted.props()).toMatchObject({ text: "0" });
		await host.trigger("comments.add", record());
		await save(host.latest(), "first");
		expect(mounted.props()).toMatchObject({ text: "1" });
		await host.switchTo("session_switch");
		expect(role(host.dock(), "omp.btn").props()).toMatchObject({ text: "0" });
	});
});

describe("dialog state", () => {
	test("typing continues across a delayed dock rebuild while the agent is busy", async () => {
		const host = await omp([EXTENSION]);
		host.busy();
		const capture = record();
		await host.trigger("comments.add", capture);
		const dialog = host.latest();
		const term = createTestTerminal(() => ({ layer: dialog.root }), { columns: 120, rows: 40 });

		try {
			term.focus(dialog.focused);
			term.type("before");
			host.clearWidgets();
			await settle();
			expect(dialog.closed).toBe(false);
			expect(term.screen().join("\n")).toContain("before");
			expect(host.notes()).toEqual([]);
			term.type(" after");
			term.press("enter");
			await settle();
			expect(dialog.closed).toBe(true);
			expect(host.notes()).toMatchObject([{ capture: JSON.parse(capture), comment: "before after" }]);
			expect(host.sent).toEqual([]);
		} finally {
			term.dispose();
			await host.shutdown();
		}
	});

	test("a session switch cancels an open field without saving or blocking the next capture", async () => {
		const host = await omp([EXTENSION]);
		const original = host.session();
		await host.trigger("comments.add", record());
		const abandoned = host.latest();
		replaceText(abandoned.root, "not submitted");
		await host.switchTo("session_switch");
		expect(abandoned.closed).toBe(true);
		await host.trigger("comments.add", record());
		await save(host.latest(), "new session");
		expect(host.notes(original)).toEqual([]);
		expect(host.notes().map(note => note.comment)).toEqual(["new session"]);
		expect(host.notices).toEqual([]);
		await host.shutdown();
		expect(host.sent).toEqual([]);
	});

	test("a new capture replaces the collection, keeping edits and the immutable quote", async () => {
		const { host, dialog, comments } = await collect([{ kind: "terminal" }]);
		const original = host.notes()[0].capture;
		press(dialog, "enter");
		replaceText(dialog.root, "comment 0, edited");
		await host.trigger("comments.add", record());
		expect(dialog.closed).toBe(true);
		await save(host.latest(), "second");
		expect(comments()).toEqual(["comment 0, edited", "second"]);
		expect(host.notes()[0].capture).toEqual(original);
	});

	test("replacing a detail sheet flushes a blank edit before the next capture", async () => {
		const { host, dialog, comments } = await collect([{ kind: "terminal" }]);
		press(dialog, "enter");
		replaceText(dialog.root, " ");
		await host.trigger("comments.add", record());
		expect(dialog.closed).toBe(true);
		press(host.latest(), "escape");
		await settle();
		expect(comments()).toEqual([]);
		expect(host.sent).toEqual([]);
	});

	test("edit, return and blank removal change only the selected comment", async () => {
		const { dialog, comments } = await collect([{ kind: "terminal" }, { kind: "chat" }, { kind: "terminal" }]);
		press(dialog, "enter");
		replaceText(dialog.root, "first, edited");
		press(dialog, "escape");
		expect(comments()).toEqual(["first, edited", "comment 1", "comment 2"]);
		press(dialog, "tab");
		press(dialog, "enter");
		replaceText(dialog.root, " \n ");
		press(dialog, "escape");
		expect(comments()).toEqual(["first, edited", "comment 2"]);
	});

	test("deleting inside a source filter selects the next comment of that filter", async () => {
		const a: CaptureSource = { kind: "file", path: "/a.ts" };
		const b: CaptureSource = { kind: "file", path: "/b.ts" };
		const { dialog, comments } = await collect([a, b, a, b, a]);
		const list = find([dialog.root], node => node.kind === "list" && node.key() === "sources", "sources list");
		const path = pathTo([dialog.root], list);
		expect(bubbleEvent(path, { type: "select", key: keypathOf(path), item: "source-1" })).toBe(true);
		press(dialog, "tab");
		press(dialog, "ctrl+d");
		expect(comments()).toEqual(["comment 0", "comment 1", "comment 3", "comment 4"]);
		press(dialog, "ctrl+d");
		expect(comments()).toEqual(["comment 0", "comment 1", "comment 3"]);
	});

	test("a capture during a pending send survives the admitted batch", async () => {
		const { host, dialog, comments } = await collect([{ kind: "terminal" }]);
		click(dialog.root, "comments.send");
		await settle();
		expect(host.sent).toHaveLength(1);
		await host.trigger("comments.add", record());
		await save(host.latest(), "captured while sending");
		host.admit();
		await settle();
		expect(host.sent[0]?.content).toContain("\ncomment 0");
		expect(host.sent[0]?.content).not.toContain("captured while sending");
		expect(comments()).toEqual(["captured while sending"]);
	});
});

async function attach(dialog: Dialog) {
	const filename = join(profile, "sample image.png");
	writeFileSync(filename, Buffer.from(pixel, "base64"));
	press(dialog, "ctrl+o");
	replaceText(dialog.root, filename);
	press(dialog, "enter");
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const dispose = createRoot(dispose => {
		effect(() => {
			const nodes = descendants([dialog.root]);
			const error = nodes.find(node => node.props().tone === "error" && node.kind === "text");
			if (error) reject(new Error(JSON.stringify(error.props())));
			if (field(dialog.root).key() === "input") resolve();
		});
		return dispose;
	});

	await promise.finally(dispose);
}

describe("comment images", () => {
	test("an image-only comment survives editing and reaches the queue with its quote", async () => {
		const host = await omp([EXTENSION]);
		const capture = record();
		await host.trigger("comments.add", capture);
		const input = host.latest();
		await attach(input);
		await attach(input);
		press(input, "enter");
		await settle();
		expect(host.notes()).toMatchObject([{ comment: "", imageCount: 2 }]);
		await host.trigger("comments.open");
		const dialog = host.latest();
		press(dialog, "enter");
		press(dialog, "tab");
		press(dialog, "delete");
		replaceText(dialog.root, "compare");
		replaceText(dialog.root, "");
		press(dialog, "escape");
		expect(host.notes()).toMatchObject([{ comment: "", imageCount: 1 }]);
		click(dialog.root, "comments.send");
		await settle();
		expect(host.sent[0].content).toEqual([
			{ type: "text", text: expect.stringContaining(JSON.parse(capture).text) },
			{ type: "image", mimeType: "image/png", data: pixel },
		]);
		host.admit();
		await settle();
		expect(host.notes()).toEqual([]);
		await host.shutdown();
	});

	test("removing the last image preserves replacement text but leaves no empty comment", async () => {
		const { host, dialog, comments } = await collect([{ kind: "chat" }, { kind: "terminal" }]);
		press(dialog, "enter");
		await attach(dialog);
		expect(comments()[0]).toBe("comment 0");
		replaceText(dialog.root, "");
		click(dialog.root, "remove");
		replaceText(dialog.root, "replacement");
		press(dialog, "alt+down");
		await attach(dialog);
		replaceText(dialog.root, " ");
		click(dialog.root, "remove");
		press(dialog, "escape");
		expect(host.notes()).toMatchObject([{ comment: "replacement", imageCount: 0 }]);
		await host.shutdown();
	});

	test("cancelling an image draft and switching during import leave no comment", async () => {
		const host = await omp([EXTENSION]);
		const session = host.session();
		await host.trigger("comments.add", record());
		await attach(host.latest());
		press(host.latest(), "escape");
		await settle();
		await host.trigger("comments.add", record());
		const dialog = host.latest();
		press(dialog, "ctrl+o");
		replaceText(dialog.root, join(profile, "sample image.png"));
		press(dialog, "enter");
		await host.switchTo("session_switch");
		expect(host.notes(session)).toEqual([]);
		expect(host.notes()).toEqual([]);
		expect(host.sent).toEqual([]);
		await host.shutdown();
	});
});

describe("Include comments", () => {
	test("sends the entire stack first and remembers the choice only in this session", async () => {
		const host = await omp([EXTENSION]);
		const original = host.session();
		const toggle = () => click(host.dock()[0], "comments.include");
		await host.trigger("comments.add", record());
		await save(host.latest(), "first");
		expect(await host.submit("ordinary")).toBe(false);
		toggle();
		expect(await host.submit("/comments")).toBe(false);
		await host.trigger("comments.add", record());
		await save(host.latest(), "second");
		const sent = host.submit("last");
		expect(host.sent[0].content).toMatch(/first\n\n```[\s\S]*second\n\nlast$/);
		expect(host.notes()).toHaveLength(2);
		host.admit();
		expect(await sent).toBe(true);
		expect(host.notes()).toEqual([]);
		expect(await host.submit("normal")).toBe(false);
		await host.submit("");
		expect(host.sent).toHaveLength(1);
		await host.switchTo("session_branch");
		expect(role(host.dock(), "stencil-highlighter.include").props()).toMatchObject({ on: false });
		await host.resume(original);
		expect(role(host.dock(), "stencil-highlighter.include").props()).toMatchObject({ on: true });
		host.busy();
		await host.trigger("comments.add", record());
		await save(host.latest(), "stack alone");
		expect(await host.submit("")).toBe(true);
		expect(host.sent[1]).toMatchObject({ content: expect.stringContaining("stack alone"), deliverAs: "followUp" });
		host.admit();
		await settle();
		expect(host.notes()).toEqual([]);
		toggle();
		await host.resume(original);
		expect(role(host.dock(), "stencil-highlighter.include").props()).toMatchObject({ on: false });
		await host.shutdown();
	});

	test("a failed deletion after admission never restores the already queued message", async () => {
		const host = await omp([EXTENSION]);
		click(host.dock()[0], "comments.include");
		await host.trigger("comments.add", record());
		await save(host.latest(), "review");
		const store = new CommentStore(join(profile, "data", "stencil-highlighter", "comments.db"));
		try {
			store.db.exec(
				"CREATE TRIGGER refuse_delete BEFORE DELETE ON notes BEGIN SELECT RAISE(FAIL, 'locked'); END",
			);
			const sent = host.submit("already queued");
			host.admit();
			expect(await sent).toBe(true);
			expect(host.sent).toHaveLength(1);
			expect(host.notes()).toHaveLength(1);
			expect(host.draft()).toBe("");
			expect(host.notices).toHaveLength(1);
			expect(descendants(host.dock()).some(node => node.key() === "retry-comments")).toBe(false);
		} finally {
			store.db.exec("DROP TRIGGER IF EXISTS refuse_delete");
			store.close();
			await host.shutdown();
		}
	});

	test("restores a rejected plain message and keeps the stack for the next Enter", async () => {
		const host = await omp([EXTENSION]);
		click(host.dock()[0], "comments.include");
		await host.trigger("comments.add", record());
		await save(host.latest(), "review");
		const sent = host.submit("instructions");
		host.refuse(new Error("queue full"));
		expect(await sent).toBe(true);
		expect(host.draft()).toBe("instructions");
		expect(host.notes()).toHaveLength(1);
		const again = host.submit(host.draft());
		host.admit();
		await again;
		expect(host.sent[1]).toEqual(host.sent[0]);
		expect(host.notes()).toEqual([]);
		await host.shutdown();
	});

	test("preserves an unsent image draft without overwriting newer typing", async () => {
		const host = await omp([EXTENSION]);
		click(host.dock()[0], "comments.include");
		await host.trigger("comments.add", record());
		await attach(host.latest());
		await save(host.latest(), "first");
		const image = { type: "image", data: "AAAA", mimeType: "image/jpeg" } as const;
		const sent = host.submit('last <IMG id="1"/>', [image]);
		host.type("newer");
		host.refuse(new Error("queue full"));
		expect(await sent).toBe(true);
		expect(host.notes()).toHaveLength(1);
		expect(host.draft()).toBe("newer");
		click(host.dock()[0], "comments.retry");
		expect(host.sent[1].content).toEqual([
			{ type: "text", text: expect.stringContaining('first\n[Image #1]\n\nlast <IMG id="2"/>') },
			{ type: "image", data: pixel, mimeType: "image/png" },
			image,
		]);
		host.admit();
		await settle();
		expect(host.notes()).toEqual([]);
		expect(host.draft()).toBe("newer");
		await host.shutdown();
	});
});

describe("delivery", () => {
	test("steers an idle agent and queues a follow-up for a busy one", async () => {
		const { host, dialog } = await collect([{ kind: "terminal" }]);
		click(dialog.root, "comments.send");
		await settle();
		host.admit();
		await settle();
		host.busy();
		await host.trigger("comments.add", record());
		await save(host.latest(), "while busy");
		await host.trigger("comments.open");
		click(host.latest().root, "comments.send");
		await settle();
		host.admit();
		await settle();
		expect(host.sent.map(message => message.deliverAs)).toEqual(["steer", "followUp"]);
	});

	test("a send admitted across a dock render closes the collection and empties the count", async () => {
		const { host, dialog } = await collect([{ kind: "terminal" }, { kind: "chat" }]);
		click(dialog.root, "comments.send");
		await settle();
		host.render();
		await settle();
		expect(dialog.closed).toBe(false);
		host.admit();
		await settle();
		expect(dialog.closed).toBe(true);
		expect(role(host.dock(), "omp.btn").props()).toMatchObject({ text: "0" });
	});

	test("a rejected send shows an error in the open collection and keeps every comment", async () => {
		const { host, dialog, comments } = await collect([{ kind: "terminal" }, { kind: "chat" }]);
		click(dialog.root, "comments.send");
		await settle();
		host.refuse(new Error("queue full"));
		await settle();
		expect(dialog.closed).toBe(false);
		expect(descendants([dialog.root]).some(node => node.kind === "text" && node.props().tone === "error")).toBe(
			true,
		);
		expect(comments()).toEqual(["comment 0", "comment 1"]);
	});

	test("live chat names reach batch attributes for captures of this process", async () => {
		const { host, dialog } = await collect([{ kind: "chat", pane: 7, title: "Captured" }]);
		await host.trigger("comments.sources", JSON.stringify([{ pane: 7, title: "Live tab" }]));
		click(dialog.root, "comments.send");
		await settle();
		const message = host.sent[0]?.content;
		if (typeof message !== "string") throw new Error("Expected a text message");
		expect(message.split("\n")[0]).toBe('```text chat="Live tab"');
		host.admit();
		await settle();
	});
});

test("the terminal shows the immutable quote before the focused, editable comment", async () => {
	const { host, dialog, comments } = await collect([{ kind: "terminal" }]);
	const quote = host.notes()[0].capture.text;
	const term = createTestTerminal(() => ({ layer: dialog.root }), { columns: 120, rows: 40 });
	try {
		term.focus(dialog.focused);
		term.press("enter");
		const rows = term.screen().join("\n");
		expect(rows.indexOf(quote)).toBeGreaterThanOrEqual(0);
		expect(rows.indexOf("comment 0")).toBeGreaterThan(rows.indexOf(quote));
		term.type("!");
		expect(comments()[0]).toContain("!");
		expect(host.notes()[0].capture.text).toBe(quote);
	} finally {
		term.dispose();
	}
});

function wireId(native: NativeReconciler, node: UiNode): string {
	const id = native.idOf(node);
	if (id === undefined) throw new Error(`No native id for ${node.kind}`);
	return id;
}

describe("native sheet ids", () => {
	test("the dock's dismiss target is hoisted behind the collection and its click closes only the sheet", () =>
		withNativeCollection(async ({ surface, native, dialog, comments }) => {
			const { ops } = native.reconcile();
			const sheet = role(surface.layer(), "omp.overlay.comments");
			const dismiss = role(surface.dock(), "stencil-highlighter.collection.dismiss");
			const end = find([sheet], node => node.key() === "collection-close", "header Esc");
			const siblings: string[] = [];
			for (const op of ops) {
				if (op[0] !== "add" || op[2] !== "layer") continue;
				siblings.splice(op[3] === null ? siblings.length : siblings.indexOf(op[3]), 0, op[1]);
			}

			expect(siblings).toEqual([wireId(native, dismiss), wireId(native, sheet)]);
			expect(end.kind).toBe("kbd");
			expect(ops).toContainEqual([
				"add",
				wireId(native, sheet),
				"layer",
				null,
				expect.objectContaining({ p: expect.objectContaining({ end: wireId(native, end) }) }),
			]);
			expect(dismiss.props().actions?.click).toBe("close");
			const path = native.resolve({ id: siblings[0] });
			if (!path) throw new Error("The native dismiss target is not addressable");
			expect(bubbleEvent(path, { type: "action", act: "close", key: keypathOf(path), mods: [] })).toBe(true);
			await settle();
			expect(dialog.closed).toBe(true);
			expect(comments()).toEqual(["comment 0"]);
		}));

	test("detail keeps the quote before the focused editor and Done returns without sending", () =>
		withNativeCollection(({ surface, native, dialog, comments }) => {
			native.reconcile();
			click(dialog.root, "comments.edit");
			const { ops } = native.reconcile();
			const sheet = role(surface.layer(), "omp.overlay.comments-detail");
			const fields = role([sheet], "stencil-highlighter.detail.fields");
			expect(sheet).toBe(surface.layer()[0]);
			expect(sheet.props()).toMatchObject({ anchor: "center", size: "lg", modal: true });
			expect(sheet.props()).not.toHaveProperty("page");
			const content = descendants([fields]);
			expect(content.indexOf(role([fields], "stencil-highlighter.detail.source"))).toBeLessThan(
				content.indexOf(field(sheet)),
			);
			expect(ops).toContainEqual(["focus", wireId(native, field(sheet))]);
			expect(native.idOf(role(surface.dock(), "omp.btn"))).toBeDefined();
			replaceText(sheet, "edited");
			click(sheet, "comments.back");
			expect(dialog.closed).toBe(false);
			expect(role(surface.layer(), "omp.overlay.comments")).toBe(sheet);
			expect(comments()).toEqual(["edited"]);
		}));
});
