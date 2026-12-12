import { Database } from "bun:sqlite";
import { isAbsolute, relative, sep } from "node:path";

const MAX_ID_LENGTH = 256;
const MAX_SELECTION_CHARS = 64000;
/** Longer wire strings are no real path, host, directory or title, so the boundary rejects them. */
const MAX_FIELD_LENGTH = 4096;
/** A longer source value is cut with an ellipsis to keep its label short. */
const MAX_SOURCE_VALUE = 256;
const STRING_FIELDS = ["path", "lang", "host", "rev", "cwd", "title"] as const;
const KINDS = new Set<unknown>(["file", "git", "terminal", "chat"]);
/** The notes columns without the legacy CHECK that required a comment, so a note can hold only images. */
const NOTES_COLUMNS = `session TEXT NOT NULL, id TEXT NOT NULL, capture TEXT NOT NULL, comment TEXT NOT NULL,
	revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, PRIMARY KEY(session, id)`;

const MESSAGES = {
	"invalid-record": "The selection was not received intact. Press Alt+C again",
	"selection-too-long": "The selection exceeds 64,000 characters. Make a shorter selection",
	"unknown-source":
		"The selection comes from an unknown source. Install the same Stencil Highlighter version in Tern and OMP",
	"invalid-source": "The selection's source details are invalid. Press Alt+C again",
} as const;

export type CaptureErrorCode = keyof typeof MESSAGES;

export interface LineRange {
	from: number;
	to: number;
}

/** What every source kind carries: the source pane, its title at capture, and its working directory. */
interface PaneFields {
	pane?: number;
	title?: string;
	cwd?: string;
}

export type CaptureSource =
	| (PaneFields & { kind: "file"; path: string; lines?: LineRange; lang?: string; dirty?: boolean; host?: string })
	| (PaneFields & { kind: "git"; path: string; lang?: string; rev?: string; diff?: boolean })
	| (PaneFields & { kind: "terminal" })
	| (PaneFields & { kind: "chat" });

export interface CaptureRecord {
	v: 1;
	id: string;
	source: CaptureSource;
	text: string;
	clipped: boolean;
}

export interface Note {
	id: string;
	session: string;
	capture: CaptureRecord;
	comment: string;
	imageCount: number;
	revision: number;
}

/** An attached image: its media type and its base64-encoded bytes. */
export interface CommentImage {
	mimeType: string;
	data: string;
}

export interface ComposerMessage {
	text: string;
	images?: readonly CommentImage[];
}

/** The batch text alone, or the text and then every image in the order of its `[Image #N]` markers. */
export type BatchMessage =
	| string
	| ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[];

/**
 * Live chat names by pane id, and the ids of the captures made in this OMP process. A stored pane id
 * from an earlier process can name another pane now, so only these captures use the live names.
 */
export interface ChatTitles {
	names: ReadonlyMap<number, string>;
	live: ReadonlySet<string>;
}

type Row = { id: string; session: string; capture: string; comment: string; imageCount: number; revision: number };

