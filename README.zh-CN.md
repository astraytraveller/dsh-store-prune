# dsh-store-prune

[English](README.md)

一个 **DSH profile 插件**：在 profile 运行期间监视插件安装活动，把 pnpm 内容寻址 store 里**再没有任何在用项目硬链接的孤儿包**清掉，回收磁盘空间。随 profile 启动而启动、随 profile 退出而退出 —— 不需要 Windows 启动项（Startup 的 `.vbs`）或计划任务，这是它存在的全部理由。

## 为什么需要它

在本机验证过的 pnpm 行为（Windows、pnpm 12.4.2）：

- **`pnpm store prune` 是空操作**：不打印任何东西、释放 0 字节 —— 即使某个包唯一的使用项目已经被删掉。用对照实验验证过两次。
- **`pnpm remove` 不碰 store**：它只删 `node_modules` 里的硬链接、lockfile 条目和 `package.json` 里的声明；store 里的副本会永久留下。pnpm 文档原话：*"it does not automatically remove packages"*。
- **pnpm 没有现成的钩子**：`pnpm add` 不会执行根项目的 `postinstall`（已验证），所以触发只能来自外部。

本机实测：一次清理回收 **2.83 GB** —— 9,074 个内容寻址文件加 51 个 `-exec` 构建缓存。

## 判定依据：硬链接数

在用项目对它用到的每个 store 文件都持有**硬链接**，所以链接数就是事实来源：

| store 文件状态 | 含义 | 动作 |
| --- | --- | --- |
| `st_nlink >= 2` | 至少有一个在用项目链接它 | 绝不动 |
| `st_nlink == 1` | 没人链接它 | 孤儿 → 删除 |
| `*-exec` 文件 | postinstall 构建缓存，**从不被硬链接** | 改看它在 `index.db` 索引里的归属行 |

每次运行还有这些护栏：

1. store 必须存在且看起来像 pnpm store（有 `files/` 和 `index.db`）；
2. 保护包数量少于 `--min-protected`（默认 50）→ 拒绝（能抓住「`node_modules` 丢了或读不到」）；
3. **删任何东西之前**先对 `index.db` 执行 `BEGIN IMMEDIATE`；拿不到锁（有 pnpm 在跑）→ 拒绝，什么都不删；
4. 先备份 `index.db` 为 `index.db.bak-<时间戳>`（只保留最新 3 个）；
5. 属于任何受保护项目的文件永不删除（计入 `spared`）；
6. 只要某个索引行有**任意**文件被删，整行就丢弃 —— 不留指向缺失文件的索引行；
7. 默认 dry-run；只有 `--execute` 才真删。

### 残留的 `node_modules` 目录

一个包目录只有在它所在项目的 `pnpm-lock.yaml` 里仍然存在，才算“已安装”。半途失败或文件被占用的卸载可能已经从 manifest 和 lockfile 里删掉条目，却在 `node_modules` 里留下包目录和 `package.json`；旧逻辑会把这个 ghost 当成已安装，保护它整条索引行，连带保住一堆其实已无引用的 store 文件。现在这类包会出现在日志里：

```
stale node_modules packages not in pnpm-lock.yaml (not protected): dsh-pet@0.4.7 (web)
```

并且不再保护 store 文件。位于符号链接/目录联接（junctions）后面的包仍然信任 —— DSH 会把宿主安装链接进 profile —— 而没有可用 `pnpm-lock.yaml` 的项目继续沿用“信任所有目录”的旧行为。清理依然只动 **store**：要释放仍硬链接在残留目录里的文件，仍需删除该 `node_modules` 残留目录（或重装 profile）。

## 安装

### 作为 DSH profile 插件（推荐）

```powershell
dsh plugin --profile web add github:astraytraveller/dsh-store-prune

# 想锁定版本就带上 tag 或 commit
dsh plugin --profile web add github:astraytraveller/dsh-store-prune#v1.1.2

# 卸载
dsh plugin --profile web remove dsh-store-prune
```

