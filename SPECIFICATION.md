# Stencil Highlighter — schematic design specification

| Item            | Version or status                                 |
| --------------- | ------------------------------------------------- |
| Project         | 0.6.0                                             |
| Supported OMP   | `^19.2.0` (19.2.0 to below 20.0.0)                |
| Development SDK | OMP 19.5.1                                        |
| Verified Tern   | 0.9.35; a minimum Tern version is not established |

Stencil Highlighter adds a comment to a selection in Tern and passes it to the OMP extension. The OMP extension is part of this repository. Its Comments dialog is a standard SDK overlay with files on the left and comments in the center. Editing keeps the same popup width.

## 1. Problem

The user reads a file, terminal output or an agent reply. They want to leave a remark about a specific place. They select text, press the capture shortcut, write a comment and carry on working. Comments accumulate in the Comments dialog. They go to the agent as one batch, and only on an explicit user command. Section 9 lists the keys.

The success criterion has two parts. Getting from a selection to a saved comment takes one shortcut, one text entry and Enter. The quote and the file location match what the user selected.

## 2. Invariants

| No. | Rule                                                                                             | Why                                                                                 |
| --- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| I1  | The quote is the exact selected text; for a file, the path and lines are given if they are known | Without the location, the agent cannot identify the commented place                 |
| I2  | A remote file is never re-read by path on the computer running the window                        | A local path may point to a different file                                          |
| I3  | An unsaved buffer is the source of truth; a batch attribute marks that the file is not saved     | The user comments on what they see                                                  |
| I4  | Nothing is stored before Enter                                                                   | Escape must not leave garbage behind                                                |
| I5  | Nothing is sent to the agent automatically                                                       | Sending is a separate user decision                                                 |
| I6  | The draft in the OMP input field is not changed                                                  | A comment must not spoil a message the user has started                             |
| I7  | Invented text is never saved; on any doubt, capture aborts with a clear reason                   | An error is better than a wrong quote                                               |
| I8  | Only standard Tern components and tokens; not a single custom color value                        | Colors come from the active theme and the system contrast and transparency settings |

## 3. Components and placement

```mermaid
flowchart LR
  subgraph Client["Computer running the Tern window"]
    W["Tern window"] --> A["Stencil Highlighter plugin<br/>window.luau, Alt+C"]
    A --> C[("Clipboard<br/>xclip / wl-paste / pbpaste / PowerShell")]
  end
  subgraph Host["Server: Tern daemon and OMP"]
    P["Panes: file, terminal, OMP"]
    O["OMP session"] --> E["Extension<br/>stencil-highlighter"]
    E --> D[("comments.db")]
    E --> G["Agent"]
  end
  A -- "selection and pane state" --> P
  A -- "comments.add, CaptureRecord v1" --> E
  E -- "only on the “Send all” command" --> G
```

| Component                  | Runs on                              | Responsibility                                                                                      |
| -------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Stencil Highlighter plugin | The computer running the Tern window | The only component with access to the selection, the focus and the window layout                    |
| OMP extension              | The OMP host                         | Stores comments, shows the input field and the Comments dialog, and builds the message to the agent |

The plugin reaches the OMP extension through an event. The event goes to the extension's Comments button in a right-aligned keyed widget below the OMP editor of the same tab. The extension does not replace or chain the composer.

OMP clears widgets before asking extensions whether a session switch may proceed. If another extension cancels the switch, Stencil Highlighter restores its keyed widget in the original session, including when that extension runs first. A cancelled switch must not leave capture unavailable or require an OMP restart.

| Link    | Value            |
| ------- | ---------------- |
| Event   | `comments.add`   |
| Payload | CaptureRecord v1 |

## 4. Scenarios

| No. | Scenario                        | Source                                        | Expected result                                              |
| --- | ------------------------------- | --------------------------------------------- | ------------------------------------------------------------ |
| S1  | Comment on code in an open file | File, source text mode                        | Quote, path, lines `:10-14`, language                        |
| S2  | Comment from a file preview     | Pop-up preview                                | As S1; the preview is pinned next to OMP                     |
| S3  | Comment on rendered Markdown    | File, `rendered` mode                         | Source text of the selection with line numbers, per D1       |
| S4  | Comment on command output       | Terminal                                      | Quote and working directory                                  |
| S5  | Comment on a chat selection     | OMP chat                                      | Exact rendered quote; no guessing of the author              |
| S6  | Viewing and editing comments    | Badge, `/comments`, Alt+C without a selection | Existing Comments dialog                                     |
| S7  | Sending a batch                 | Comments dialog                               | One message to the agent; if the agent is busy, it is queued |
| S8  | Capture is impossible           | Any                                           | Notification with a specific reason; no comment              |
| S9  | Comment on a diff or a commit   | Git view with an open file                    | Quote, path, language, commit id, diff flag; no line numbers |

