# Finish Line

Where your work actually stands, read from git each time you look. Not from a status note.

Point it at the folder that holds your repositories. Every repository under it is a lane. Work sits at the stage it reached:

| Column | Means | Why it matters |
|---|---|---|
| **Not saved** | Changed files that are in no commit | Nothing protects them but this disk |
| **Not pushed** | Commits that exist on no remote, or a repo with no remote at all | If the disk fails, they are gone |
| **Not merged** | A branch that is on a remote but not in the default branch | Usually a pull request that is open, or one nobody opened |
| *the chequered line* | Merged into the default branch | Done |

A repo is listed at the earliest stage where it still has work.

![The Finish Line page: four unfinished repos, each placed in the column for the stage it reached](evidence/screenshots/overview-light.png)

<details>
<summary>More screenshots: one repo opened, dark theme, phone width</summary>

![One repo opened: the changed files, where they are, and the actions offered](evidence/screenshots/detail-light.png)
![The same page in the dark theme](evidence/screenshots/overview-dark.png)
![The page at phone width](evidence/screenshots/overview-phone.png)

</details>

The screenshots use a made-up demo workspace (`node scripts/demo-workspace.mjs <empty-folder>`), not real repositories.

## Quick start

You need Node 20 or newer and git. There is nothing to install: no dependencies, no build step.

```sh
git clone https://github.com/Zacharon/finish-line.git
cd finish-line
node finishline.mjs        # or: npm start
```

This starts a small server on 127.0.0.1 if one is not already running and opens the page in your
browser. `node finishline.mjs stop` stops it.

On Windows you can also double-click **`Finish Line.cmd`**, which runs the same command.

