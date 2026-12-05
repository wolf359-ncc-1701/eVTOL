# 多人协作室执行层重构方案

用户已确认执行。当前基线是 2026.12.05.9，提交 679f782。生产房间在实施和测试期间继续使用已发布版本。

## 阶段 1　原生工具调用

- [ ] 在隔离房间用合成数据探测 8045 上 Hydrogen、Neon、Carbon 的 Chat / Responses、多轮与并行能力。单独验证 Codex app-server 动态工具的实际回调，以及远端 worker 的协议版本。不能把模型列表当作能力证明。默认不允许无声回退到文本协议。
- [ ] 建立一个工具目录。对模型使用 workspace_list、workspace_search、workspace_read、workspace_check，对内映射为已有 workspace.* 操作。宿主验证房间、任务、执行器、权限、参数与相对路径。
- [ ] Chat 维护 system/user/assistant/tool 消息，用 tool_call_id 回填。Responses 保留原生 items，用 call_id 关联 function_call 和 function_call_output，并保留下一轮所需的协议数据。推理数据和工具参数不进入公开聊天。首轮加入附件和项目资料，后续只追加新消息；无状态 HTTP 接口仍可能需要重传历史。
- [ ] 覆盖流式交错片段、非流式响应、多工具、缺失终帧、参数无效、取消和重复 ID。仅对完整且已校验的调用执行工具，同一 ID 不同参数报错。
- [ ] 建议每任务至多 10 个模型轮次（含禁用工具的收尾轮）、24 个工具调用、同批最多并发 6 个只读调用。先预留预算，再并行执行；分别捕获失败、按原声明顺序回填。对相同读取复用结果，各 ID 有独立回执。保留输出滑块、上下文尺寸限制及取消机制。同步修改远程接口现在的 8 次限制。
- [ ] 默认 Codex 只注册本房间的动态工具，保持无本机环境、无外部 MCP 及原审批边界；已经明确批准的原生执行器走原有权限策略。旧协议的历史误交付识别仍可读取旧数据。极旧模型仅通过显式管理员配置走兼容路径。
- **放行**　五份随机标记文件。第一轮发五次读取，第二轮返回含五个标记的正文。证明调用时间重叠，逐项验证 start/read/end 回执。覆盖一个调用失败、跨房间同名文件、断流不执行。固定响应验证准确轮次，真实模型另外记录实测轮次和用时。

## 阶段 2　显式交付工具

- [ ] 在执行模式注册 artifact_create，内部调用 artifact.create。支持 filename、format、content，格式为 docx、md、csv、txt。宿主再验证模式、任务活跃状态、身份、文件名、大小、数量、非空正文和格式。CSV 定义行列、转义和公式防护。
- [ ] 文件以宿主生成的 ID 登记。保存、登记完成后才发送 artifact 事件并回传 fileId。调用 ID、任务和参数摘要用于重复调用去重，失败清理临时文件。写入按任务有序进行。多文件任务后续失败时，已成功提交的文件仍可查看，任务显示部分完成。
- [ ] 默认完全移除根据 requestedFormats 转存聊天正文的逻辑。查询交付引用真实回执；同名、重试、撤回、删除和原生执行器的真实产物均经过既有权限边界。单个调用的 content 是文档正文，最终聊天说明独立。不会用删除首段等启发式办法清理正文。
- **放行**　一项任务分别产出 Word 和 Markdown；另一成员在任务结束前收到文件卡，独立下载、解包核对。另测 CSV、TXT、计划模式、写入失败、重复请求、部分完成和仅提及文件名的情况。

## 阶段 3　并发与流式事件