## 5. Main flow

The wireframes show layout, not color. The active Tern theme sets the colors. Each annotation names the SDK token or standard component that styles the element.

**Frame 1. Selection.** The user selects text in a file, preview, terminal or chat.

```text
┌─ OMP ─────────────────────┬─ window.luau ─────────────────────────┐
│ …agent reply…             │  9  local function run(cx)            │
│                           │ 10  ░░local session = cx.session░░░░░ │  ░ selection (--tv-sel)
│                           │ 11  ░░░░if not session then░░         │
│                           │ 12      return                        │
│ ╭───────────────────────╮ │                                       │
│ │ draft…                │ │                                       │
│ ╰───────────────────────╯ │                                       │
│                     [✉ 2] │                                       │  Right-aligned Comments widget below the draft
└───────────────────────────┴───────────────────────────────────────┘
```

**Frame 2. Capture.** Stencil Highlighter captures the text and the source. For a preview, the plugin pins the same block to the right of OMP. This step has no visible interface.

**Frame 3. Comment field.** A standard Tern overlay without a title opens in the center of the window. The key legend under the wireframe is for the reader of this specification. The screen shows no hint.

```text
┌───────────────────────────────────────────────────────────────────┐
│                        (Tern overlay scrim)                       │
│                                                                   │
│          ╭──────────────────────────────────────────────╮         │  overlay card:
│          │ │Comment…                                    │         │  background and ring — Tern
│          │                                              │         │  placeholder (--t4)
│          ╰──────────────────────────────────────────────╯         │  caret (--tv-cur, else --accent)
│                                                                   │
└───────────────────────────────────────────────────────────────────┘
   Enter — save · Shift+Enter — new line · Esc — cancel
```

**Frame 4. Saved.** The field closes, and focus returns. The badge counter goes up by one.

```text
[✉ 2] → [✉ 3]
```

```mermaid
sequenceDiagram
  actor U as User
  participant T as Tern window
  participant A as Stencil Highlighter
  participant E as OMP extension
  U->>T: selects text
  U->>A: Alt+C
  A->>T: reads selection, path, host, buffer
  alt capture is impossible
    A-->>U: notification with the reason
  else text obtained
    A->>A: checks that the selection has not changed
    A->>T: pins the preview next to OMP (S2 only)
    A->>E: comments.add (CaptureRecord v1)
    E-->>U: “Comment…” field in the center
    alt Enter, text not empty
      E->>E: saves the quote and the comment
      E-->>U: field closed, button counter +1
    else Esc, empty input, session change
      E-->>U: field closed, nothing saved
    end
  end
```

## 6. Selection capture

```mermaid
flowchart TD
  K["Alt+C"] --> T{"Active pane type"}
  T -- "chat, terminal" --> S["Pane selection"] --> R
  T -- "git" --> GS["Pane selection, open file,<br/>selected commit"]
  GS --> GV{"A file is open, and the working tree<br/>or one commit is selected?"}
  GV -- "no" --> X4["Error naming what to open or select"]
  GV -- "yes" --> R
  T -- "file" --> F["Path, host, unsaved flag, selection"]
  F --> M{"One contiguous range?"}
  M -- "no" --> X1["Error: keep a single range"]
  M -- "yes" --> B{"Can the exact text be assembled<br/>from the pane's buffer lines?"}
  B -- "yes" --> SL["Slice by byte offsets<br/>and line numbers"]
  B -- "no: mixed LF/CRLF,<br/>reversed range with unknown line endings,<br/>line > 64,000 characters" --> CP["Standard copy, clipboard,<br/>byte-length check"]
  SL --> V{"Same file and selection?"}
  CP --> V
  V -- "no" --> X2["Error naming what changed:<br/>focus, file, selection"]
  V -- "yes" --> R["CaptureRecord v1"]
  R --> Q{"How many OMP sessions are in the tab?"}
  Q -- "0" --> X3["Error: no OMP session"]
  Q -- "1 or the last active one" --> I["Comment field"]
  Q -- "several" --> PK["Recipient choice"] --> I
```

