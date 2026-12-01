# Finish Line: instructions for agents

A local, single-owner tool that reports where each repository's work stands, from git. It reads
repositories and never becomes a source of project status.

## Using it (agent capability, v1)

Run from this folder. All commands use the same core as the browser page (`src/core.mjs`).

| Capability | Command | Kind | Output |
|---|---|---|---|
| `brief` | `node finishline.mjs brief --json` | read | `{ root, scannedAt, totals, headline, repos: [{ id, path, stage, kind, triage, note, rev, lines, activityAt }] }`; unfinished, unparked repos only (`--all` includes parked). Add `--refresh` to re-check first (about 25 s). |
| `show` | `node finishline.mjs show <repo> --json` | read | Full facts for one repo: checkouts, changed files, branches, remotes, triage. |
| `prompt` | `node finishline.mjs prompt <repo>` | read | Text handoff describing the unfinished work. |
| `triage.set` | `node finishline.mjs focus\|unfocus\|park\|unpark <repo>` | write (owner triage only) | Text, or the result object with `--json`. |
| `note.set` | `node finishline.mjs note <repo> "text"` | write (owner triage only) | As above. Max 500 characters. |
| `repo.fetch` | `node finishline.mjs fetch <repo>` | external read, writes remote-tracking refs | Re-checked repo. Receipt recorded. |
| `receipts` | `node finishline.mjs receipts --json` | read | Last 50 receipts. |

Write options: `--label "who/why"` is recorded on the receipt as a reported label, not checked;
`--if-rev N` refuses the write if the repo's triage revision is no longer N (exit code 1,
`conflict`); `--key K` makes a retry safe (same key and payload returns the original receipt;
a different payload is refused with `key-mismatch`). Keys are remembered for the last 500 receipts.

Start a session with `brief --json` instead of reading status notes when the question is "what
is unfinished here". `stage` is one of `unsaved`, `local`, `pushed`, `unreadable`.

Parking is the owner's call. Do not park or unpark a repo unless the owner asked; a label does
not grant that.

## Changing it

- `src/git.mjs` and `src/scan.mjs` must stay read-only on repositories: keep `--no-optional-locks`,
  keep `merge-tree` pointed at the scratch object directory, and keep the test
  "the scan leaves a repository exactly as it found it" passing.
- There is one write path for owner state: `core.triage()` → `store.applyCommands()`. The browser
  route and the command line must both go through it. Do not add a second.
- The server opens folders and runs `git fetch`, so keep all four checks in `src/server.mjs`:
  loopback bind, Host header, page token, Origin on POST. Paths for launch actions come from the
  scan by repo id, never from the request.
- No commit, push, merge, branch deletion or worktree removal features without a separately
  scoped task. Offer a command to copy instead.
- No build step and no dependencies. `src/brief.mjs` is loaded by the browser as-is, so it must
  not import from Node.
- Run `npm test` before reporting a change. For interface changes, look at the page in a browser
  at desktop and phone width, light and dark.

## Privacy

This repository is public. `finishline.config.json` and `data/` are ignored because they hold a
real machine's folder names and notes. Screenshots in `evidence/screenshots` must be taken against
the demo workspace (`node scripts/demo-workspace.mjs`), never a real one.
