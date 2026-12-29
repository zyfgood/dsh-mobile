# Changelog

## 0.3.0 — 未发布

- **修「手机新建的会话在桌面端显示未分组」**：桌面端分组只认工作区账本（`sessionIds`），绝不从会话 cwd 派生，而 `session.create` 的 `workspaceId` 与 `cwd` 互斥——只传目录时宿主不会把工作区登记这条会话。现在新建会话后按目录解析工作区并 `attachSession`，会话直接落在对应工作区分组里；目录尚无工作区时保持未分组。
- 新增 `POST /api/sessions/:id/attach`：把已经散落在「未分组」的历史会话补登回其工作目录对应的工作区（同一套 `attachSession` 校验，不擅自建组）。
- 新增 `GET /api/workspaces`：工作区清单 `{ id, path, title, sessionCount }` —— 某个目录是不是工作区，只有这份账本说了算。
- 新增 `scripts/backfill-ungrouped.mjs`：先体检再 `--apply`，把历史「未分组」会话批量归回工作区；默认只处理有正文的会话，避免把迁移遗留的空白会话灌进分组。
- 修离线冒烟测试：`scripts/smoke-test.mjs` 的导入路径（`../lib/index.js`），并导出 `MobileServer` 供其驱动；补齐归组相关的 6 个用例。
- 手机端支持**上传附件/图片**：📎 按钮选择文件，原始字节流经宿主 `fileUploads` 落账为收据，随消息以文件内容部分发出；图片（png/jpeg/webp/gif）优先走图片通道，被宿主拒绝时自动回退为普通文件。
- 手机端支持**直接回答 agent 的提问**（`ask_user_question`）：跟随会话时问题以卡片实时推送到手机，选项/多选/自由输入与桌面端一致；手机与桌面端竞速作答，先给出答案的一方生效。
- 提问超时自动转为「补答」卡片：重新打开会话、断线重连、下拉刷新都能看到未答问题并补答。
- 消息气泡显示已发送消息的附件名；宿主配置新增 `allowUpload` / `maxUploadMb` / `answerQuestions`。
- 修 **DSH ≥ 0.3 上桌面 📱 面板拿不到状态/二维码**：旧的 `connection.requestRejection` 围栏在 0.3 已被宿主移除，调用抛出的 TypeError 被吞后把所有已登录桌面请求判为 403；改为与 0.3+ 宿主一致，由 `webserver/authorize` 在派发前集中鉴权（未登录仍是宿主的 401），插件不再自建围栏——与 dsh-whale-girl 0.3.2 同款修法。手机端服务此前不受影响。
- npm 包不再附带本机运维脚本 `scripts/restart-and-verify.ps1`（会强杀桌面端进程，路径写死本机）。

## 0.2.0 — 2026-10-22

- 新增客户端服务 `dshMobile`（`open/close/toggle/getSnapshot/subscribe/setExternalLauncher`），供桌宠等插件接管手机入口。
- 手机面板支持锚定到桌宠上方，窗口边缘自动翻转；桌宠可见时自动隐藏独立悬浮按钮，桌宠隐藏时回退显示。
- `/dsh-mobile/status` 新增 `clients`（当前 SSE 查看连接数）和 `lastLoginAt`。
- 面板显示正在查看的手机连接数。
- 与 `@zyfgood/dsh-whale-girl` 0.3.0 联动：鲸鱼鳍里的手机、右键菜单入口、手机连上时的桌宠反应。

## 0.1.0 — 2026-10-22

首个公开版本。

- 独立的手机端 HTTP(S) 服务，绑定 `0.0.0.0:35888`（端口占用可自动顺延），不改变桌面 Web GUI 的 loopback 绑定。
- 访问令牌 + HMAC 签名 HttpOnly Cookie、登录限速、Origin/Sec-Fetch-Site 检查、CSP、请求体上限。
- 会话列表、搜索、空白会话开关、运行状态、任务进度。
- 会话历史分页、SSE 实时事件、模型流式输出（`assistant-stream`）、断线重连。
- 继续对话、停止回复、新建会话；子代理会话默认隐藏且只读。
- 手机端 Markdown（标题/列表/表格/代码块/链接/粗体/斜体）、思考过程与工具调用折叠。
- 桌面 GUI 左下角 📱 面板：二维码、访问链接、实际端口和服务状态。
- PWA manifest、SVG/PNG 图标、登录页与暗色/亮色自适应。
- DSH 插件清单：`dsh.bundle.patch` + `dsh.client` + `dsh.catalog`。
- desktop profile 本地安装脚本（含备份、幂等检查）。