Capture reads the text from the buffer lines of the active pane. These lines are the source text, including unsaved edits and remote files. Capture does not read the editor accessibility tree. That path requires a focused editor node. Rendered Markdown uses a different field and has no such node, so capture through the accessibility tree always fails there. In large files, the node holds only the visible chunk, not the start of the file.

A selected file pane can leave the tab focus on OMP. If the active chat has no selection, the plugin searches the tab for a single selected file pane. It focuses that pane through the SDK before capture. The search excludes other tabs and parked or terminated panes. Several selected files are not resolved by guessing.

A git view copies only its code column. The quote has no line numbers and no plus or minus markers, so a diff quote mixes removed and added lines. Capture therefore adds no line range. It names the open file, the selected commit when there is one, and a diff flag when the view shows a diff. Tern does not tell staged from unstaged changes, so a working tree capture names neither.

## 7. States

```mermaid
stateDiagram-v2
  state "Idle" as Idle
  state "Capture" as Capture
  state "Error" as Error
  state "Recipient choice" as Pick
  state "Comment input" as Input
  state "Comments dialog" as Collection
  state "Comment editing" as Detail
  state "Sending" as Sending
  [*] --> Idle
  Idle --> Capture: Alt+C with a selection
  Idle --> Collection: Alt+C without a selection, badge, /comments
  Capture --> Error: check failed
  Error --> Idle
  Capture --> Pick: several OMP sessions
  Pick --> Input: session chosen
  Pick --> Idle: Esc
  Capture --> Input: recipient known
  Input --> Idle: Enter, text or images present, comment saved
  Input --> Idle: Esc, empty input, session change
  Collection --> Detail: click on a comment, Enter, “Edit”
  Detail --> Collection: Esc, “Back to list”, deletion
  Collection --> Sending: Ctrl+Enter or “Send all”
  Sending --> Idle: batch accepted
  Sending --> Collection: error or acceptance not confirmed
  Collection --> Idle: Esc
```

A new valid capture closes the Comments dialog or its detail sheet and keeps the current edits. It then opens input for a new comment. An invalid or already saved capture does not close the dialog.

A repeated capture while the comment field is open does not open a second field. It keeps the unsaved input of the open field. Tern shows an information notification instead. A repeated capture that still reaches OMP while the field is open gets a warning.

| Message                           | Text                                                             |
| --------------------------------- | ---------------------------------------------------------------- |
| Information on a repeated capture | Finish the current comment, second line Enter saves, Esc cancels |
| Warning on a repeated capture     | Finish the current comment: Enter saves, Esc cancels             |

## 8. Errors and texts

A capture error appears as a standard Tern notification at the bottom center of the window.

```text
                 ╭──────────────────────────────────────────────╮
                 │ ⚠  Could not read the selection              │  error icon and tone (--bad)
                 │    The selection changed during capture.     │  mono detail line
                 │    Press Alt+C again                         │
                 ╰──────────────────────────────────────────────╯
```

Capture check errors share one notification title. Hand-off errors have their own titles. The second line states one reason and one action. The plugin log records the same reason as a warning. Every file-capture failure also carries a stable reason code, which the tests check instead of the text.

| Part                                | Text                                        |
| ----------------------------------- | ------------------------------------------- |
| Title of every capture check error  | Could not read the selection                |
| Title of a failed hand-off          | Could not pass the selection to the session |
| Title of a failed Comments hand-off | Could not open Comments                     |

