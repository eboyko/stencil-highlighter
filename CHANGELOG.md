# Changelog

This project follows Semantic Versioning. The OMP package and the Tern plugin always carry the same version.

| Item                | Value                  |
| ------------------- | ---------------------- |
| OMP package version | `package.json`         |
| Tern plugin version | `tern/plugin.toml`     |
| Format              | Keep a Changelog 1.1.0 |

## [Unreleased]

## [0.4.3] - 2026-12-12

### Fixed

- Accept Alt with Cyrillic small es as well as the physical C key. On macOS, set Option as Alt to Left or Both for Russian layouts.

## [0.4.2] - 2026-12-12

### Fixed

- Kept the quote border visible around all four corners in the comment editor.

## [0.4.1] - 2026-12-12

### Changed

- Aligned the quote with the comment field and set it in smaller 11px type with 150% line spacing.

## [0.4.0] - 2026-12-12

### Changed

- Matched the editor header and buttons to Comments. Choose Done or press Esc to return to the list without sending.
- Set quotes in 12px type with 120% line spacing. File and Git snippets without a language hint now use the file extension for syntax highlighting.

## [0.3.4] - 2026-12-12

### Changed

- Edit comments in a centered popup the width of Comments instead of filling the pane.

## [0.3.3] - 2026-12-12

### Fixed

- Extended selection highlights and click targets across each column in Comments, even for short source names.

## [0.3.2] - 2026-12-12

### Fixed

- Kept the comment field and unsaved text open across dock redraws during agent replies and cancelled session switches.

## [0.3.1] - 2026-12-12

### Fixed

- Emptied the Comments count as soon as OMP accepts a sent batch, and kept the Comments dialog open while OMP redraws the controls below the editor.
- Kept long comments and source names inside their columns in the Comments dialog.

## [0.3.0] - 2026-11-26

### Changed

- Supports OMP `^19.2.0` (19.2.0 to below 20.0.0). The Comments button is a right-aligned keyed widget below the editor, so other extensions can add controls without replacing it or the composer.
- Tern 0.9.35 is the verified version for this migration, not an established minimum requirement.

### Fixed

- Restored the Comments button and capture in the original session when another extension cancels a session switch, regardless of extension order.
- Preserved Tern's native pinned action row in the Comments dialog.
- Preserved the Edit and Send all shortcut hints and used the host's key formatter for their tooltips.
- Lowered the labels on the Comments footer buttons to center them within their outlines.

## [0.2.1] - 2026-11-18

### Fixed

- Alt+C uses the physical C key, so switching keyboard layouts no longer changes the capture shortcut.

## [0.2.0] - 2026-11-15

### Added

- The Tern plugin captures a selection from a git view. The batch names the open file, the selected commit and a diff flag, and the comment joins the Comments group of that file.

## [0.1.0] - 2026-11-10

First public release.

### Added

- The Tern plugin captures a selection from a file, a terminal or an agent chat with Alt+C and passes it to the OMP extension in the same tab.
- File capture reads the pane's own buffer, including remote and unsaved files. It falls back to the clipboard only when exact line endings cannot be proven.
- The OMP extension stores comments per session in a local SQLite database that only the owner can read.
- The Comments dialog lists comments by source, filters them, and opens a detail view to edit or delete a comment.
- The detail view shows the original quote first and the comment after it.
- Sending is explicit. The whole session batch goes to the agent as one message: steering when the agent is idle, a follow-up when it is busy.
- Each note in the batch is a fenced quote followed by the comment. The fence's info string carries the language and the source attributes for the agent.