- [ ] 按实际执行权限领取任务。只读任务共享讨论读取权；修改共享工作树的已批准原生任务持有独占权，等待写入的任务不会饿死。不明确的执行器保守分类。限制全局和单执行器并发。按任务绑定消息截止位置、附件与仓库版本。唯一 ID 的新附件通过短事务发布。
- [ ] 按任务订阅事件，补齐订阅与初始快照之间的竞态。终态和文件回执持久化，增量附序号、内存回放有界；断线按游标恢复或读取快照。Responses 和 Chat 桥共用事件源，真实公开正文增量在任务结束前送达。保留浏览器折叠偏好和滚动位置。重试、取消、慢客户端及监听器清理分别测试。
- [ ] 远端关键事件立即上报，收到确认才出队，使用序号去重。保留 5 秒心跳做在线检测。读写文件与交付的成功事件由实际执行操作的一方产生，宿主不能采信远端任意声明的成功记录。
- **放行**　两成员在同一讨论分别调用 Hydrogen 和 Neon，用同步屏障证明实际执行重叠，并验证两者都在各自结束前收到正文。原生写任务互斥、任务断线重连、取消后无迟到动作、不同房间不串流也必须通过。

## 阶段 4　目录和工程边界

- [ ] 阶段 3 和多人交付验证通过即冻结新增功能。阶段 4 只迁移目录、拆分函数、整理排版与打包。新代码及修改的逻辑一律采用可读的多行形式。
- [ ] 建立 src/runtime、src/providers、src/server、src/web 和 tests。添加 package.json、npm test 和完整发布验收命令。保留现有启动入口或兼容包装、数据库和附件路径；一起更新 Windows 启动、worker ZIP、静态资源和发布白名单。
- **放行**　干净检出一键测试，下载版 worker 可启动，复制一份旧版数据库做升级回归。本机与 Tailscale 入口能登录、看历史、读文件。发布模式缺失浏览器、真实模型或执行器即停止。此版继续发布到 eVTOL/main 的 collab 子目录，不新建仓库。

## 影响文件清单

下表文件名以 collab 目录为基准。新增文件名为建议名。

| 阶段 | 修改的现有文件 | 拟新增 |
| --- | --- | --- |
| 1 | provider-response.mjs、agent-runtime.mjs、jobs.mjs、worker.mjs、codex-text.mjs、codex-runner.mjs、server.mjs、activity.mjs、capabilities.mjs、task-options.mjs、worker-kit.mjs；provider-response.test.mjs、agent-runtime.test.mjs、bundle-flow.test.mjs、multi-member-delivery.e2e.test.mjs | tool-registry.mjs、provider-turn.mjs、native-tools.e2e.test.mjs |
| 2 | artifact-factory.mjs、word-delivery.mjs、attachments.mjs、store.mjs、agent-runtime.mjs、jobs.mjs、server.mjs、worker.mjs、activity.mjs、public/app.js、public/room-files.js；word-delivery.test.mjs、attachments.test.mjs、delivery-lookup.test.mjs、multi-member-delivery.e2e.test.mjs | artifact-receipts.mjs、artifact-tools.e2e.test.mjs |
| 3 | jobs.mjs、activity.mjs、server.mjs、responses-bridge.mjs、worker.mjs、agent-space.mjs、workspace-access.mjs、public/app.js；activity.browser.test.mjs、motion.browser.test.mjs、responses-bridge.test.mjs、multi-member-delivery.e2e.test.mjs | task-events.mjs、concurrent-streams.e2e.test.mjs |
| 4 | 上述模块、测试及导入；worker-kit.mjs、reload-room.ps1、open-room.ps1、webui 下的启动脚本、release-stage.mjs、release-stage.test.mjs、README.md、ARCHITECTURE.md、RELEASING.md、远程执行器.md、多人验收.md | 四个 src 子目录、tests、package.json |

各阶段维护 release-files.json；发布时更新 release.json 和 CHANGELOG.md。每阶段先运行失败用例，再跑单元测试、专项端到端和真实五链路多人验收。上一阶段任一必测项不通过、不实际运行，下一阶段不开始。每个通过的版本按现有约定提交 main 和标签。上线前备份并等待在途任务结束，回退应用代码时不覆盖更新后的群聊数据。测试使用合成文件和隔离房间，不重放真实成员消息。