| Reason               | Code                  | Check                                                                                        | Title                                                   | Second line                                                                                                                             |
| -------------------- | --------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Several ranges       | `several-selections`  | more than one range is selected in the file, at the start or during capture                  | Could not read the selection                            | Make one continuous selection                                                                                                           |
| Focus moved          | `focus-left`          | the active pane is no longer the source file                                                 | Could not read the selection                            | Focus left the file. Return to it and press Alt+C again                                                                                 |
| File changed         | `file-switched`       | different path or host                                                                       | Could not read the selection                            | The pane shows a different file now. Make the selection again                                                                           |
| Buffer changed       | `file-changed`        | the byte size, line count or unsaved flag changed                                            | Could not read the selection                            | The file changed during capture. Press Alt+C again                                                                                      |
| Selection moved      | `selection-changed`   | the bounds changed                                                                           | Could not read the selection                            | The selection changed during capture. Press Alt+C again                                                                                 |
| No clipboard program | `no-clipboard-reader` | the fallback path is needed, but `xclip` / `wl-paste` / `pbpaste` / PowerShell was not found | Could not read the selection                            | No clipboard reader found. Install pbpaste (macOS), wl-paste (Wayland), xclip (X11) or PowerShell (Windows). The clipboard is unchanged |
| Wrong text copied    | `copy-mismatch`       | the byte length of the copied text does not equal the selected range                         | Could not read the selection                            | The copied text does not match the selection. The selection was not added                                                               |
| Internal error       | `internal`            | Tern API exception during a recheck of the clipboard fallback                                | Could not read the selection                            | Internal capture error: ‹exception text›                                                                                                |
| No file in git view  | none                  | the git view has a selection but no open file                                                | Could not read the selection                            | Open a file in the git view and select its code                                                                                         |
| No git revision      | none                  | the git view selects neither the working tree nor exactly one commit                         | Could not read the selection                            | Select the working tree or one commit in the git view                                                                                   |
| Pane closed          | none                  | the preview closed before hand-off                                                           | Could not pass the selection to the session             | The source file is no longer available in this tab                                                                                      |
| No OMP session       | none                  | the tab has no session with the OMP extension                                                | No OMP session available in this tab                    | Open OMP with the stencil-highlighter extension                                                                                         |
| No Comments button   | none                  | the session has no Comments button                                                           | Stencil Highlighter extension not found in this session | Open OMP with the stencil-highlighter extension and press Alt+C again                                                                   |

The Comments dialog is a standard SDK overlay with two manually composed `list/item` columns, not the SDK `Collection` component. The left list shows files with counters. The center list shows exactly one row per comment. Each row holds the comment text and the file location, without a second quote line. The shared list primitive gives both lists the same row heights and top padding. There is no separate vertical divider. One file entry groups all of its ranges. Files with identical names are distinguished by path. Remote hosts are not mixed with local ones. Terminal and chat are separate sources. The all-sources entry shows the whole batch. When the width is insufficient, the SDK wraps the columns.

Clicking a comment opens the detail sheet, a large centered modal popup. Enter and the edit action open it too. The sheet has a header row with the location and an Esc keycap, then the quote, then the comment editor, then a footer bar with the delete control. The terminal fallback uses the same quote-first order. Focus stays on the editor. The sheet has no quote, comment or new-line labels. The editor has a three-line minimum and scrolls after eight lines.

A saved local file up to 1 MiB gets context lines. After an unambiguous check of the exact quote, the sheet shows two lines before and after the range. The SDK code marks highlight the marked lines. A modified, unsaved, remote, clipped or unavailable source shows only the exact saved quote. The context changes neither storage nor sending.

Comment changes save automatically. Esc and the back-to-list action return to the previous file. Deleting a comment selects the next comment of the same file filter. Deleting the last comment of a file removes the file from the navigation. The send-all action exists only in the Comments dialog and sends the whole batch.

Both editors accept multiple images, with or without text. Use the paperclip for the system picker or Ctrl+O for a path on the OMP host. The local paste command targets the open comment field only. Images are stored with the comment, not in the capture or the message draft. A thumbnail opens the Tern viewer; its remove control appears on hover or keyboard selection. The list shows a count, not the thumbnails. An empty comment has neither nonblank text nor images. Leaving an editor cancels its pending imports.

| Element                      | Literal                  |
| ---------------------------- | ------------------------ |
| Comments dialog lists        | `list/item`              |
| Detail sheet                 | `overlay`, `size: "lg"`  |
| Location row example         | `audit.md:9`             |
| Marked line highlighting     | `code.marks`             |
| All-sources entry            | All sources              |
| Edit action                  | Edit                     |
| Back-to-list action          | Back to list             |
| Send-all action              | Send all                 |
| Labels absent from the sheet | Quote, Comment, new line |

The Include comments toggle beside the counter is off by default and persisted by session id. When on, Enter or Send in the main composer submits the full batch followed by the message and its attachments. With no message, send the batch alone. With no batch, preserve normal composer behavior. Send all never includes the main draft. Only queue admission removes the unchanged comments; rejection preserves the message for editing or retry.

## 9. Keyboard

