# dsh-store-prune

[![check](https://github.com/astraytraveller/dsh-store-prune/actions/workflows/check.yml/badge.svg)](https://github.com/astraytraveller/dsh-store-prune/actions/workflows/check.yml)

A **DSH** profile plugin that reclaims disk space by sweeping **orphaned** packages out of the pnpm content-addressed store — it starts with your profile, watches for plugin installs, and exits with it. No Windows Startup entry, no scheduled task.

[中文说明](README.zh-CN.md)

## Why this exists

On the store format used by recent pnpm (tested on pnpm 12.4.2, Windows):

- **`pnpm store prune` is a no-op.** It prints nothing and frees 0 bytes, even when the only project that used a package has been deleted. Verified twice with controlled experiments.
- **`pnpm remove` does not clean the store.** It drops the hardlinks in `node_modules`, the lockfile entry and the manifest claim; the store copy stays forever. The pnpm docs say it outright: *"it does not automatically remove packages"*.
- **There is no hook to ride on.** pnpm does not run the root project's `postinstall` for `pnpm add` (verified), so the trigger has to come from outside.

Measured on the author's machine: one sweep reclaimed **2.83 GB** — 9,074 content-addressed files plus 51 `-exec` build caches.

## How it decides what is orphaned

Every in-use project holds a **hardlink** to each store file it uses, so the link count is the ground truth:

| store file state | meaning | action |
| --- | --- | --- |
| `st_nlink >= 2` | at least one in-use project links it | never touched |
| `st_nlink == 1` | nothing links it | orphan → deleted |
| `*-exec` file | postinstall build cache, **never hardlinked** | decided by the ownership rows in `index.db` instead |

On top of that, every run is guarded by:

1. the store must exist and look like a pnpm store (`files/` + `index.db`);
2. fewer protected packages than `--min-protected` (default 50) → refuse (catches "`node_modules` is gone or unreadable");
3. `BEGIN IMMEDIATE` on `index.db` **before deleting anything** — if pnpm holds the lock, refuse and delete nothing;
4. `index.db` is backed up to `index.db.bak-<timestamp>` first (newest 3 kept);
5. files belonging to any protected project are never deleted (counted as `spared`);
6. if any file of an index row is deleted, the **whole row** is dropped — no rows pointing at missing files;
7. dry-run by default: only `--execute` deletes.

### Stale `node_modules` directories

A package directory only counts as installed when its project's `pnpm-lock.yaml` still lists it. A partial uninstall (for example, files locked by a running plugin) can remove the manifest and lockfile entry while leaving the package directory and its `package.json` behind; trusting that ghost used to protect its whole index row and spare store content that nothing referenced. Such packages are now reported, for example:

```
stale node_modules packages not in pnpm-lock.yaml (not protected): dsh-pet@0.4.7 (web)
```

and no longer protect store files. Packages behind a symlink or junction (DSH links the host install into the profile) are still trusted, and a project without a usable `pnpm-lock.yaml` keeps the old trust-every-directory behaviour. The sweep still only deletes **store** content: remove the stale `node_modules` directory (or reinstall the profile) to release files that remain hardlinked there.

## Install

### As a DSH profile plugin (recommended)

```powershell
dsh plugin --profile web add github:astraytraveller/dsh-store-prune

# pin a tag or commit if you prefer
dsh plugin --profile web add github:astraytraveller/dsh-store-prune#v1.1.2

# uninstall
dsh plugin --profile web remove dsh-store-prune
```

The plugin takes effect on the **next profile start** (restart DSH). It registers itself in the profile's `dsh.profile.bundles` via `cordis.patch.yml`.

Requirements: DSH with profile-bundle support, `git`, and Python 3.11+ (standard library only — the engine uses `sqlite3`). Built and tested on Windows; the engine itself is mostly portable, the install watcher is Windows-specific (`Get-CimInstance`).

### Standalone (without DSH)

The Python engine does not depend on DSH at all:

```powershell
cd scripts

python .\prune-orphans.py                 # dry run: report only (this is the default)
python .\prune-orphans.py --execute       # actually delete
.\prune-orphans.ps1 -Execute              # same, with per-day logs
python .\watch-installs.py --execute      # keep watching install activity until Ctrl+C
```

## Configuration

| environment variable | default | meaning |
| --- | --- | --- |
| `DSH_STORE_PRUNE_DIR` | `<package>/scripts` | directory holding `watch-installs.py` and `prune-orphans.py` |
| `DSH_STORE_PRUNE_LOGS` | `<DSH_STORE_PRUNE_DIR>/logs` | where `plugin.log` / `watcher.log` are written |
| `DSH_STORE_PRUNE_PYTHON` | `C:\Python314\pythonw.exe` → `python.exe` → first `python`/`python3` on `PATH` | interpreter used for the watcher |

If the scripts or an interpreter cannot be found, the plugin writes a single `skipped: ...` line and starts nothing — it never breaks profile startup. Any error inside `apply()` is logged, never thrown.

## What the plugin does at runtime

- starts `pythonw.exe watch-installs.py --execute --log <logs>/watcher.log` with `cwd` = scripts dir;
- restarts it after 30 s if it dies unexpectedly, giving up after 5 rapid (<10 s) restarts;
- kills it when the profile unloads (`ctx.effect` disposer).

The watcher itself:

- **trigger** — a change to `$DSH_HOME\profiles\*\package.json`, `pnpm-lock.yaml` or `node_modules\.modules.yaml`, which covers both `dsh plugin install` and the dshmarket GUI;
- **quiescence** — a run waits for `--quiet-seconds` (90 s) of no change, so a slow install (lockfile first, linking still in progress) is never cut in half;
- **busy check** — skips while a pnpm process is alive;
- **store paths participate in quiescence only, never as a trigger**, otherwise a cleanup would re-trigger itself forever;
- `--cooldown` (600 s) floors the run rate, `--interval` (20 s) is the polling period;
- if the engine refuses (exit 3), the trigger is re-armed for the next round;
- **state survives restarts** — the manifest snapshot, the pending trigger and the last run time are persisted to `logs\watch-state.json` (written atomically, next to `--log` unless `--state` says otherwise). This matters because `dsh plugin add` restarts the profile and therefore replaces the watcher: a fresh process that simply re-baselined the manifests would score the install that had just landed as "it has always been like that" and never clean up after it. Now the next instance compares against the snapshot its predecessor left behind, re-applies a full quiet window, and still gets swept once the store is quiet.

## Logs

- `logs\plugin.log` — plugin start/stop/restart/skip lines.
- `logs\watcher.log` — `install activity: <path>`, `watch state: ...`, `running: ...`, `engine exit=0 {...}`, `REFUSED: ...` (rotated at 1 MB).
- `logs\watch-state.json` — the trigger state described above; safe to delete (a missing or corrupt file just means the next start takes a fresh baseline).

A healthy steady state looks like:

```
store: 16390 files / 721.6 MB; unlinked CAS files: 0; -exec caches: 41
planned: 0 CAS files / 0.0 MB, 0 -exec caches / 0.0 MB, 0 index rows -> total 0.0 MB
```

When a ghost directory is found, the run also logs a `stale node_modules packages not in pnpm-lock.yaml (not protected): ...` line and the summary JSON has a non-zero `staleNodeModules` count.

## Engine CLI

```
prune-orphans.py [--execute] [--store PATH] [--project DIR]... [--min-protected N]
                 [--quiet] [--log FILE] [--plan FILE] [--json]
```

- `--project DIR` (repeatable) — projects whose packages are protected. Default: every `$DSH_HOME\profiles\*\` that has a `node_modules`, plus the current directory.
- `--store PATH` — override store detection. Default order: the first protected project's `node_modules\.modules.yaml` → its `storeDir`; otherwise a drive default (`C:` → `%LOCALAPPDATA%\pnpm\store\v11`, other drives → `<drive>:\.pnpm-store\v11`). Both spellings pnpm can write are understood: its usual quoted, indented `"storeDir": "C:\\...\\store\\v11",` and a bare top-level `storeDir:`.
- `--plan FILE` — dump the full plan (files / index rows / exec caches) as JSON.
- Exit codes: **0** ok, **3** refused by a safety rail, **1** error.

## Rollback

1. Stop the watcher: `dsh plugin --profile web remove dsh-store-prune` (or kill the process).
2. Restore the index: copy `store\v11\index.db.bak-<timestamp>` back over `index.db`.
3. If a profile's links were somehow damaged, reinstall it: `dsh plugin --profile web install` — anything missing is re-downloaded from the registry.

Deleting store files can never break a profile by itself: a profile's `node_modules` entries **are** hardlinks, and hardlinked files are never deleted.

## Limitations

1. Only the store actually used by a protected project is cleaned. If you keep profiles on another drive, pass `--project` for them (profiles under `$DSH_HOME\profiles` are picked up automatically).
2. If DSH is **force-killed**, the watcher may survive as an orphan process. It keeps doing the same harmless work; on the next start a second watcher appears and the engine's `BEGIN IMMEDIATE` lock makes the later one refuse (exit 3). No corruption.
3. Nothing is cleaned while no watcher is running — but an install that lands in that window is not lost either: its manifest change is still visible to the next watcher through `watch-state.json`. By design the sweep happens while a profile runs, since that is when installs happen.
4. pnpm's `-exec` build caches are only deleted once **all** index rows referencing them are dropped.
5. The sweep never deletes `node_modules` itself. A ghost directory whose lockfile entry is gone is reported but left in place; delete it (or reinstall the profile) to release the files still hardlinked there. Projects without a usable `pnpm-lock.yaml` fall back to trusting every node_modules package directory.

## Tests

```powershell
npm test          # test/smoke.mjs + test/watcher-state.mjs + test/store-detect.mjs + test/lockfile-protection.mjs
```

`test/smoke.mjs` builds a temporary `scripts/` directory with stub Python files, loads the plugin with a fake `ctx`, and asserts that the child process is spawned with the expected arguments, that `plugin.log` records it, and that the disposer kills it.

`test/watcher-state.mjs` drives the **real watcher** against a stub engine (`--engine`), a temporary `DSH_HOME` and a temporary `--log`, so no real pnpm store is ever read or written. It pins the restart behaviour: a change made while no watcher was alive is still seen after the restart, is persisted as pending, survives a further restart, and is finally swept — while the persisted last-run time still enforces `--cooldown`, and a corrupt state file falls back to a fresh baseline instead of breaking the loop.

`test/store-detect.mjs` imports the engine by path and asks it where the store is, against fixture `node_modules\.modules.yaml` files under a temporary directory: pnpm's real quoted/indented spelling, the same file with CRLF line endings, a `virtualStoreDir`-only file, a bare top-level `storeDir:`, and a project with no `.modules.yaml` at all. It never touches a real store and needs no pnpm process. Point `DSH_STORE_PRUNE_ENGINE` at another engine copy to run the same checks against it — they fail against the 1.1.0 detector and pass against this one.

`test/lockfile-protection.mjs` builds a temporary pnpm store, projects and SQLite index, then runs the real engine against fixtures that cover lockfile-backed packages (including scoped names, peer suffixes, and git/tarball specs), a ghost package directory absent from `pnpm-lock.yaml`, an old version the lockfile no longer lists, a package behind a symlink/junction, and the no-lockfile / unusable-lockfile fallbacks. It pins the 1.1.2 behaviour: ghosts are reported and stop protecting store files, while external links and fallback projects stay protected. No real pnpm store is touched.

All four tests skip (exit 0) when no Python interpreter is available. The watcher test wants no pnpm process running: the watcher deliberately re-arms instead of pruning while pnpm is alive.

Honest status: the plugin layer and the watcher's trigger state are covered by the tests above, and the engine is verified by dry-runs plus controlled `--execute` runs on the author's machine (on 2026-10-02 a single sweep removed 288 CAS files / 2.0 MB out of a 722 MB store). The one chain that stayed unobserved in production was **install → quiet → sweep across a profile restart** — and that is precisely what 1.1.0 fixes: on 2026-10-02 a `dsh plugin add` landed 53 s before the profile restart, the replacement watcher re-baselined the manifests, and the leftovers (42 CAS files / 399 KB plus one `-exec` cache / 1.5 KB) sat there until a manual sweep. `test/watcher-state.mjs` now fails against the 1.0.0 watcher and passes against this one.

1.1.1 fixes a quieter one, found by reading a profile's `node_modules\.modules.yaml` by hand instead of trusting it: the detection regex only matched a bare top-level `storeDir:`, while pnpm writes the key quoted and indented — `  "storeDir": "C:\\Users\\you\\AppData\\Local\\pnpm\\store\\v11",`. Detection therefore never fired, and every run silently fell through to the drive default. On the author's machine that default happens to be the right store, which is exactly why nothing looked wrong; a profile installed from a store on another drive (or with `--store`) would have swept the wrong directory. `test/store-detect.mjs` fails against the 1.1.0 engine and passes against this one.

1.1.2 fixes the quiet variant of the same trust problem: a partial uninstall can leave a package directory (with its `package.json`) in `node_modules` after the manifest and lockfile entry are gone, and the old protection gate treated that ghost as installed. On 2026-12-14 three such combinations left 539 unlinked CAS files / 110 MB protected while the profile had already uninstalled the packages. The engine now cross-checks `node_modules` packages against the project's `pnpm-lock.yaml` (peer suffixes stripped, git/tarball entries matched by name, symlinks/junctions such as DSH's host link trusted as external) and logs/labels what it finds stale. `test/lockfile-protection.mjs` fails against the 1.1.1 engine and passes against this one.

## License

MIT
