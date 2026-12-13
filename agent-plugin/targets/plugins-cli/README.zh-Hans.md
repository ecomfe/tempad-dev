# TemPad Dev Agent Plugin

[English](./README.md)

在你的 coding agent 或 IDE 中读取、编辑和实现 Figma 设计。这个插件包含：

- `design-in-figma`：创建和修改原生 Figma 设计，按任务需要复用可访问的组件、变量和样式。
- `figma-design-to-code`：读取 Figma 设计信息，结合项目已有组件和约定实现 UI。
- TemPad Dev MCP server 配置：连接浏览器中打开的 Figma 文件。

需要安装 TemPad Dev 浏览器扩展。画布编辑还需要 Figma Design 文件的编辑权限。手动检查设计和输出插件的完整说明见 [使用指南](https://github.com/ecomfe/tempad-dev/blob/main/README.zh-Hans.md)。

本插件遵循 [Agent Plugins 1.0](https://agent-plugins.org/)，并从同一份内容源发布一个标准包
（供自行适配该标准的客户端使用）、一个 `plugins` CLI 兼容包，以及每个原生宿主各一个包。Codex 与 Claude 请优先使用原生安装。
Codex App 通过 MCP 元数据和原生 IPC 绑定任务，其插件不注册生命周期 hooks。

## Cursor 和 VS Code 安装

Cursor 和 VS Code 请指定对应的 target：

```bash
npx plugins add ecomfe/tempad-dev --target cursor
npx plugins add ecomfe/tempad-dev --target vscode
```

安装器读取 `.plugin/marketplace.json`，安装生成的 `plugins-cli` 兼容包，其中包含两个 skill
和 MCP 配置，不包含生命周期 hooks。此路径已通过 `plugins@1.3.4` 验证。支持 Agent Plugins 1.0
的客户端可使用独立的 `agent-plugin/targets/standard` 标准包；当前 `plugins` CLI 不读取该格式。

## Codex 和 Claude 安装

使用以下原生 marketplace 流程。Claude 提示时，请检查并信任插件的生命周期 hooks；Codex 不注册 hooks。
`--sparse` 将检出范围限制为对应宿主的 marketplace 和生成包，包含所需的 skill 及 hooks。
Codex 为每个路径重复指定 `--sparse`；Claude 在一个 `--sparse` 后接受多个路径。
Cursor 和 VS Code 使用的 `plugins` CLI 没有对应参数。

### Codex

```bash
codex plugin marketplace add ecomfe/tempad-dev --ref main --sparse .agents --sparse agent-plugin/targets/codex
codex plugin add tempad-dev@tempad-dev
```

添加 marketplace 后，也可以从 Codex 应用的插件目录安装 **TemPad Dev**。

Codex 包将工具超时设为 300 秒，让 Hub 有时间在客户端停止等待前返回较慢画布操作的结果，
或明确报告结果未知。
MCP 启动超时设为 120 秒，为 npm 下载和首次运行时准备留出余量；实际启动耗时仍受网络状况影响。

### Claude Code 和 Claude Desktop

```bash
claude plugin marketplace add ecomfe/tempad-dev --sparse .claude-plugin agent-plugin/targets/claude
claude plugin install tempad-dev@tempad-dev
```

添加 marketplace 后，该插件也会出现在 Claude Desktop 中。

不支持 Agent Plugin 的客户端，请按照
[完整配置指南](https://github.com/ecomfe/tempad-dev/blob/main/README.zh-Hans.md#agent-集成)直接配置 MCP 并安装独立 skill。

## 使用

使用前，请在 Figma 中打开 TemPad Dev，然后进入 **Preferences → Agent integration**
并启用 **MCP access**。启用后，只要当前 Figma Design 文件可编辑，即可进行画布创作。

设计任务的状态栏显示 agent 状态、Stop/Done 和评论入口。Stop 会立即阻止当前任务继续写入，
在执行中的操作结束后永久取消该任务；重新连接也不会恢复它。后续设计工作需要明确开始新任务。

正常配置只需完成 TemPad Dev 扩展设置并安装本插件，无需另行配置控制地址、
环境变量或辅助服务。

评论目前仅支持通过兼容 Codex App 的原生会话通道发送。Queue 将整批评论交给宿主的原生队列，
等待会话可以执行时再处理。宿主确认接收后，TemPad Dev 会清空本批评论和标记、停止发送指示，
并允许继续输入下一批；这表示已接收，不表示 agent 已完成修改。如果原生入队不可用，
Queue 会在 Hub 中等待已有排队消息清空、会话能接收新回复，此时发送指示会保留到确认接收。
如果无法确认队列状态，会保留评论并报告发送错误。兼容宿主也支持原生服务端队列入队，
这些消息可能会在 Codex 下一次刷新队列时才显示。
支持 Steer 时，可将评论追加到正在执行的回复，空闲时直接开始新回复。投递失败或结果不确定时保留草稿，
结果不确定的评论不会自动重发，也不会回退到 hooks。

| 编辑位置           | Enter 或点击提交按钮 | Command/Ctrl+Enter 或 Command/Ctrl+点击  |
| ------------------ | -------------------- | ---------------------------------------- |
| 元素评论           | 保存当前评论，不发送 | Save & Queue：保存当前评论并排队整批评论 |
| 状态栏中的总体评论 | 排队整批评论         | 支持 Steer 时发送整批评论                |

整批评论包含全部已保存的元素评论和总体评论；两个编辑器中都可以用 Shift+Enter 换行。
不支持 Steer 时，使用该快捷键会保留草稿。松开 Command/Ctrl 后按 Enter 即可排队。
草稿按文件、会话和任务隔离，关闭标签页后仍保留，恢复草稿不会自动发送。

Codex App 的任务绑定和状态同步使用 MCP 元数据及原生 IPC，不依赖 hooks。仅支持 Queue 时，
Stop 会阻止当前任务继续编辑设计，桌面端仍可能继续回复。支持中断时，Stop 只针对绑定的
回合，不会中断较新的回合。Stop 和 Done 会移除当前任务尚未执行的
原生队列评论，保留其它消息；清理失败后会在重新连接时重试，已被宿主取走的输入无法撤回。
宿主不可用时，本地取消仍然生效。Claude 保留生命周期和 Stop 通知 hooks；Claude、Codex CLI
等尚未接入原生投递的客户端提供任务状态和 Stop/Done，但不显示评论入口，已有草稿不会删除。
Claude 会在下一个启用 hook 的工具边界收到 Stop 通知。任务暂停可用新的 lease epoch 恢复，
恢复后必须先重新读取画布才能写入；取消的任务不能恢复。Agent 会遵守 Stop，不会自动创建
替代任务；必要或用户要求的后续设计工作可以显式开始新任务，无需另行在 Figma 中解锁。
TemPad Dev 会在投递前核实原会话，无需手动配置连接。
当前验证范围详见
[任务与客户端设计](https://github.com/ecomfe/tempad-dev/blob/main/docs/extension/mcp-design-tasks.md)。

原生适配器在 macOS/Linux 上使用 Unix socket，在 Windows 上使用 Codex 的本机 Named Pipe。
已在 macOS Codex App 26.908.70816 上实测 Steer，以及暂停状态下的原生队列入队和移除。
自动执行和完整的已安装插件/Figma UI 流程仍待实测；Windows/Linux 的证据限于源码检查和
自动化测试，尚不能据此宣称完整宿主支持。

Agent 会在对话中报告结果并附上 Figma 链接，用户可以继续提出后续要求。
任务工具返回文本和结构化数据。

## 升级

设计 skill 已更名为 `design-in-figma`，与展示名 **Design in Figma** 一致。
请将已保存的 `figma-canvas-authoring` 调用更新为新名称；单独安装 skill 的用户，
安装新版后还应移除旧名称的 skill。
旧版扩展中的安装命令仍会在旧名称下安装迁移说明，其中包含新版设计 skill 的安装命令。

如需使用完整的 1.0 发布，请将 TemPad Dev 扩展、MCP server、Agent Plugin（或其独立 skill）
均更新到 **1.0.0 或更高版本**。
MCP server 要求 Node.js **22.x、24.x 或 26+**。
如需使用 Figma 的 beta 3D 变换，请将扩展更新到 **1.1.0 或更高版本**，
并将 Agent Plugin 更新到 **1.0.2 或更高版本**，然后重新加载 Figma 并更新已安装的 skill。
MCP **1.0.3** 已支持所需字段的传输，无需配套升级 MCP。
MCP **1.0.4** 补充了稀疏 3D 回读和字段省略语义的工具描述。
MCP 2.x 要求 TemPad Dev 浏览器扩展为 **1.0.0 或更高版本**。使用标准插件配置时，
旧连接全部断开且运行时退出后，MCP 2.0.1 会自动升级[托管的 1.x Hub](https://github.com/ecomfe/tempad-dev/blob/main/packages/mcp-server/README.zh-Hans.md#将托管-hub-升级到-20)。

1. 将浏览器扩展更新到 1.0.0 或更高版本并重新加载 Figma 标签页。
2. 通过原先使用的客户端或安装器更新 plugin。独立配置时，请同时更新
   `figma-design-to-code` 和 `design-in-figma`。
3. 正式版 MCP 配置使用 `@tempad-dev/mcp@latest`；请替换旧的 `@alpha` 或固定 alpha 版本。
   Plugin 1.0.0 配合 MCP 1.0.0 或更高版本，会在 macOS、Linux 和 Windows 上启用经过校验的后台下载，
   在支持切换等待的 MCP 会话空闲时自动切换兼容的 Hub。Claude 还要求已验证的会话和支持回执与重试的 hook。
   从未启用更新的 Hub 升级时，需先断开所有 TemPad MCP client，
   再重启其 MCP server，一次即可。入口进程、已安装插件和不兼容的运行时改动仍需按原方式更新或重启。
   详见[运行时更新控制](https://github.com/ecomfe/tempad-dev/blob/main/packages/mcp-server/README.zh-Hans.md#运行时更新100)。
4. 打开 TemPad Dev 并启用 **MCP access**；需要选择会话时，点击目标 Figma 标签页内的 MCP
   badge。该 badge 选择默认文件；agent 也可以发现已连接会话，并通过精确 session ID
   指定独立读取的目标。

## 封装内容源

所有内容只在 `agent-plugin/src/` 下编写一次，由 `pnpm agent-plugin:build` 生成各个产物。
所有产物都是生成的，请勿直接编辑。

| 路径                               | 作用                                   |
| ---------------------------------- | -------------------------------------- |
| `agent-plugin/src/plugin.json`     | 标准清单，拥有全部公共 metadata        |
| `agent-plugin/src/mcp.json`        | 标准 MCP 配置                          |
| `agent-plugin/src/skills/`         | 两个 skill                             |
| `agent-plugin/src/clients/claude/` | Claude 生命周期 hooks                  |
| `agent-plugin/src/clients/codex/`  | Codex 目录展示信息及 MCP 超时设置      |
| `agent-plugin/src/clients/shared/` | 宿主共用的 hook 传输脚本               |
| `agent-plugin/targets/standard`    | 生成产物，同时是独立 skills 的安装地址 |
| `agent-plugin/targets/plugins-cli` | 为 `plugins` CLI 生成的兼容包          |
| `agent-plugin/targets/codex`       | 生成的 Codex marketplace 包            |
| `agent-plugin/targets/claude`      | 生成的 Claude marketplace 包           |

每个产物只携带自己的安装方式会读取的内容。标准客户端会自行把 `plugin.json` 适配到宿主，
因此在它旁边放置宿主清单会让同一个包出现第二个事实来源；两个宿主产物同理省略标准清单
以及对方宿主的目录。只有 Claude 会加载生命周期 hooks，因此只有 `targets/claude` 携带 `clients/`。
`plugins-cli` 包使用 `.plugin/plugin.json` 和 `.mcp.json`，由独立生成的 marketplace 入口路由，
避免 CLI 选中 Claude 包。修改封装后运行 `pnpm agent-plugin:check-installer`，验证实际 CLI 的发现结果。
