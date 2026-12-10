# 发布群聊版本

正式发布保存在 [eVTOL 的 main 分支](https://github.com/wolf359-ncc-1701/eVTOL/tree/main/collab) 下的 `collab/`。每个通过验收的版本同时更新 main 并建立 `collab-v版本号` 标签。群聊连接的项目仓库与软件发布是两件独立的事。群成员发消息不会触发发布。

1. 更新 `release.json` 和 `CHANGELOG.md`。新增源文件要逐项加入 `release-files.json`。不要加入运行数据、附件、日志、密钥、邀请链接或开发者的本机配置。
2. 使用独立的干净 main 克隆，确认 origin 是指定仓库并执行 `git pull --ff-only`。稀疏克隆可先执行 `git sparse-checkout add collab`。
3. 在开发目录的 `collab` 下运行以下 PowerShell 命令。需要可用的 Chromium、Playwright、PDF 文字提取器，以及测试用的模型服务和本机 Codex 登录。使用 `OPENAI_TEST_PYTHON` 指定装有 OpenAI SDK 的 Python。浏览器测试支持 `ROOM_PLAYWRIGHT` 和 `ROOM_BROWSER`。OpenVSP 验收需要通过 `COLLAB_OPENVSP_EXE` 指定官方 `vspscript.exe` 的绝对路径。项目要求 Node.js 24。真实模型测试会产生用量。测试自己创建隔离房间和合成资料。必须确认浏览器、PDF、四个模型和异机执行器均实际运行，不能用跳过替代。

```powershell
# 指向上一版的只读源码检出；该脚本会用临时目录生成合成房间。
$env:ROOM_PREVIOUS_RELEASE_SERVER = (Resolve-Path '../prior-release/collab/server.mjs').Path
$env:ROOM_LIVE_ACCEPTANCE = '1'
$env:ROOM_LIVE_SMOKE = '1'
$env:ROOM_LIVE_PDF = '1'
npm run test:release
if ($LASTEXITCODE -ne 0) { throw '验收失败，停止发布' }
```

如需取得本次升级基线，可在 eVTOL 仓库执行 `git worktree add --detach ../prior-release collab-v2026.12.05.12`。把上面的路径改为该检出的实际位置。无需生产数据库或线上成员令牌。

4. 运行 `node release-stage.mjs "独立克隆的绝对路径"`。脚本验证分支、远端、文件清单、链接和常见凭据格式，仅暂存协作软件。进入克隆审阅 `git diff --cached --stat`、`git diff --cached`，确认没有运行数据或其他项目改动。核对暂存版本与测试版本相同。
5. 在独立克隆执行下面的命令。用同一次原子推送更新分支和标签。遇到版本重复或远端前进时停止，在最新 main 上重新验收，保留原有标签，不使用强制推送。

```powershell
$v = (Get-Content -Encoding utf8 -Raw collab/release.json | ConvertFrom-Json).version
$tag = "collab-v$v"
git commit -m "Release project room $v"
if ($LASTEXITCODE -ne 0) { throw '提交失败' }
git tag $tag HEAD
if ($LASTEXITCODE -ne 0) { throw '标签创建失败' }
git push --atomic origin HEAD:refs/heads/main "refs/tags/${tag}:refs/tags/${tag}"
if ($LASTEXITCODE -ne 0) { throw '推送失败' }
git ls-remote origin refs/heads/main "refs/tags/$tag"
```

6. 宿主在开发目录执行 `./reload-room.ps1`。脚本会备份数据库，等待正在执行的任务结束，检查监听进程后才切换。核对本机与 Tailscale 的 `/health` 版本、登录态及成员能看到的更新说明。已运行的朋友端 worker 需要下载新版执行器并重启。