| Where                | Key                                   | Action                                                               |
| -------------------- | ------------------------------------- | -------------------------------------------------------------------- |
| File, terminal, chat | Alt+C                                 | Capture the selection; without a selection, open the Comments dialog |
| Palette              | “Comment on selection”                | The same, if Alt+C is taken by another binding                       |
| Both editors         | ⌘+V / Ctrl+Shift+V, Ctrl+V            | Paste a local image or text                                          |
|                      | Ctrl+O                                | Enter an image path; Enter attaches, Esc cancels                     |
|                      | Tab / Shift+Tab, Delete               | Select an image, then remove it                                      |
| Comment field        | Enter                                 | Save and close                                                       |
|                      | Shift+Enter                           | New line                                                             |
|                      | Esc                                   | Cancel, even if text has been entered                                |
| Comments dialog      | Enter                                 | Open the selected comment                                            |
|                      | ↑ / ↓, Tab / Shift+Tab, Alt+↓ / Alt+↑ | Next / previous visible comment                                      |
|                      | Ctrl+Enter / ⌘+Enter                  | Send the whole batch, regardless of the file filter                  |
|                      | Esc                                   | Close the Comments dialog                                            |
| Comment editing      | Enter / Shift+Enter                   | New line                                                             |
|                      | Esc                                   | Return to the same list; an empty comment is deleted                 |
|                      | Ctrl+Enter / ⌘+Enter                  | Send nothing                                                         |

## 10. Data and the message to the agent

CaptureRecord v1 goes from Stencil Highlighter to the OMP extension. A source carries only the fields its kind produces. A terminal capture carries no command, because the pane's running or last command need not be the one whose output is selected. A chat capture carries no author, because the SDK names none.

| Field                                           | Value                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `id`                                            | Capture identifier, at most 256 characters                                                                         |
| `v`                                             | Contract version: `1`                                                                                              |
| `source.kind`                                   | `file` · `git` · `terminal` · `chat`                                                                               |
| `source.path`, `lines`, `lang`, `dirty`, `host` | For a file; `lines` is absent if line numbers are unknown; `host` is present when the source is known to be remote |
| `source.path`, `lang`, `rev`, `diff`            | For a git view; `rev` is the selected commit, absent for the working tree; `diff` is true when a diff is shown     |
| `source.cwd`                                    | For any source whose pane reports a working directory                                                              |
| `source.pane`, `source.title`                   | Source pane id and the pane title at capture                                                                       |
| `text`, `clipped`                               | Exact quote of at most 64,000 characters, and the clipping flag                                                    |
| Source string fields                            | At most 4,096 characters each                                                                                      |

The OMP extension rejects a record outside this contract with a stable reason code. The README's wire contract lists the messages.

| Reason codes                                                               |
| -------------------------------------------------------------------------- |
| `invalid-record`, `selection-too-long`, `unknown-source`, `invalid-source` |

One blank line separates entries in the batch. A comment's image markers follow its text on a separate line, numbered across the batch from `[Image #1]`. An image-only comment places its markers directly below the quote. OMP queues the text first, then the image blocks in marker order, in the same message. The snapshot includes all attachments, and an attachment change advances the revision just like an edit to the text.

````text
```luau file="tern/window.luau:10-14"
session
```
User comment

```text terminal="/work"
make: *** [test] Error 1
```
Why does this fail?

```text chat="Review session"
Rendered reply text
```
Agree with this point
````

The opening fence starts with the language and then source attributes. Tern displays only the language in its code head and uses it for syntax highlighting. A local file path strictly inside the OMP session's directory is relative to it; other file paths stay absolute. Remote hosts, unsaved files and clipped quotes add attributes. Chat names follow the README's Source names rules. The unchanged quote comes first, followed directly by the unchanged comment without labels.

Each intentional capture gets a new capture identifier. Several comments can therefore share one quote. Re-sending the same identifier does not duplicate an already saved comment. Cancelled and empty input do not consume an identifier.

Comments are isolated by session identifier and stored in the comment database. Sending sets the delivery mode explicitly. An idle agent gets steering delivery. A busy agent gets follow-up delivery. In both modes, the send call confirms that the message is queued. The window then closes without waiting for the reply. A call without a delivery mode on an idle agent waits for the whole turn. The OMP extension therefore cannot use it. If queueing fails, the comments remain, and the dialog shows the reason after a not-sent prefix. A later execution error belongs to OMP, not to batch acceptance. A send does not delete comments that changed while it was waiting.

| Item             | Value                                                |
| ---------------- | ---------------------------------------------------- |
| Comment database | `<OMP profile>/data/stencil-highlighter/comments.db` |
| Send call        | `sendUserMessage`                                    |
| Delivery option  | `deliverAs`                                          |
| Idle agent       | `deliverAs: "steer"`                                 |
| Busy agent       | `deliverAs: "followUp"`                              |

The README's Batch format section defines attribute order, source-value cleaning, escaping and fence safety. Neither quotes nor comments are normalized.