**Which folder it checks.** Without a config file, Finish Line checks the folder two levels above
the clone. If you cloned it to `~/code/tools/finish-line`, it checks everything under `~/code`. If you cloned
it to `~/code/finish-line`, that is your home folder, so set the folder yourself. To point it
somewhere else, copy `finishline.config.example.json` to `finishline.config.json` and set
`root` to the folder that holds your repositories (an absolute path, or one relative to the config
file). See [Configuration](#configuration).

## Who wrote this

AI coding agents (Claude, with a second model from another vendor reviewing) wrote the code,
tests and docs under the owner's direction. The owner set the goal and the rules in
[AGENTS.md](AGENTS.md), and decided what shipped. It was built on, and for, a Windows PC.

## Status

Version 1.0.0, the first public release. It is early: it has been run on one Windows PC, and
macOS and Linux are untested. Bug reports and feedback are welcome in
[Issues](https://github.com/Zacharon/finish-line/issues).

## Use it

The page shows the last check instantly and re-checks in the background when that is more than 10 minutes old.
A full check of 96 repos and 287 checkouts took between 25 and 70 seconds on the Windows PC it
was built on, depending on what else the PC was doing.

On the page:

- Click a repo to see exactly which files, branches and folders are behind each number.
- **Copy a handoff for an agent** puts a ready-to-paste brief on the clipboard, built only from what git reported.
- **Focus** (★) pins a repo to the top. **Park** hides it until something in it changes; then it comes back by itself.
- **Note to self** keeps one line per repo.
- Click a column heading to see only repos with work at that stage. `/` searches. `?` lists the keys.
- **History** shows everything changed through Finish Line, from the page or the command line.
- "What your notes say" shows the notes you list in the config (for example a `NOW.md`) beside the evidence, with the date they were written.

## Command line (the same core the page uses)

```
node finishline.mjs                    open the page
node finishline.mjs brief              what is unfinished, in a screenful     [--all] [--json] [--refresh]
node finishline.mjs show <repo>        everything about one repo              [--json]
node finishline.mjs prompt <repo>      the agent handoff, as text
node finishline.mjs focus|unfocus|park|unpark <repo>
node finishline.mjs note <repo> "text"
node finishline.mjs fetch <repo>       git fetch, then re-check that repo
node finishline.mjs receipts           what was changed, by whom
node finishline.mjs scan               check everything again
node finishline.mjs stop               stop the local server
```

`<repo>` is a folder name, a path ending, or the full id.

## What it will and will not do

- It **never changes a repository's files, index, commits or branches**. Every read runs with
  `--no-optional-locks`; tests prove a scan leaves every file under `.git` with the same name and size.
- It runs `git status`, and git runs whatever **clean filter** that repo's own git config defines
  (Git LFS is the usual one), exactly as when you run `git status` there yourself. Finish Line
  does not add to that and cannot remove it. The filesystem monitor is switched off for its
  commands, and a repo that configures its own **merge program** does not get the squash-merge
  check at all, so that program is never started. Git's own refusal to read folders owned by
  another account is respected, not bypassed.
- The one action that touches a remote is **Fetch**, and only when you click it or run `fetch`.
  It runs `git fetch --all` for that repo and nothing else.
- It does not commit, push, merge, delete branches or remove worktrees. Where one of those would
  help, it gives you the command to copy.
- "Open folder / editor / terminal" start a program on this PC for a path the scan found. The
  page cannot make it open any other path.
- The only thing it writes is its own `data/` folder: the scan cache, and your focus, parked and
  note choices with a receipt for each.

## How the facts are derived

- **Not saved:** `git status` in the main folder and in every linked worktree.
- **Not pushed:** commits reachable from a local branch (or a detached worktree) but from no
  remote-tracking ref. A repo with no remote reports all its commits.
- **Not merged:** a local branch whose tip is on a remote and that is ahead of the remote's default branch.
- **Already across:** a branch git still calls "ahead" but whose content is fully in the default
  branch (a squash merge). Detected by merging the two in a throwaway object directory and seeing
  the default branch come back unchanged.
- **Unknown:** if a clone does not record the remote's default branch (and it is not `main`,
  `master`, `trunk` or `develop`), Finish Line measures against the branch the main folder tracks
  but never reports the repo as finished on that guess. It shows "unknown" and the one command
  that settles it. If git fails to answer any question about a repo, the repo is shown as "not
  fully checked", never as done.
- A detached worktree counts as a nameless branch, whether its commits are unpushed or pushed
  but unmerged.
- "Pushed" and "merged" are judged against the **last fetch**. The detail view says how old that
  is and offers to fetch when it is more than a day.

## Limits

- Windows-first. The launch actions have macOS/Linux fallbacks that are untested.
- It reads git, so it cannot see work that is not in a repository at all.
- Stashes are counted and mentioned, not inspected. Tags that were never pushed are not reported.
- The squash-merge check runs on the 16 most recent candidate branches per repo; older ones stay
  listed as not merged, which errs on the side of showing work rather than hiding it.
- A branch pushed under a different name on the remote is recognised by its commit, not its name.
- Checked in headless Chromium on Windows. Firefox and Safari have not been tried.
- Folders owned by another Windows account (some sandbox-created worktrees) cannot be read; the
  page says so and gives the git command that allows it, rather than bypassing git's check.

## Configuration

Copy `finishline.config.example.json` to `finishline.config.json` (ignored by git) and edit it.
Without a config file it checks the folder two levels above the clone. To keep the config
somewhere else, set `FINISHLINE_CONFIG` to its path; `FINISHLINE_DATA` moves the `data/` folder.

Settings: `root` (folder to check, relative to the config file or absolute), `copies` (glob
patterns for evidence and scratch clones, shown on their own tab and left out of the totals),
`notes`, `stateNotes`, `myOwners`, `editorCommand`, `port`, `staleMinutes`.

## Tests

```
npm test
```

61 tests: parsers, the stage rules, the state store, a scan of real temporary git repositories
(one per situation), the browser adapter's security checks, browser/command-line parity, and a
regression test for each defect the independent review reproduced.
Evidence and the feature-standard gates are in [evidence/VERIFICATION.md](evidence/VERIFICATION.md).

## License

[MIT](LICENSE).
