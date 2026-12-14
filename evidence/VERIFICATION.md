# Finish Line 1.0.0: verification, 2026-11-16

Environment: this Windows 10 PC, Node 24.16.0, git 2.54.0. Local only. Nothing was pushed,
deployed or published. Built and checked by Claude (Fable 5.2); the owner has not used it yet.

## What was run

| Check | Result |
|---|---|
| `npm test` (58 tests after the review fixes; 52 before) | 58 pass, 0 fail |
| Scan of the real Workspace | 96 repos, 287 checkouts, 25 to 70 s depending on other load on the PC; no errors; 1 worktree unreadable (owned by a sandbox Windows account) and reported as such |
| Scan is read-only | Test `the scan leaves a repository exactly as it found it`: every file under `.git` has the same name and size before and after, including after the squash-merge check |
| Browser walkthrough, headless Chromium 1248, real Workspace data, scratch state folder | Keyboard move/open/close, focus + Undo, park + Parked tab + unpark, note save and clear, handoff copied and read back from the clipboard, column filter, search, empty state, History dialog. All behaved as intended |
| First run with no cache | Progress shown, first rows after 25 s |
| Server killed under an open page | Banner shown, last result kept on screen, a write attempt answered "Not saved: Finish Line is not running" |
| Server restarted (new token) | "Try again" recovered without a manual reload; the next write succeeded |
| Layout | No horizontal overflow at 1440 px and 390 px, light and dark, list and open detail |
| Editor launch on Windows | Test starts a stand-in `.cmd` editor through the real `cmd.exe` path and reads back the folder argument, including a name with spaces |

Screenshots (retaken 2026-12-14 after the interface update, against the synthetic demo workspace, not real data): [overview, light](screenshots/overview-light.png), [detail](screenshots/detail-light.png),
[overview, dark](screenshots/overview-dark.png), [phone width](screenshots/overview-phone.png).

## Not run

- The owner's own use. No real week of use yet.
- "Open folder" and "Open terminal" against the real desktop (they start Explorer and a
  PowerShell window). The command each one builds is tested with a stand-in; the windows
  themselves were not opened, to avoid popping windows on the owner's screen unasked.
- `Fetch` against GitHub. It was run for real against a local bare remote in the tests.
- macOS and Linux.
- Firefox and Safari. Chromium only.
- The Obsidian links (`obsidian://open?path=...`) were not clicked.

## Feature standard gates

Standard: the owner's agent-native, human-usable feature standard (seven gates, kept in a private notes vault).
The feature that writes user data is owner triage (focus, park, note). `Fetch` is the one external effect.

| Gate | Result | Evidence |
|---|---|---|
| 1 Shared capabilities | PASS | Page (`POST /api/triage`) and command line both call `core.triage()` → `store.applyCommands()`. Tests: `a change made in the browser is what the command line sees, and the reverse`; `both interfaces apply the same validation` (unknown repo and stale revision refused identically) |
| 2 Shared state | PASS | One `data/state.json`, re-read on every call; neither adapter keeps a copy. Same tests, plus `triage survives a re-check`, plus the restart run above |
| 3 Scoped authority | NOT APPLICABLE for per-user scoping: one local user, no accounts. The boundary that does exist is tested: loopback bind, Host header, page token, Origin on POST, no CORS (`requests without the page token, with a foreign Host or a foreign Origin are refused`). Limitation: any program running as this Windows user can use the command line or read the token file; the `browser`/`cli` actor is set by the application and `--label` is a reported label, not an identity |
| 4 Human usability | PASS in the browser run above: every task works with ordinary controls and the keyboard, no AI involved; errors say what happened and what to do. Owner acceptance NOT RUN |
| 5 Visible supervision | PASS | History dialog and `finishline receipts` list every change with actor, label and time; a parked repo that changes returns to the list flagged "changed since you parked it"; Park and Focus have Undo |
| 6 Safe recovery | PASS | Tests: same key + payload has one effect and returns the original receipt; reused key with a different payload is refused; stale revision conflicts; Undo is refused when something newer happened. Keys are kept for the last 500 receipts, then forgotten (a retry after that would apply again) |
| 7 Receipts | PASS | State and receipts are one file replaced atomically. Each receipt has actor, label, operation, target, input, before value, before/after revision and outcome; no credentials. A failed fetch is recorded as failed, with git's message |

## Independent review (GPT-6.1 Sol, high effort, read-only), 2026-11-16

The reviewer ran the 52 tests (all passed), then built throwaway repositories to attack the
claims. **The run was cut off by the provider's safety filter before it wrote its final report**,
so there is no verdict line and no list of claims it found correct. What exists is its progress
notes, which name these results:

| Finding (reproduced by the reviewer) | Status |
|---|---|
| A custom merge driver in a repo's git config ran during the squash-merge check, wrote inside `.git`, and made an unpushed branch with conflicting work show as "already across" | FIXED. The check is skipped for any repo that configures a merge driver. Test: `a repo-configured merge program is never run, and cannot fake "already across"`; confirmed to fail with the guard removed |
| A configured clean filter ran during scanning | NOT FIXABLE here, now stated plainly in the README: `git status` runs the repo's own clean filters, as it does for anyone |
| A remote with a non-standard default branch gave a false "done" | FIXED. Unknown default branch is shown as unknown, never as done. Test: `a remote whose default branch is not recorded is never reported as merged` |
| A pushed commit held only by a detached worktree gave a false "done" | FIXED. Test: `pushed commits that only a detached worktree points to still count as not merged` |
| An unborn main checkout with a detached worktree gave a false "done" | FIXED. Test: `commits held only by a detached worktree count even when the main folder is empty` |
| Failed git queries could fall through to "done" | FIXED. Test: `a question git fails to answer never reads as "done"` |
| HTTP surface (Host, token, Origin, CSP) | The reviewer's note: "I haven't found a cross-origin bypass so far." Not a completed finding |

Not covered because the run ended early: the state store and Undo, the parsers, and whether the
tests support every claim above. Those remain the builder's own checks. After the fixes: 58 tests
pass. A second, complete review has not been run.