plugin 在**下次 profile 启动**时生效（重启 DSH）。它通过 `cordis.patch.yml` 把自己登记进 profile 的 `dsh.profile.bundles`。

要求：支持 profile bundle 的 DSH、`git`、Python 3.11+（只用标准库，引擎用的是 `sqlite3`）。开发和测试都在 Windows 上；引擎本身基本可移植，安装监视器是 Windows 专属（用 `Get-CimInstance` 查 pnpm 进程）。

### 独立使用（不装 DSH）

Python 引擎完全不依赖 DSH：

```powershell
cd scripts

python .\prune-orphans.py                 # dry run：只报告（这是默认行为）
python .\prune-orphans.py --execute       # 真正删除
.\prune-orphans.ps1 -Execute              # 同上，带按日期分文件的日志
python .\watch-installs.py --execute      # 持续监视安装活动，Ctrl+C 退出
```

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_STORE_PRUNE_DIR` | `<包目录>/scripts` | 工具目录（须同时含 `watch-installs.py` 与 `prune-orphans.py`） |
| `DSH_STORE_PRUNE_LOGS` | `<DSH_STORE_PRUNE_DIR>/logs` | `plugin.log` / `watcher.log` 写在哪里 |
| `DSH_STORE_PRUNE_PYTHON` | `C:\Python314\pythonw.exe` → `python.exe` → PATH 上第一个 `python`/`python3` | 启动监视器用的解释器 |

找不到脚本或解释器时，插件只写一行 `skipped: ...` 日志、不启动任何进程 —— 不会影响 DSH 启动。`apply()` 内部任何异常只记日志、绝不向外抛。

## 插件运行时做什么

- 用 `pythonw.exe watch-installs.py --execute --log <logs>/watcher.log` 启动监视器，`cwd` = scripts 目录；
- 子进程意外退出：30 s 后重启；若 10 s 内连续退出超过 5 次则放弃（等下次 profile 启动）；
- profile 卸载/退出（`ctx.effect` 的 disposer）时杀掉子进程。

监视器自身：

- **触发**：`$DSH_HOME\profiles\*\` 下 `package.json`、`pnpm-lock.yaml` 或 `node_modules\.modules.yaml` 发生变化 —— 覆盖 `dsh plugin install` **和** dshmarket GUI 两条路径；
- **静默判定**：最后一次变动之后还要等 `--quiet-seconds`（默认 90 秒）静默才跑引擎 —— 这样「早早写完 lockfile、但还在慢慢链接」的安装不会被中途剪掉；
- **忙判**：有 pnpm 进程活着就跳过；
- store 自身（`index.db`、`files\`）只参与静默判定、**绝不作为触发条件**，否则清理会触发自己陷入死循环；
- `--cooldown`（默认 600 秒）限制运行频率，`--interval`（默认 20 秒）是轮询周期；
- 引擎被拒绝（exit 3）时只是重新武装、等下一次；
- **触发状态能跨重启存活**：manifest 快照、「有待清理」标记和上次运行时间会落到 `logs\watch-state.json`（原子写入，默认放在 `--log` 旁边，可用 `--state` 指定）。这一点很关键，因为 `dsh plugin add` 会重启 profile、连带换掉监视器进程：新进程如果直接重新拍基线，就会把刚刚落地的这次安装当成「本来就是这样」，永远不会清它。现在新进程会拿**前任留下的快照**做比较，重新等满一个静默窗口，store 安静后照样清理。

## 看日志

- `logs\plugin.log` —— 插件的启停 / 重启 / skip。
- `logs\watcher.log` —— `install activity: <path>`、`watch state: ...`、`running: ...`、`engine exit=0 {...}`、`REFUSED: ...`（超过 1 MB 轮转）。
- `logs\watch-state.json` —— 上面说的触发状态；可以随便删（文件缺失或损坏只意味着下次启动重新拍一次基线）。

健康的稳态运行长这样：

```
store: 16390 files / 721.6 MB; unlinked CAS files: 0; -exec caches: 41
planned: 0 CAS files / 0.0 MB, 0 -exec caches / 0.0 MB, 0 index rows -> total 0.0 MB
```

发现 ghost 目录时，日志还会多一行 `stale node_modules packages not in pnpm-lock.yaml (not protected): ...`，摘要 JSON 里的 `staleNodeModules` 非零。

## 引擎 CLI

```
prune-orphans.py [--execute] [--store PATH] [--project DIR]... [--min-protected N]
                 [--quiet] [--log FILE] [--plan FILE] [--json]
