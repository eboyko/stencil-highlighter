import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { signal, type UiHandlers, UiNode } from "@oh-my-pi/pi-tui";
import {
	BatchCleanupError,
	type BatchMessage,
	CommentStore,
	type ComposerMessage,
	parseCapture,
	sendBatch,
} from "./comments";
import { type CollectionView, type CommentDraft, collectionView, commentInput } from "./views";

const REPEAT = "Finish the current comment: Enter saves, Esc cancels";
const SESSION_CHANGED = "The session changed. Open Comments in the original session and send again";

/** The open dialog; a collection is opening until its factory has built it. */
type Dialog = {
	abort: AbortController;
	view: { kind: "input" } | { kind: "opening" } | { kind: "collection"; collection: CollectionView };
};

/** One `comments.sources` entry from Tern: a live pane and its tab or pane title. */
function paneTitle(value: unknown): value is { pane: number; title: string } {
	if (typeof value !== "object" || value === null) return false;
	return "pane" in value && Number.isSafeInteger(value.pane) && "title" in value && typeof value.title === "string";
}

export default function stencilHighlighter(pi: ExtensionAPI): void {
	let store: CommentStore | undefined;
	/** The latest main-session context: the composer outlives sessions, so nothing captures an older one. */
	let context: ExtensionContext | undefined;
	const count = signal(0);
	const include = signal(false);
	const pending = new Set<string>();
	const failed = new Map<string, ComposerMessage>();
	const retry = signal(false);
	let hooked: ExtensionContext["ui"]["composer"];
	const backdrop = signal<UiNode | undefined>(undefined);
	let generation = 0;
	/** The latest widget root the dock built. */
	let mounted: UiNode | undefined;
	const titles = { names: new Map<number, string>(), live: new Set<string>() };
	let active: Dialog | undefined;

	function storage(): CommentStore {
		if (!store) {
			// Quotes and comments are plain text: keep the directory and database files owner-only.
			const directory = join(getAgentDir(), "data", "stencil-highlighter");
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			chmodSync(directory, 0o700);
			const filename = join(directory, "comments.db");
			closeSync(openSync(filename, "a", 0o600));
			for (const file of [filename, `${filename}-wal`, `${filename}-shm`])
				if (existsSync(file)) chmodSync(file, 0o600);
			store = new CommentStore(filename);
		}

		return store;
	}

	function currentSession(): string | undefined {
		return context?.sessionManager.getSessionId();
	}

	function refresh(): void {
		const session = currentSession();
		count.set(session === undefined ? 0 : storage().count(session));
	}

	function updateHook() {
		const composer = include() ? context?.ui.composer : undefined;
		if (composer === hooked) return;
		hooked?.setSubmitTransform(undefined);
		hooked = composer;
		// Empty submissions never reach the input event. Both Enter and the native send
		// button run this transform before OMP drops them or interrupts a running turn.
		composer?.setSubmitTransform(text => {
			const ctx = context;
			if (!ctx || active || !include()) return text;
			if (!count()) return text.trim() ? text : undefined;
			const session = ctx.sessionManager.getSessionId();
			if (pending.has(session)) return undefined;
			if (failed.has(session)) {
				ctx.ui.notify("Retry or discard the unsent message first", "warning");
				return undefined;
			}

			if (text.trim()) return text;
			void submit(ctx);
			return undefined;
		});
	}

	function deliver(ctx: ExtensionContext, session: string, epoch: number, message: BatchMessage) {
		if (generation !== epoch || session !== currentSession()) return Promise.reject(new Error(SESSION_CHANGED));
		return pi.sendUserMessage(message, { deliverAs: ctx.isIdle() ? "steer" : "followUp" });
	}

	async function submit(ctx: ExtensionContext, draft?: ComposerMessage) {
		const session = ctx.sessionManager.getSessionId();
		if (pending.has(session)) return;
		const epoch = generation;
		pending.add(session);
		try {
			const send = (message: BatchMessage) => deliver(ctx, session, epoch, message);
			await sendBatch(storage(), session, send, ctx.cwd, titles, draft);
			if (draft && failed.get(session) === draft) failed.delete(session);
		} catch (error) {
			const current = currentSession() === session && generation === epoch;
			if (error instanceof BatchCleanupError) {
				if (draft && failed.get(session) === draft) failed.delete(session);
				if (current) ctx.ui.notify(error.message, "warning");
				return;
			}

			if (draft) {
				// OMP has cleared the draft already. Its text setter cannot restore images.
				if (current && !draft.images?.length && !ctx.ui.getEditorText()) {
					ctx.ui.setEditorText(draft.text);
					failed.delete(session);
				} else failed.set(session, draft);
			}

			if (current) ctx.ui.notify(`Not sent: ${error instanceof Error ? error.message : String(error)}`, "error");
		} finally {
			pending.delete(session);
			if (currentSession() === session) refresh();
			retry.set(failed.has(currentSession() ?? ""));
		}
	}

	function cancel(): void {
		generation++;
		if (active?.view.kind === "collection") active.view.collection.dispose();
		backdrop.set(undefined);
		active?.abort.abort();
		active = undefined;
	}

	async function open(ctx: ExtensionContext, value?: string): Promise<void> {
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		const session = ctx.sessionManager.getSessionId();
		const epoch = generation;
		const dialog: Dialog = {
			abort: new AbortController(),
			view: { kind: value === undefined ? "opening" : "input" },
		};

		try {
			const capture = value === undefined ? undefined : parseCapture(value);
			if (capture && storage().hasCapture(session, capture.id)) {
				ctx.ui.notify("This selection is already saved. Press Alt+C again for another comment", "info");
				return;
			}

			if (active) {
				if (active.view.kind === "input") {
					ctx.ui.notify(REPEAT, "warning");
					return;
				}

				if (!capture) return;
				if (active.view.kind === "collection") active.view.collection.dispose();
				backdrop.set(undefined);
				active.abort.abort();
			}

			active = dialog;
			if (capture) {
				const draft = await ctx.ui.custom<CommentDraft | undefined>(
					(_ui, _theme, _keys, done) => commentInput(done, dialog.abort.signal),
					{
						overlay: true,
						signal: dialog.abort.signal,
					},
				);

				const current = generation === epoch && session === currentSession();
				if (current && draft && storage().accept(session, capture, draft.text, draft.images)) {
					titles.live.add(capture.id);
				}
			} else {
				const send = async (message: BatchMessage) => {
					if (pending.has(session)) throw new Error("Already sending comments");
					pending.add(session);
					try {
						await deliver(ctx, session, epoch, message);
					} finally {
						pending.delete(session);
					}
				};

				await ctx.ui.custom<void>(
					(_ui, _theme, _keys, done) => {
						const collection = collectionView({
							store: storage(),
							session,
							send,
							changed: refresh,
							done,
							cwd: ctx.cwd,
							titles,
						});
						dialog.view = { kind: "collection", collection };
						backdrop.set(collection.backdrop);
						return collection.root;
					},
					{
						overlay: true,
						signal: dialog.abort.signal,
					},
				);
			}
		} catch (error) {
			if (!dialog.abort.signal.aborted)
				ctx.ui.notify(`Comments: ${error instanceof Error ? error.message : String(error)}`, "error");
		} finally {
			if (dialog.view.kind === "collection") dialog.view.collection.dispose();
			if (active === dialog) {
				active = undefined;
				backdrop.set(undefined);
			}
			refresh();
		}
	}

	const onAction: NonNullable<UiHandlers["onAction"]> = (act, event) => {
		const ctx = context;
		if (!ctx) return;
		if (act === "comments.sources") {
			try {
				const sources: unknown = JSON.parse(event.value ?? "");
				if (!Array.isArray(sources) || !sources.every(paneTitle)) return;
				titles.names.clear();
				for (const source of sources) titles.names.set(source.pane, source.title);
				if (active?.view.kind === "collection") active.view.collection.refreshTitles();
			} catch (error) {
				ctx.ui.notify(
					`Could not update chat names: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		} else if (act === "comments.add" && event.value === undefined) {
			ctx.ui.notify("The selection was not received. Press Alt+C again", "error");
		} else if (act === "comments.add" || act === "comments.open") {
			void open(ctx, act === "comments.add" ? event.value : undefined);
		}
	};

	function button(ctx: ExtensionContext) {
		const control = new UiNode("button", {
			key: "omp-comments",
			role: "omp.btn",
			icon: "message",
			text: () => String(count()),
			tone: () => (count() ? "neutral" : "muted"),
			variant: "quiet",
			size: "sm",
			title: "Comments · /comments",
			aria: () => `Comments: ${count()}`,
			actions: { click: "comments.open" },
			onAction,
		});

		const toggle = new UiNode("button", {
			key: "include-comments",
			role: "stencil-highlighter.include",
			text: "Include comments",
			icon: () => (include() ? "check" : "plus"),
			on: include,
			variant: "quiet",
			size: "sm",
			title: "Send all comments before your message in this session",
			actions: { click: "comments.include" },
			onAction: () => {
				if (ctx !== context) return;
				const enabled = !include.peek();
				storage().setIncludeComments(ctx.sessionManager.getSessionId(), enabled);
				include.set(enabled);
				updateHook();
			},
		});

		const retryButton = new UiNode("button", {
			key: "retry-comments",
			text: "Retry message",
			size: "sm",
			title: "Resend the unsent message with all current comments",
			actions: { click: "comments.retry" },
			onAction: () => {
				const draft = failed.get(ctx.sessionManager.getSessionId());
				if (ctx === context && draft) void submit(ctx, draft);
			},
		});

		const discard = new UiNode("button", {
			key: "discard-message",
			title: "Discard the unsent message and keep the comments",
			icon: "x",
			size: "sm",
			variant: "quiet",
			actions: { click: "comments.discard" },
			onAction: () => {
				const session = ctx.sessionManager.getSessionId();
				if (ctx !== context || pending.has(session)) return;
				failed.delete(session);
				retry.set(false);
			},
		});

		const root = new UiNode("row", {
			justify: "end",
			align: "center",
			gap: "sm",
			children: [() => retry() && [retryButton, discard], toggle, control, backdrop],
		});
		mounted = root;
		root.onDispose(() => {
			// A redraw can retire the dock before its replacement exists. Restore only the
			// button here; the dialog belongs to the session, not to this widget.
			queueMicrotask(() => {
				if (context !== ctx || mounted !== root) return;
				mountWidget(ctx);
			});
		});
		return root;
	}

	function mountWidget(ctx: ExtensionContext): void {
		ctx.ui.setWidget("omp-comments", () => button(ctx), { placement: "belowEditor" });
	}

	const sessionChanged = (_event: unknown, ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		cancel();
		context = ctx;
		const session = ctx.sessionManager.getSessionId();
		include.set(storage().includesComments(session));
		retry.set(failed.has(session));
		updateHook();
		mountWidget(ctx);
		refresh();
	};

	pi.registerCommand("comments", {
		description: "Review, edit and send comments",
		handler: async (_args, ctx) => open(ctx),
	});

	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive" || ctx.agent.kind !== "main" || !include() || !count()) return;
		const session = ctx.sessionManager.getSessionId();
		if (session !== currentSession() || active || pending.has(session) || failed.has(session)) return;
		// Keep local commands, shell input and explicit queue controls on their ordinary paths.
		if (/^(?:[/!]|\$\$?\s|=>)/.test(event.text.trimStart())) return;
		await submit(ctx, { text: event.text, images: event.images });
		return { handled: true };
	});

	pi.on("session_start", sessionChanged);
	pi.on("session_switch", sessionChanged);
	pi.on("session_branch", sessionChanged);
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		context = undefined;
		updateHook();
		cancel();
		// A pending admission may still settle; retain the connection until process exit.
	});
}