## 11. Interface built from Tern components

| Element              | Tern component                                                                                   | Details                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Comment field        | Untitled overlay, `anchor: center`, role `stencil-highlighter.comment-input`                     | One outer frame; paperclip, optional thumbnails and placeholder “Comment…”                                 |
| Capture error        | Tern system notification, `error` tone                                                           | Title and one reason line                                                                                  |
| Comments badge       | Right-aligned `message` icon button in a keyed widget below the OMP editor                       | Comment counter; tone `muted` with no comments, `neutral` otherwise                                        |
| Recipient choice     | Tern choice palette                                                                              | “Which session gets the comment?”, or “Open Comments of which session?” without a selection                |
| Comments and editing | SDK overlay with two `list/item` lists; for editing, a large centered popup with code and editor | Identical rows on the left and right; content panel without extra labels; context only on a verified match |

Colors, lines and materials come from the active theme through SDK tokens.

The SDK sets colors, backgrounds, borders, shadows, blur and opacity. The comment field and editor use the same sans-serif UI token and padding. The quote uses the pane's terminal font token. Tern highlights file and Git quotes by language or file extension. Keycaps keep the SDK typography.

The list and detail share a centered popup, the standard header end slot for Esc and a pinned action row at the bottom of the body. The read-only quote precedes the editor in both native Tern and the terminal fallback. Delete is on the left and Done on the right. Done and Esc return to the list without sending.

Rows that name a text size or a pixel height record native measurements from earlier passes. They were not re-measured against the current stylesheet.

| Element                                  | Value                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| UI token for human-readable text         | `--sans`                                                                                               |
| Working collection components            | Manually composed SDK `list/item` columns inside an `overlay`                                          |
| Detail sheet width                       | same as Comments, `size: "lg"`                                                                         |
| Editor height in the detail sheet        | at least three lines; scrolls after eight                                                              |
| Quote font size                          | 11 px                                                                                                  |
| Code line spacing                        | 150%, shared by line height, line numbers and indicator                                                |
| Detail sheet side padding                | 16 px                                                                                                  |
| Footer controls                          | Delete (Ctrl+D), Done (Esc)                                                                            |
| Header Esc tooltip and accessible name   | Back to list (Esc); Back to list                                                                       |
| Comments dialog title                    | Comments                                                                                               |
| Comments dialog Esc slot                 | `end` slot of the SDK overlay                                                                          |
| Comments dialog bottom buttons           | single-line labels lowered by 0.5 design pixels; button bounds and shortcut hints stay in place        |
| Comments dialog side padding             | 16 design pixels for the title and top Esc, the outer list edges and the outermost buttons             |
| Space above and below the footer buttons | 12 px each, close to the density of native pop-ups                                                     |
| List rows                                | 32 px in both columns, same top coordinate                                                             |
| Empty-list hint                          | same 32 px row, 18 px line spacing and optical correction as the first source row on the left          |
| Detail footer label                      | single-line line spacing; the Comments dialog is unchanged                                             |
| Optical label offset                     | 1 px before UI zoom, for list labels, the Comments dialog title and detail text                        |
| Cursor height                            | One editor line, including descenders. The text and paperclip share a vertical center.                 |
| Image tile                               | 84 × 52 design pixels, centered image without cropping. The whole tile opens the viewer.               |
| Remove image                             | Native small button, 22 × 22 design pixels, inset 4 pixels from the top and right edges.               |
| Stylesheet                               | `tern/layout.css`; no color or material declarations; font declarations reference only SDK font tokens |
| Local `!important` rules                 | only the SDK-pinned paddings and negative margins of the action bar; never the button styling          |

## 12. Implementation decisions

The capture scenario is unchanged. The Comments dialog navigation goes from files to comments to editing. It adds no settings.

| No. | Decision                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Rendered Markdown: source text with line numbers                                                                                                              |
| D2  | The clipboard fallback capture is kept; it overwrites the clipboard                                                                                           |
| D3  | The only save confirmation is the counter increment                                                                                                           |
| D4  | The preview is pinned next to OMP, without reopening the file                                                                                                 |
| D5  | The error states the specific reason and the next action                                                                                                      |
| D6  | Standard SDK overlay shell: files on the left, comments in the center, editing on click with a way back; colors, materials, header and buttons belong to Tern |

## 13. Acceptance

Acceptance runs in a real Tern window, not in headless mode.