```

- `--project DIR`（可重复）—— 其包受保护的项目。默认：所有带 `node_modules` 的 `$DSH_HOME\profiles\*\`，加上当前目录。
- `--store PATH` —— 覆盖 store 检测。默认顺序：第一个受保护项目的 `node_modules\.modules.yaml` → 其中的 `storeDir`；否则用盘符默认值（`C:` → `%LOCALAPPDATA%\pnpm\store\v11`，其他盘 → `<盘符>:\.pnpm-store\v11`）。pnpm 可能写出的两种写法都能识别：它常用的带引号、带缩进的 `"storeDir": "C:\\...\\store\\v11",`，以及顶层裸写的 `storeDir:`。
- `--plan FILE` —— 把完整计划（文件 / 索引行 / exec 缓存）导出为 JSON。
- 退出码：**0** 正常，**3** 被安全轨拒绝，**1** 出错。

## 回滚

1. 停掉监视器：`dsh plugin --profile web remove dsh-store-prune`（或直接结束进程）。
2. 恢复索引：把 `store\v11\index.db.bak-<时间戳>` 复制回 `index.db`。
3. 万一 profile 的链接出了问题，重装它：`dsh plugin --profile web install` —— 缺什么就从 registry 重新下载。

删 store 文件本身永远不会弄坏 profile：profile 的 `node_modules` 条目**就是**硬链接，而硬链接文件永远不会被删。

## 限制

1. 只清理受保护项目实际在用的那个 store。如果你在别的盘维护 profile，要为它传 `--project`（位于 `$DSH_HOME\profiles` 下的会被自动纳入）。
2. DSH 被**强杀**（不是正常退出）时监视器可能成为孤儿进程 —— 它继续做同样的、无害的工作；下一次启动会再起一个，两者并发时引擎的 `BEGIN IMMEDIATE` 锁会让后到者拒绝执行（exit 3），不会损坏 store。
3. 没有监视器在跑的时候不做清理 —— 但落在这段窗口里的安装不会丢：它的 manifest 变化通过 `watch-state.json` 对下一个监视器依然可见。清理安排在 profile 运行期间是设计使然，因为插件安装本来就发生在那时。
4. pnpm 的 `-exec`（构建缓存）文件只有在引用它的**所有**索引行都被丢弃时才删。
5. 清理从不删除 `node_modules` 本身。lockfile 条目已经消失的 ghost 目录只会被报告、留在原地；要释放仍硬链接在其中的文件，需手动删除该目录（或重装 profile）。没有可用 `pnpm-lock.yaml` 的项目会退回到信任所有 node_modules 包目录的旧行为。

## 测试

```powershell
npm test          # test/smoke.mjs + test/watcher-state.mjs + test/store-detect.mjs + test/lockfile-protection.mjs
```

`test/smoke.mjs` 会建一个临时 `scripts/` 目录（里面是桩 Python 文件），用一个假的 `ctx` 加载插件，断言子进程带着预期参数被启动、`plugin.log` 有记录、disposer 能杀掉它。

`test/watcher-state.mjs` 用桩引擎（`--engine`）、临时 `DSH_HOME` 和临时 `--log` 直接驱动**真正的监视器脚本**，全程不读不写任何真实 pnpm store。它把跨重启的行为钉死：没有监视器时发生的改动，重启后必须仍然被看见、必须被持久化为 pending、还要能再熬过一次重启并最终被清理；同时持久化的「上次运行时间」依然执行 `--cooldown`，损坏的状态文件则退化成重新拍基线而不是让循环崩掉。

`test/store-detect.mjs` 按路径导入引擎、直接问它 store 在哪，用的临时目录里造了一批 `node_modules\.modules.yaml` 样本：pnpm 真实的带引号带缩进写法、同样内容但 CRLF 换行、只有 `virtualStoreDir` 的文件、顶层裸写的 `storeDir:`、以及根本没有 `.modules.yaml` 的项目。它不碰任何真实 store，也不需要 pnpm 进程在跑。把 `DSH_STORE_PRUNE_ENGINE` 指向另一份引擎副本，同一批检查就会跑在它上面 —— 跑在 1.1.0 的检测器上会失败，跑在当前版本上通过。

`test/lockfile-protection.mjs` 会造临时 pnpm store、项目和 SQLite 索引，再拿真实引擎跑夹具：lockfile 里有的包（含 scoped 名、peer 后缀、git/tarball spec）、lockfile 里没有的 ghost 包目录、lockfile 不再列出的旧版本、符号链接/目录联接后面的包，以及没有 lockfile / 不可用 lockfile 的回退。它钉住 1.1.2 的行为：ghost 会被报告且不再保护 store 文件，外部链接和回退项目仍然受保护。不碰任何真实 pnpm store。

四个测试在没有可用 Python 解释器时都跳过（exit 0）。跑监视器测试时最好没有 pnpm 进程在跑 —— 监视器在有 pnpm 活着时会故意重新武装而不是清理。

诚实的进度说明：插件层与监视器的触发状态由上面这些测试覆盖，引擎由 dry-run 加开发机上的受控 `--execute` 验证过（2026-10-02 那次清理在 722 MB 的 store 里删掉 288 个 CAS 文件 / 2.0 MB）。唯一长期没有观察到的是**「装插件 → 静默 → 跨 profile 重启完成清理」**这条链路，而这正是 1.1.0 修掉的问题：2026-10-02 那次 `dsh plugin add` 在 profile 重启前 53 秒落地，接任的监视器重新拍了基线，留下的 42 个 CAS 文件 / 399 KB（外加 1 个 `-exec` 缓存 / 1.5 KB）一直躺到手工补扫。`test/watcher-state.mjs` 跑在 1.0.0 的监视器上会失败，跑在当前版本上通过。

1.1.1 修的是一个更安静的问题 —— 它不是在运行时暴露的，而是手动去看某个 profile 的 `node_modules\.modules.yaml` 才发现的：检测用的正则只认顶层裸写的 `storeDir:`，而 pnpm 实际写成带引号、带缩进的样子 —— `  "storeDir": "C:\\Users\\you\\AppData\\Local\\pnpm\\store\\v11",`。于是检测从来没命中过，每次运行都静默退回到盘符默认值。作者这台机器上默认值恰好就是正确的 store，这正是它一直看起来「没问题」的原因；而如果 profile 是从别的盘的 store（或带 `--store`）装出来的，清理就会指向错的目录。`test/store-detect.mjs` 跑在 1.1.0 的引擎上会失败，跑在当前版本上通过。

1.1.2 修的是同一个信任问题的安静变体：卸载只完成一半时，manifest 和 lockfile 里的条目已经没了，`node_modules` 里却还留着包目录和 `package.json`，旧保护逻辑把这个 ghost 当成已安装。2026-12-14 三个这样的组合让 539 个已无硬链接的 CAS 文件 / 110 MB 被继续保护，而 profile 其实早已卸载了那些包。引擎现在会用项目的 `pnpm-lock.yaml` 交叉核对 `node_modules` 里的包（剥离 peer 后缀，git/tarball 条目按包名匹配，DSH 宿主链接这类符号链接/目录联接按外部安装信任），并记录/标记它发现的 stale 包。`test/lockfile-protection.mjs` 跑在 1.1.1 的引擎上会失败，跑在当前版本上通过。

## 许可

MIT