/** A rejected capture record; `code` tells the reasons apart. */
export class CaptureError extends Error {
	constructor(readonly code: CaptureErrorCode) {
		super(MESSAGES[code]);
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optional(value: unknown, valid: (value: unknown) => boolean): boolean {
	return value === undefined || valid(value);
}

function isText(value: unknown): boolean {
	return typeof value === "string" && value.length <= MAX_FIELD_LENGTH;
}

function isLineRange(value: unknown): boolean {
	if (!object(value) || !Number.isSafeInteger(value.from) || !Number.isSafeInteger(value.to)) return false;
	return Number(value.from) >= 1 && Number(value.to) >= Number(value.from);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new CaptureError("invalid-record");
	}
}

function assertSource(source: unknown): asserts source is CaptureSource {
	if (!object(source)) throw new CaptureError("invalid-record");
	if (!KINDS.has(source.kind)) throw new CaptureError("unknown-source");
	const strings = STRING_FIELDS.every(key => optional(source[key], isText));
	const pane = optional(source.pane, value => Number.isSafeInteger(value) && Number(value) >= 0);
	const dirty = optional(source.dirty, value => typeof value === "boolean");
	const diff = optional(source.diff, value => typeof value === "boolean");
	const lines = optional(source.lines, isLineRange);
	const located = source.kind !== "file" && source.kind !== "git";
	const path = located || (typeof source.path === "string" && source.path !== "");
	if (!strings || !pane || !dirty || !diff || !lines || !path) throw new CaptureError("invalid-source");
}

function assertCapture(value: unknown): asserts value is CaptureRecord {
	if (!object(value) || value.v !== 1 || typeof value.clipped !== "boolean") throw new CaptureError("invalid-record");
	// The id becomes a SQLite key and a native node key.
	const { id, text } = value;
	if (typeof id !== "string" || !id.trim() || id.length > MAX_ID_LENGTH) throw new CaptureError("invalid-record");
	if (typeof text !== "string" || text === "") throw new CaptureError("invalid-record");
	let characters = 0;
	for (const _ of text) if (++characters > MAX_SELECTION_CHARS) throw new CaptureError("selection-too-long");
	assertSource(value.source);
}

/** Validate the boundary without normalizing the captured quote. */
export function parseCapture(value: unknown): CaptureRecord {
	const record = typeof value === "string" ? parseJson(value) : value;
	assertCapture(record);
	return record;
}

/** `:5` for one line, `:3-4` for several, nothing when the lines are unknown. */
export function lineRange(lines: LineRange | undefined): string {
	if (!lines) return "";
	return lines.to === lines.from ? `:${lines.from}` : `:${lines.from}-${lines.to}`;
}

/** One value from untrusted text: control characters become spaces, whitespace runs one space, the length capped. */
function clean(value: string): string {
	const flat = value
		.replace(/\p{Cc}/gu, " ")
		.replace(/\s+/g, " ")
		.trim();

	const characters = Array.from(flat);
	if (characters.length <= MAX_SOURCE_VALUE) return flat;
	return `${characters.slice(0, MAX_SOURCE_VALUE - 1).join("")}…`;
}

/** The chat's name: the live tab or pane name for a capture of this process, else the captured title, else "". */
export function chatName(capture: CaptureRecord, titles?: ChatTitles): string {
	const { pane, title } = capture.source;
	const live = pane !== undefined && titles?.live.has(capture.id) ? titles.names.get(pane) : undefined;
	return clean(live ?? "") || clean(title ?? "");
}

/** A local path strictly inside `cwd` becomes the rest after it; any other path stays as it is. */
function relativePath(path: string, cwd: string | undefined): string {
	if (!cwd) return path;
	const rest = relative(cwd, path);
	const inside = rest && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
	return inside ? rest : path;
}

/** The commit a git capture shows, by its abbreviated id, or the working tree. */
export function revision(rev: string | undefined): string {
	const id = clean(rev ?? "");
	return id ? `commit ${Array.from(id).slice(0, 12).join("")}` : "working tree";
}

/** The source as plain text for tooltips, accessibility labels and the terminal fallback. */
export function sourceLabel(capture: CaptureRecord, titles?: ChatTitles): string {
	const { source } = capture;
	if (source.kind === "terminal") {
		const directory = clean(source.cwd ?? "");
		return directory ? `Terminal in ${directory}` : "Terminal";
	}

	if (source.kind === "chat") {
		const name = chatName(capture, titles);
		return name ? `Chat · ${name}` : "Chat";
	}

	const path = clean(source.path);
	if (source.kind === "git") {
		const view = source.diff ? "Git diff" : "Git";
		const line = path ? `${view} · ${path}` : view;
		return `${line} · ${revision(source.rev)}`;
	}

	const host = clean(source.host ?? "");
	let line = path ? `File · ${path}${lineRange(source.lines)}` : "File";
	if (host) line += ` on ${host}`;
	return source.dirty ? `${line} · unsaved` : line;
}

/** Attribute values are cleaned before escaping so only generated quotes delimit them. */
function attribute(name: string, value: string): string {
	const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return `${name}="${escaped}"`;
}

function info(capture: CaptureRecord, cwd: string, titles: ChatTitles | undefined): string {
	const { source } = capture;
	const lang = source.kind === "file" || source.kind === "git" ? (source.lang ?? "") : "";
	let label = lang && !/[^\w+.-]/.test(lang) ? lang : "text";
	if (source.kind === "file") {
		const host = clean(source.host ?? "");
		const path = clean(host ? source.path : relativePath(source.path, cwd));
		if (path) label += ` ${attribute("file", `${path}${lineRange(source.lines)}`)}`;
		if (host) label += ` ${attribute("host", host)}`;
		if (source.dirty) label += " unsaved";
	} else if (source.kind === "git") {
		const path = clean(relativePath(source.path, cwd));
		const rev = clean(source.rev ?? "");
		if (path) label += ` ${attribute("git", path)}`;
		if (rev) label += ` ${attribute("rev", rev)}`;
		if (source.diff) label += " diff";
	} else if (source.kind === "terminal") {
		const directory = clean(source.cwd ?? "");
		if (directory) label += ` ${attribute("terminal", directory)}`;
	} else {
		const name = chatName(capture, titles);
		if (name) label += ` ${attribute("chat", name)}`;
	}

	if (capture.clipped) label += " clipped";
	return label;
}

function entry({ capture, comment }: Note, markers: string, cwd: string, titles: ChatTitles | undefined): string {
	const label = info(capture, cwd, titles);
	// CommonMark forbids backticks anywhere in a backtick fence's info string.
	const character = label.includes("`") ? "~" : "`";
	const runs = character === "`" ? /`+/g : /~+/g;
	let longest = 2;
	for (const run of capture.text.matchAll(runs)) longest = Math.max(longest, run[0].length);
	const fence = character.repeat(longest + 1);
	const newline = capture.text.endsWith("\n") ? "" : "\n";
	const quoted = `${fence}${label}\n${capture.text}${newline}${fence}\n${comment}`;
	if (!markers) return quoted;
	return comment ? `${quoted}\n${markers}` : `${quoted}${markers}`;
}

/**
 * The message for the agent. `cwd` is the OMP session's directory, against which local paths become
 * relative. One blank line separates entries; each quote precedes its unchanged comment. An entry with
 * images ends with a line of their `[Image #N]` markers, numbered across the batch in image order.
 */
export function formatBatch(notes: readonly Note[], cwd: string, titles?: ChatTitles): string {
	let image = 0;
	const markers = (count: number) => Array.from({ length: count }, () => `[Image #${++image}]`).join(" ");
	return notes.map(note => entry(note, markers(note.imageCount), cwd, titles)).join("\n\n");
}

/** Whether the notes table still has the CHECK from before images, which rejects an image-only note. */
function legacyNotes(db: Database): boolean {
	const table = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get() as {
		sql: string;
	};

	return table.sql.includes("CHECK");
}

export class BatchCleanupError extends Error {
	constructor(cause: unknown) {
		super("Message queued, but the sent comments could not be removed. Check Comments before sending again.", {
			cause,
		});
	}
}

export class CommentStore {
	readonly db: Database;

	constructor(filename: string) {
		this.db = new Database(filename, { create: true });
		this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS include_comments (session TEXT PRIMARY KEY NOT NULL);
			CREATE TABLE IF NOT EXISTS captures (session TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(session, id));
			CREATE TABLE IF NOT EXISTS notes (${NOTES_COLUMNS});`);
		this.migrate();
		// Earlier versions delete notes without foreign keys, so after a downgrade images can outlive their notes.
		this.db.exec(`PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS images (
				session TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL,
				PRIMARY KEY(session, id, position),
				FOREIGN KEY(session, id) REFERENCES notes(session, id) ON DELETE CASCADE);
			DELETE FROM images WHERE NOT EXISTS (SELECT 1 FROM notes WHERE notes.session = images.session AND notes.id = images.id);`);
	}

	includesComments(session: string): boolean {
		return Boolean(this.db.query("SELECT 1 FROM include_comments WHERE session = ?").get(session));
	}

	setIncludeComments(session: string, enabled: boolean): void {
		const sql = enabled
			? "INSERT OR IGNORE INTO include_comments VALUES (?)"
			: "DELETE FROM include_comments WHERE session = ?";
		this.db.query(sql).run(session);
	}

	hasCapture(session: string, id: string): boolean {
		return Boolean(this.db.query("SELECT 1 FROM captures WHERE session = ? AND id = ?").get(session, id));
	}

	/** Cancellation, and a blank comment without images, never enter either table. */
	accept(
		session: string,
		capture: CaptureRecord,
		comment: string | undefined,
		images: readonly CommentImage[] = [],
	): boolean {
		if (comment === undefined || (!comment.trim() && !images.length)) return false;
		return this.db.transaction(() => {
			if (this.hasCapture(session, capture.id)) return false;
			this.db.query("INSERT INTO captures(session, id) VALUES (?, ?)").run(session, capture.id);
			this.db
				.query("INSERT INTO notes(session, id, capture, comment, created) VALUES (?, ?, ?, ?, ?)")
				.run(session, capture.id, JSON.stringify(capture), comment, Date.now());

			this.attach(session, capture.id, images);
			return true;
		})();
	}

	count(session: string): number {
		return (
			this.db.query("SELECT count(*) AS count FROM notes WHERE session = ?").get(session) as { count: number }
		).count;
	}

	list(session: string): Note[] {
		return (
			this.db
				.query(
					"SELECT id, session, capture, comment, (SELECT count(*) FROM images WHERE images.session = notes.session AND images.id = notes.id) AS imageCount, revision FROM notes WHERE session = ? ORDER BY created, rowid",
				)
				.all(session) as Row[]
		).map(row => ({ ...row, capture: JSON.parse(row.capture) as CaptureRecord }));
	}

	/** A note's images in their order. */
	images(session: string, id: string): CommentImage[] {
		return this.db
			.query("SELECT mime AS mimeType, data FROM images WHERE session = ? AND id = ? ORDER BY position")
			.all(session, id) as CommentImage[];
	}

	/**
	 * Omitted images stay as they are; passed images replace the attached ones. A change to either
	 * raises the revision, and a blank comment without images deletes the note.
	 */
	update(session: string, id: string, comment: string, images?: readonly CommentImage[]): void {
		this.db.transaction(() => {
			const stored = this.db.query("SELECT comment FROM notes WHERE session = ? AND id = ?").get(session, id) as {
				comment: string;
			} | null;

			if (!stored) return;
			const count = images?.length ?? this.imageCount(session, id);
			if (!comment.trim() && !count) {
				this.delete(session, id);
				return;
			}

			const replaced = images !== undefined && !this.holds(session, id, images);
			if (replaced) {
				this.db.query("DELETE FROM images WHERE session = ? AND id = ?").run(session, id);
				this.attach(session, id, images);
			}

			if (!replaced && comment === stored.comment) return;
			this.db
				.query("UPDATE notes SET comment = ?, revision = revision + 1 WHERE session = ? AND id = ?")
				.run(comment, session, id);
		})();
	}

	delete(session: string, id: string): void {
		this.db.query("DELETE FROM notes WHERE session = ? AND id = ?").run(session, id);
	}

	/** The notes and their images in marker order, read in one transaction so no concurrent edit splits them. */
	snapshot(session: string): { notes: Note[]; images: CommentImage[] } {
		return this.db.transaction(() => ({
			notes: this.list(session),
			images: this.db
				.query(
					"SELECT images.mime AS mimeType, images.data FROM images JOIN notes USING (session, id) WHERE session = ? ORDER BY notes.created, notes.rowid, images.position",
				)
				.all(session) as CommentImage[],
		}))();
	}

	/** Deleting a note deletes its images through the foreign key. */
	removeAdmitted(notes: readonly Note[]): void {
		this.db.transaction(() => {
			for (const note of notes)
				this.db
					.query("DELETE FROM notes WHERE session = ? AND id = ? AND revision = ?")
					.run(note.session, note.id, note.revision);
		})();
	}

	close(): void {
		this.db.close();
	}

	/** Rebuild a notes table from before images without its comment CHECK, keeping rowids for the order. */
	private migrate(): void {
		if (!legacyNotes(this.db)) return;
		this.db
			.transaction(() => {
				// Another OMP process may have migrated the table before this one took the write lock.
				if (!legacyNotes(this.db)) return;
				this.db.exec(`CREATE TABLE notes_migrated (${NOTES_COLUMNS});
					INSERT INTO notes_migrated(rowid, session, id, capture, comment, revision, created)
						SELECT rowid, session, id, capture, comment, revision, created FROM notes;
					DROP TABLE notes;
					ALTER TABLE notes_migrated RENAME TO notes;`);
			})
			.immediate();
	}

	private imageCount(session: string, id: string): number {
		return (
			this.db.query("SELECT count(*) AS count FROM images WHERE session = ? AND id = ?").get(session, id) as {
				count: number;
			}
		).count;
	}

	private attach(session: string, id: string, images: readonly CommentImage[]): void {
		const insert = this.db.query("INSERT INTO images(session, id, position, mime, data) VALUES (?, ?, ?, ?, ?)");
		for (const [position, { mimeType, data }] of images.entries())
			insert.run(session, id, position, mimeType, data);
	}

	/** Whether the note holds exactly these images, compared in SQLite without reading the stored bytes back. */
	private holds(session: string, id: string, images: readonly CommentImage[]): boolean {
		if (this.imageCount(session, id) !== images.length) return false;
		const match = this.db.query(
			"SELECT 1 FROM images WHERE session = ? AND id = ? AND position = ? AND mime = ? AND data = ?",
		);

		return images.every(
			({ mimeType, data }, position) => match.get(session, id, position, mimeType, data) !== null,
		);
	}
}

/**
 * `send` must resolve on queue admission, not turn completion; rejection preserves the snapshot. A batch
 * without images stays one string. OMP joins all text blocks of a message with newlines and puts every
 * image after them, so the batch is one text block whose markers count the image blocks that follow it.
 */
export async function sendBatch(
	store: CommentStore,
	session: string,
	send: (message: BatchMessage) => Promise<void>,
	cwd: string,
	titles?: ChatTitles,
	draft?: ComposerMessage,
): Promise<number> {
	const { notes, images } = store.snapshot(session);
	if (!notes.length && !draft) return 0;
	let text = formatBatch(notes, cwd, titles);
	if (draft) {
		const offset = images.length;
		const count = draft.images?.length ?? 0;
		let tail = draft.text;
		if (offset && count) {
			// Only the new message's local image numbers move. Captured quotes are immutable.
			tail = tail.replace(/(<IMG id="|\[Image #)([1-9]\d*)(?="|,|\])/g, (match, prefix, id) =>
				Number(id) <= count ? `${prefix}${Number(id) + offset}` : match,
			);
		}

		if (tail.trim()) text = text ? `${text}\n\n${tail}` : tail;
		if (draft.images) images.push(...draft.images);
	}

	if (!text && !images.length) return 0;
	const blocks = images.map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data }));
	await send(blocks.length ? [{ type: "text", text }, ...blocks] : text);
	try {
		store.removeAdmitted(notes);
	} catch (cause) {
		throw new BatchCleanupError(cause);
	}

	return notes.length;
}