1. S1, S2, S4 and S5: the capture shortcut opens only the comment field, and the field has focus. Enter saves the exact quote, path and lines. The counter goes up by one.
2. S3 behaves according to the approved D1.
3. Esc, empty input and whitespace-only input do not create a comment. The OMP draft does not change. Nothing is sent to the agent.
4. A selection beyond the first 10,000 characters is captured exactly, with line numbers. The same holds in a CRLF file and in an unsaved buffer. With mixed LF and CRLF line endings, capture goes through the clipboard with a length check.
5. Each reason from section 8 produces its own text. None of them creates a comment.
6. After capture, the preview is pinned next to OMP. The unsaved buffer is not lost.

## 14. Implementation and API limitations

| Part                                     | Location                   |
| ---------------------------------------- | -------------------------- |
| Overview and run commands                | [README](README.md)        |
| Tern plugin                              | `tern/`                    |
| OMP extension                            | `omp/`                     |
| Capture tests                            | `file-selection.test.luau` |
| Storage, deduplication and sending tests | `comments.test.ts`         |

The buffer read call returns lines without line endings. Capture restores LF and CRLF endings only when the offset of the head caret proves their byte length. Ambiguous reversed multi-line ranges use the copy fallback. Mixed line endings use it too.

The API has no buffer revision. In an already unsaved file, an edit that keeps the same size cannot be detected reliably through the dirty flag, the size and the line total. The fallback path checks the byte length of the copy result. Equal length alone does not prove equal content.

| API item            | Literal                  |
| ------------------- | ------------------------ |
| Buffer read call    | `session:read`           |
| Copy fallback       | Copy                     |
| Buffer state fields | `dirty`, `size`, `total` |

A chat selection has no message or author identifier. Capture saves the exact rendered text of the selection. Capture does not search the source Markdown and does not guess an author. The author is not a required condition for capture. The title and the row detail resolve the source pane through the Tern SDK. The result is the current user-defined tab name or the pane name. Only captures made in the running OMP process use this live name, because a stored pane id from an earlier process can name another pane. This display metadata is stored separately from the capture. It refreshes before hand-off and on a one-second SDK timer. The refresh does not rewrite the saved capture or the current input. If the pane is unavailable, the display uses the saved source title or the chat label. The name does not prove authorship. The checks that the selection and the focus have not changed stay in place.

| Item               | Literal        |
| ------------------ | -------------- |
| Selection call     | `selection()`  |
| Source pane field  | `source.pane`  |
| Saved source title | `source.title` |
| Chat label         | Chat           |

**The compact sidebar Peek is not fixed.** The file pane checks and the full-size glimpse checks do not cover this card. The public SDK contract has block selections. It has no separate access to the source and the selection of the compact Peek. Support is blocked on that Tern SDK capability. The DOM and the control endpoint are not used as a workaround.

### Implementation verification

The migration checks and the later review fixes were verified separately. Neither run covers the full real-window checklist in section 13.

| Pass                        | Environment                          | Verified                                                                                                                                                         |
| --------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.3.0 migration, prior pass | Focused OMP tests                    | 15 tests passed                                                                                                                                                  |
| 0.3.0 migration, prior pass | Type check and formatter checks      | Passed against the OMP 19.2.0 development SDK                                                                                                                    |
| 0.3.0 migration, prior pass | Real native Tern, disposable profile | Selected file bytes 0–9 with Alt+C; saved a comment; verified the original source path and exact quote in the database; opened the Comments list and detail view |

After the review fixes, 19 extension tests passed against the OMP 19.2.0 development SDK. In Tern 0.9.35 with OMP 19.2.1, another extension cancelled a session change before the highlighter received the switch event. The capture command saved the exact selection and source path in the original session. Alt+C also opened the comment field. With 33 comments, scrolling moved the list while the action row stayed in place. The Edit and Send all tooltips displayed the host's shortcut symbols. Outside-click close remains unconfirmed.

### Earlier verification records

The rows below describe older implementations and SDK versions. They are historical results, not verification of 0.3.0. Earlier window-control scenarios hung while waiting for frames; headless checks and native frame replays were recorded separately from real-window tests.

