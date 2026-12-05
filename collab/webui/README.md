# 本机 Open WebUI

打开 [Open WebUI](http://127.0.0.1:8788/)，用 `owner@project.local` 登录。运行同目录的 `copy-login.ps1` 可将初始随机密码复制到当前 Windows 用户的剪贴板，45 秒后脚本会尝试清空它。密码由 Windows DPAPI 加密保存。如果在界面中改过密码，请使用新密码。

首次配置会创建一个名为 `tan-heli` 的私有群组频道。可以从侧栏进入频道，在消息中键入 `@`，从提示列表选择模型。管理员可以添加用户并邀请他们加入。新用户自行注册默认关闭。本服务只监听 `127.0.0.1`，其他设备无法直接使用这个地址。

本地路由模型跟随协作室的内建登记表，目前包含 Neon、Hydrogen、Carbon、Opus 和 Sonnet。在 `collab/` 目录运行 `node scripts/list-router-agents.mjs` 可查看模型 ID。启动脚本和配置脚本都通过 `PATH` 中的 Node.js 读取这份清单。配置脚本创建对应的 `project-*` 别名，Neon 保留原有的 `project-gemini` 别名。

`project-codex` 由协作室在 8787 提供，需要宿主在协作室审批。

两套界面各自保存聊天记录。通过 Open WebUI 调用 `project-codex` 会在协作室生成待审批任务。直接发给本地路由模型的聊天记录保存在 Open WebUI。

## 本机配置

- 安装的是 Open WebUI 0.13.5 的官方 Python wheel，配套使用[同版本的轻量依赖](https://github.com/open-webui/open-webui/blob/v0.13.5/backend/requirements-slim.txt)。语音转写、本地嵌入、文档检索与受管远程终端均未在此配置中验证。
- 运行环境、私有数据与下载缓存位于 `E:\TAN-HELI-OpenWebUI`。为兼容 Windows，`windows-temp.ps1` 在独立环境中将上游一处硬编码的 Unix 临时目录改为 Python 自动选择的临时目录。该脚本验证原始代码，避免误改后续发行版本。
- 启动脚本运行时读取现有本地路由配置，以及协作室的 `collab/data/webui.key`。凭据只通过进程环境注入。数据库中的全局设置持久化已关闭，因此界面中的全局设置修改不保证在重启后保留。聊天、账号、频道和模型别名保存在私有数据库中。
- 重启系统后，先启动 8787 协作室并确认 8045 模型路由在线，再运行同目录的 `start.ps1`。检查 [健康端点](http://127.0.0.1:8788/health) 是否返回 `{"status":true}`。这里没有注册 Windows 开机服务。
- 如需重新构建环境，在 PowerShell 中运行 `.\install.ps1 -Python <Python-3.12-解释器路径>`、`.\start.ps1`，等待健康检查通过后运行 `.\bootstrap.ps1`。配置脚本可重复运行，并会输出频道的实际地址和当前可见模型。已通过界面改过管理员密码后，请使用新密码手动维护频道和模型。

功能说明见[官方频道文档](https://docs.openwebui.com/features/channels/)与[官方配置文档](https://docs.openwebui.com/reference/env-configuration/)。
