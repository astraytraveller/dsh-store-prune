/**
 * Lockfile-protection test for scripts/prune-orphans.py.
 *
 * The bug this pins down: a partial uninstall can remove a package from
 * package.json and pnpm-lock.yaml while leaving its directory (and package.json)
 * behind in node_modules. The engine used to trust every package.json under
 * node_modules, so that ghost directory kept its whole index row and the store
 * files only it referenced were spared forever.
 *
 * The fix is to check node_modules packages against the project's pnpm-lock.yaml:
 * packages still declared there are protected, packages that only exist as ghost
 * directories are reported as stale and no longer protect store files. A project
 * with no usable lockfile keeps the old trust-everything behaviour, and packages
 * behind a symlink/junction (DSH links its host install into the profile) stay
 * protected without being called stale.
 *
 * Everything is hermetic: a temporary store, temporary projects and a temporary
 * SQLite index. No real pnpm store is read or written, and no pnpm process is needed.
 * It exits 0 with a skip notice when no Python is available.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ENGINE = process.env.DSH_STORE_PRUNE_ENGINE?.trim()
  || join(PACKAGE_ROOT, 'scripts', 'prune-orphans.py')

const DRIVER = String.raw`"""Build temp fixtures, run the real engine, report what happened."""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import traceback


def digest(seed):
    return hashlib.sha512(seed.encode("utf-8")).hexdigest()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def add_package(project, label):
    name, version = label.rsplit("@", 1)
    write(
        os.path.join(project, "node_modules", *name.split("/"), "package.json"),
        json.dumps({"name": name, "version": version}),
    )


def make_external_link(target, link):
    try:
        os.symlink(target, link, target_is_directory=True)
        return True
    except OSError:
        if os.name == "nt":
            result = subprocess.run(
                ["cmd", "/c", "mklink", "/J", link, target],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return result.returncode == 0
        return False


def build_store(store, rows, links=()):
    files = os.path.join(store, "files")
    os.makedirs(files, exist_ok=True)
    for row in rows:
        for h in row["hashes"]:
            path = os.path.join(files, h[:2], h[2:])
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(h)
    for h, target in links:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        os.link(os.path.join(files, h[:2], h[2:]), target)
    con = sqlite3.connect(os.path.join(store, "index.db"))
    con.execute("CREATE TABLE package_index (key TEXT PRIMARY KEY, data BLOB)")
    for row in rows:
        con.execute(
            "INSERT INTO package_index (key, data) VALUES (?, ?)",
            (row["key"], "\n".join(row["hashes"]).encode("ascii")),
        )
    con.commit()
    con.close()


def run_engine(engine_path, case_root, store, project):
    out_path = os.path.join(case_root, "engine.out")
    err_path = os.path.join(case_root, "engine.err")
    cmd = [
        sys.executable, engine_path, "--execute",
        "--store", store, "--project", project,
        "--min-protected", "1", "--quiet", "--json",
    ]
    with open(out_path, "w", encoding="utf-8") as fh_out, \
            open(err_path, "w", encoding="utf-8") as fh_err:
        proc = subprocess.run(cmd, stdout=fh_out, stderr=fh_err)
    text = open(out_path, encoding="utf-8", errors="replace").read()
    lines = [line for line in text.splitlines() if line.strip()]
    summary = {}
    if lines:
        try:
            summary = json.loads(lines[-1])
        except ValueError:
            pass
    return {
        "returncode": proc.returncode,
        "summary": summary,
        "log": text,
        "stderr": open(err_path, encoding="utf-8", errors="replace").read(),
    }


def index_labels(store):
    con = sqlite3.connect(os.path.join(store, "index.db"))
    labels = []
    for key, _data in con.execute("SELECT key, data FROM package_index"):
        text = key.decode() if isinstance(key, bytes) else str(key)
        labels.append(text.split("\t")[-1])
    con.close()
    return sorted(labels)


def present_files(store, wanted):
    files = os.path.join(store, "files")
    return {
        name: os.path.exists(os.path.join(files, h[:2], h[2:]))
        for name, h in wanted.items()
    }


def case_lockfile_filter(root, engine_path):
    case = os.path.join(root, "lockfile")
    project = os.path.join(case, "project")
    store = os.path.join(case, "store")
    write(
        os.path.join(project, "pnpm-lock.yaml"),
        """lockfileVersion: '9.0'

packages:
  in-use@1.0.0:
    resolution: {integrity: sha512-x}
  '@scope/scoped@0.1.0':
    resolution: {integrity: sha512-x}
  old-dep@2.0.0:
    resolution: {integrity: sha512-x}
  git-dep@git+https://example.com/git-dep.git#abc:
    resolution: {type: git}
  tarball-dep@https://example.com/tarball-dep-1.0.0.tgz:
    resolution: {tarball: https://example.com/tarball-dep-1.0.0.tgz}

snapshots:
  in-use@1.0.0:
    {}
  '@scope/scoped@0.1.0(react@18.3.1)':
    {}
  'peer-only@2.0.0(react@18.3.1)':
    {}
  old-dep@2.0.0:
    {}
  git-dep@git+https://example.com/git-dep.git#abc:
    {}
  tarball-dep@https://example.com/tarball-dep-1.0.0.tgz:
    {}
""",
    )

    global_host = os.path.join(case, "global-host")
    add_package(global_host, "ext-pkg@0.5.0")
    link = os.path.join(project, "node_modules", "ext-host")
    os.makedirs(os.path.dirname(link), exist_ok=True)
    external_linked = make_external_link(global_host, link)

    for label in (
        "in-use@1.0.0",
        "@scope/scoped@0.1.0",
        "peer-only@2.0.0",
        "git-dep@9.9.9",
        "tarball-dep@2.0.0",
        "old-dep@1.0.0",
        "ghost@1.0.0",
    ):
        add_package(project, label)

    hashes = {
        "in-use@1.0.0": digest("in-use@1.0.0"),
        "@scope/scoped@0.1.0": digest("@scope/scoped@0.1.0"),
        "peer-only@2.0.0": digest("peer-only@2.0.0"),
        "git-dep@9.9.9": digest("git-dep@9.9.9"),
        "tarball-dep@2.0.0": digest("tarball-dep@2.0.0"),
        "old-dep@1.0.0": digest("old-dep@1.0.0"),
        "ghost@1.0.0": digest("ghost@1.0.0"),
        "ghost@1.0.0-linked": digest("ghost@1.0.0-linked"),
        "ext-pkg@0.5.0": digest("ext-pkg@0.5.0"),
    }
    rows = [
        {"key": "row-1\tin-use@1.0.0", "hashes": [hashes["in-use@1.0.0"]]},
        {"key": "row-2\t@scope/scoped@0.1.0", "hashes": [hashes["@scope/scoped@0.1.0"]]},
        {"key": "row-3\tpeer-only@2.0.0", "hashes": [hashes["peer-only@2.0.0"]]},
        {"key": "row-4\tgit-dep@9.9.9", "hashes": [hashes["git-dep@9.9.9"]]},
        {"key": "row-5\ttarball-dep@2.0.0", "hashes": [hashes["tarball-dep@2.0.0"]]},
        {"key": "row-6\told-dep@1.0.0", "hashes": [hashes["old-dep@1.0.0"]]},
        {
            "key": "row-7\tghost@1.0.0",
            "hashes": [hashes["ghost@1.0.0"], hashes["ghost@1.0.0-linked"]],
        },
    ]
    if external_linked:
        rows.append({"key": "row-8\text-pkg@0.5.0", "hashes": [hashes["ext-pkg@0.5.0"]]})
    links = [(
        hashes["ghost@1.0.0-linked"],
        os.path.join(project, "node_modules", "ghost", "linked.txt"),
    )]
    build_store(store, rows, links)
    result = run_engine(engine_path, case, store, project)
    result["externalLinked"] = external_linked
    result["present"] = present_files(store, hashes)
    result["indexLabels"] = index_labels(store)
    result["store"] = store
    return result


def case_no_lockfile(root, engine_path):
    case = os.path.join(root, "no-lockfile")
    project = os.path.join(case, "project")
    store = os.path.join(case, "store")
    add_package(project, "ghost@1.0.0")
    h = {"no-lockfile-ghost": digest("no-lockfile-ghost")}
    build_store(store, [{"key": "row\tghost@1.0.0", "hashes": [h["no-lockfile-ghost"]]}])
    result = run_engine(engine_path, case, store, project)
    result["present"] = present_files(store, h)
    return result


def case_empty_lockfile(root, engine_path):
    case = os.path.join(root, "empty-lockfile")
    project = os.path.join(case, "project")
    store = os.path.join(case, "store")
    write(os.path.join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    add_package(project, "ghost@1.0.0")
    h = {"empty-lockfile-ghost": digest("empty-lockfile-ghost")}
    build_store(store, [{"key": "row\tghost@1.0.0", "hashes": [h["empty-lockfile-ghost"]]}])
    result = run_engine(engine_path, case, store, project)
    result["present"] = present_files(store, h)
    return result


def main():
    engine_path, root, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    try:
        payload = {
            "lockfile": case_lockfile_filter(root, engine_path),
            "no-lockfile": case_no_lockfile(root, engine_path),
            "empty-lockfile": case_empty_lockfile(root, engine_path),
        }
    except BaseException:
        payload = {"error": traceback.format_exc()}
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
    return 1 if "error" in payload else 0


if __name__ == "__main__":
    raise SystemExit(main())
`

function findPython() {
  const override = process.env.DSH_STORE_PRUNE_PYTHON?.trim()
  if (override && existsSync(override)) return override
  const names = process.platform === 'win32'
    ? ['python.exe', 'python3.exe', 'pythonw.exe']
    : ['python3', 'python']
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  for (const dir of dirs) {
    if (dir === '' || /[\\/]WindowsApps[\\/]?$/i.test(dir)) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const failures = []
const check = (condition, message) => {
  if (condition) {
    console.log(`  ok   ${message}`)
  } else {
    console.log(`  FAIL ${message}`)
    failures.push(message)
  }
}

const python = findPython()
if (python === undefined) {
  console.log('lockfile-protection: no python interpreter found — skipping (set DSH_STORE_PRUNE_PYTHON to run it)')
  process.exit(0)
}
if (!existsSync(ENGINE)) {
  console.log(`lockfile-protection: engine not found at ${ENGINE} — skipping (set DSH_STORE_PRUNE_ENGINE)`)
  process.exit(0)
}

const root = mkdtempSync(join(tmpdir(), 'dsh-store-prune-lockfile-'))
const driverFile = join(root, 'driver.py')
const outFile = join(root, 'out.json')
try {
  writeFileSync(driverFile, DRIVER)
  const child = spawn(python, [driverFile, ENGINE, root, outFile], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  if (!existsSync(outFile)) {
    check(false, `driver exited ${exitCode} without writing ${outFile}`)
    throw new Error('driver failed')
  }
  const data = JSON.parse(readFileSync(outFile, 'utf8'))
  if (data.error) {
    check(false, `driver failed:\n${data.error}`)
    throw new Error('driver failed')
  }

  const main = data.lockfile
  check(main?.returncode === 0, 'lockfile-filtered: the engine exits 0')
  check(main?.summary?.staleNodeModules === 2,
    `lockfile-filtered: two stale node_modules packages are reported (got ${JSON.stringify(main?.summary?.staleNodeModules)})`)
  check(main?.summary?.protectedPackages === (main?.externalLinked ? 6 : 5),
    `lockfile-filtered: only lockfile-backed packages (plus external links) are protected (got ${JSON.stringify(main?.summary?.protectedPackages)})`)
  check(main?.summary?.deleteFiles === 2,
    `lockfile-filtered: both stale store-only files are deleted (got ${JSON.stringify(main?.summary?.deleteFiles)})`)
  check(main?.summary?.dropRows === 2,
    `lockfile-filtered: both stale index rows are dropped (got ${JSON.stringify(main?.summary?.dropRows)})`)
  check(main?.summary?.mixedRows === 1,
    `lockfile-filtered: the mixed ghost row is counted as partly shared (got ${JSON.stringify(main?.summary?.mixedRows)})`)
  for (const label of [
    'in-use@1.0.0',
    '@scope/scoped@0.1.0',
    'peer-only@2.0.0',
    'git-dep@9.9.9',
    'tarball-dep@2.0.0',
  ]) {
    check(main?.present?.[label] === true, `lockfile-filtered: ${label} is protected`)
  }
  check(main?.present?.['old-dep@1.0.0'] === false,
    'lockfile-filtered: the old version (lockfile has 2.0.0) is deleted')
  check(main?.present?.['ghost@1.0.0'] === false,
    'lockfile-filtered: the ghost package\'s unlinked file is deleted')
  check(main?.present?.['ghost@1.0.0-linked'] === true,
    'lockfile-filtered: the ghost package\'s hardlinked file is kept')
  if (main?.externalLinked) {
    check(main?.present?.['ext-pkg@0.5.0'] === true,
      'lockfile-filtered: a package behind a symlink/junction stays protected')
  } else {
    console.log('  skip lockfile-filtered: external link check (symlink/junction could not be created)')
    check(main?.present?.['ext-pkg@0.5.0'] === false,
      'lockfile-filtered: without the link, ext-pkg is not present in the store')
  }
  check(main?.indexLabels?.includes('in-use@1.0.0') === true,
    'lockfile-filtered: protected rows stay in index.db')
  check(main?.indexLabels?.includes('ghost@1.0.0') === false
    && main?.indexLabels?.includes('old-dep@1.0.0') === false,
    'lockfile-filtered: stale rows are gone from index.db')
  check(/stale node_modules packages not in pnpm-lock\.yaml/.test(main?.log ?? ''),
    'lockfile-filtered: the run logs which node_modules packages are stale')
  check((main?.log ?? '').includes('ghost@1.0.0') && (main?.log ?? '').includes('old-dep@1.0.0'),
    'lockfile-filtered: both stale labels are named in the log')

  const noLock = data['no-lockfile']
  check(noLock?.returncode === 0, 'no-lockfile: the engine exits 0')
  check(noLock?.summary?.protectedPackages === 1,
    `no-lockfile: the package falls back to being protected (got ${JSON.stringify(noLock?.summary?.protectedPackages)})`)
  check(noLock?.summary?.staleNodeModules === 0,
    `no-lockfile: nothing is treated as stale (got ${JSON.stringify(noLock?.summary?.staleNodeModules)})`)
  check(noLock?.summary?.deleteFiles === 0,
    'no-lockfile: no store file is deleted')
  check(noLock?.present?.['no-lockfile-ghost'] === true,
    'no-lockfile: the store file is still there')

  const emptyLock = data['empty-lockfile']
  check(emptyLock?.returncode === 0, 'empty-lockfile: the engine exits 0')
  check(emptyLock?.summary?.protectedPackages === 1,
    `empty-lockfile: an unusable lockfile falls back to protecting packages (got ${JSON.stringify(emptyLock?.summary?.protectedPackages)})`)
  check(emptyLock?.summary?.staleNodeModules === 0,
    `empty-lockfile: nothing is treated as stale (got ${JSON.stringify(emptyLock?.summary?.staleNodeModules)})`)
  check(emptyLock?.present?.['empty-lockfile-ghost'] === true,
    'empty-lockfile: the store file is still there')
} catch (error) {
  if (!failures.includes('driver failed')) {
    console.log(`  FAIL unexpected error: ${String(error?.stack ?? error)}`)
    failures.push('unexpected error')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.log(`lockfile-protection: ${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('lockfile-protection: all checks passed')