| Pass                         | Environment                                                                                                                                              | Verified                                                                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial                      | Luau tests                                                                                                                                               | Capture regressions                                                                                                                                                                                               |
| Initial                      | OMP tests                                                                                                                                                | Nine tests for storage, batch building and send acceptance                                                                                                                                                        |
| Initial                      | Type check                                                                                                                                               | Collector types against SDK 18.18.3                                                                                                                                                                               |
| Initial                      | Real OMP process                                                                                                                                         | Multi-line input, Enter, Esc, empty input, repeated capture, draft preservation, and note preservation when an explicitly requested send fails                                                                    |
| Initial                      | Real OMP process                                                                                                                                         | Native `edit` and `action` are handled by the real Editor and picker components; the field is one editor in an untitled centered overlay                                                                          |
| 2026-11-09                   | Impeccable layout and polish review                                                                                                                      | Standard SDK lists replace the monolithic picker; the card has no labelled sections and no separate Enter hint; the card shows the verified file context                                                          |
| 2026-11-09                   | OMP tests                                                                                                                                                | Three context tests pass                                                                                                                                                                                          |
| 2026-11-09                   | Real OMP process                                                                                                                                         | File filtering, click, editing, return to the same filter, and the ban on sending from the editor                                                                                                                 |
| 2026-11-09                   | Native frames rendered by Tern without extra styles                                                                                                      | 1100×800 and 1568×525 in both themes                                                                                                                                                                              |
| Next pass                    | Native frames                                                                                                                                            | List, short card and quick field at 20 px text size in both themes; on the compact card, equal side paddings, equal heights of the single-line quote and the Editor, and equal heights of the top and bottom rows |
| Next pass                    | Installation                                                                                                                                             | The installed local copy is updated; the old `comment-input.css` registration on the connected Sandbox globally overrode the inherited styling and is replaced                                                    |
| Rendered Markdown fix        | OMP tests                                                                                                                                                | 11 storage and batch tests pass                                                                                                                                                                                   |
| Rendered Markdown fix        | Real window plugin entry point in Tern Luau with stubbed SDK responses                                                                                   | The quote is passed exactly; the raw transcript is not read; a selection or focus change is still rejected                                                                                                        |
| Rendered Markdown fix        | Native measurement at 20 px text                                                                                                                         | Cursor height from section 11; empty input with the placeholder                                                                                                                                                   |
| Refined page                 | Real form in a real OMP process inside headless Tern, with isolated storage; not a mock-up replay                                                        | Light and dark themes, narrow pane, autosave, return, and deletion by click; Ctrl+Enter does not send the note                                                                                                    |
| Edit form and collection Esc | Real OMP inside headless Tern                                                                                                                            | Clicks on both Esc keycaps, switching to editing and back, both themes and the narrow pane; closing neither sends nor deletes notes                                                                               |
| Collection spacing           | Native measurement in a real OMP                                                                                                                         | Both edges and baselines match in light and dark themes and in the narrow pane; all four capsules keep their width and height                                                                                     |
| Final                        | Installation                                                                                                                                             | The OMP extension is installed as `stencil-highlighter`; the Stencil Highlighter window plugin is updated; extension autoload and plugin readiness                                                                |
| 2026-11-10                   | OMP tests through `omp test`                                                                                                                             | 23 tests in three files pass                                                                                                                                                                                      |
| 2026-11-10                   | Type check through `omp run typecheck`                                                                                                                   | Collector types against SDK 18.18.5                                                                                                                                                                               |
| Review fixes                 | OMP tests through `omp test`                                                                                                                             | 28 tests in three files pass                                                                                                                                                                                      |
| Review fixes                 | Type check, lint and format through `omp run`                                                                                                            | Clean against SDK 18.18.5; Biome reports no fixes in 14 files                                                                                                                                                     |
| Review fixes                 | Luau CLI tests, StyLua check, luau-lsp analysis against the Tern 0.9.12 definitions                                                                      | 4 selection-source checks and 51 file capture checks pass; no StyLua changes; no analysis findings                                                                                                                |
| Review fixes                 | Standalone Luau timing of the file-prefix rebuild, native reads excluded                                                                                 | 9 to 16 ms of Lua at 100,000 lines and 18 to 24 ms at 200,000 lines over two runs, against the 50 ms window budget                                                                                                |
| Git view capture             | Real plugin capture command in a headless Tern 0.9.21 window with a real OMP 18.20.2 process, run through Carly because headless windows load no plugins | Working tree and commit diff selections reach OMP; the batch carries `git`, `rev` and `diff`; the comment joins the file group in the Comments dialog                                                             |
| Git view capture             | OMP tests, type check, Biome, Luau CLI tests, StyLua check, luau-lsp analysis against the Tern 0.9.21 definitions                                        | 35 tests pass; no type, lint, format or analysis findings; 4 selection-source and 51 file capture checks pass                                                                                                     |
