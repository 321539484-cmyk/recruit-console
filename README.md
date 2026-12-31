# 招聘自动化 · DSH 侧边栏控制台

一个给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的插件：在侧边栏加一个 **「招聘自动化」** 入口，点开就是整页控制台——

- **打招呼闸门**：自动打招呼总开关（默认关）、每日上限（默认 30）。
- **今日战况**：今天已打招呼数 / 每日上限、分岗位计数、剩余名额。
- **今日执行花费**：按模型回报的 token 用量与官方价目表估算的今日花费。
- **最近一次筛选**：各岗位的推荐数与达标数。
- **岗位标准**：每个岗位的六项标准都可改——岗位名称、核心岗位职责、核心能力，以及
  **CHECK 1 → CHECK 2 → CHECK 3** 三关（逐关判定、序贯一票否决，三关全过才算达标）。
  六项必须填全才能保存；填全后勾选「参与筛选」。
- **+ 新增岗位 / 删除确认**：直接在页面上新建或删除岗位。
- **最近打招呼**：今天最近的打招呼记录与核验结果。

页面只写你本地的 JSON 文件，不采集、不上传任何数据。

---

## 安装

### 推荐：一条指令装全套（跨 AI 工作区 + 本控制台）

把下面这段话整段发给能操作本机文件的 AI 助手（Claude Code / Codex / Cursor / Qoder / Gemini CLI / GitHub Copilot / DeepSeek Harness 等）：

```text
请帮我安装「招聘自动化」套装：先读取并严格按照 https://raw.githubusercontent.com/321539484-cmyk/recruit-automation/main/AGENT_INSTALL.md 里的步骤执行（如果这个链接打不开，改读 https://github.com/321539484-cmyk/recruit-automation/blob/main/AGENT_INSTALL.md）；装好后直接读工作区里的 AGENTS.md 和 CONTEXT.md，带我完成岗位初始化。
```

安装说明会先装好本地招聘工作区（skills + 执行引擎 + 自检），如果宿主是 DSH 再自动调用 `plugin_manager` 安装本插件，并写入 `~/.recruit-console.json` 让控制台和工作区读写同一份 `engine/profiles.json`、`engine/state.json` 与 `runtime/`。之后 **刷新 DSH 页面（F5）**，侧边栏就会出现「招聘自动化」。

### 只装本插件（已有工作区）

本仓库是 **DSH 插件**（`recruit-console`）。只装控制台时，把下面这段话发给装有 DeepSeek Harness 的 AI 助手：

```text
请帮我安装并启用 DSH 插件 github:321539484-cmyk/recruit-console
用插件管理器的 install_bundle 安装这个 GitHub 仓库；装好后确认 recruit-console 已启用。
成功后告诉我：需要刷新 DSH 页面，侧边栏出现「招聘自动化」。
```

AI 会调用 DSH 的插件管理能力完成安装；如果系统弹出安装确认，按提示点确认即可。
装好后在浏览器里 **刷新 DSH 的 Web 页面**（F5），侧边栏就会出现「招聘自动化」，点开即可看到上面这些功能。

> 手动方式（给会自己操作 DSH 的人）：在 `plugin_manager` 里 `install_bundle`，
> `target` 填 `github:321539484-cmyk/recruit-console`；若装载后没有立即启用，再用
> `set_plugin` 把 `recruit-console` 的 `enabled` 设为 `true`。
>
> 本插件在「启用时」读取工作区路径（`~/.recruit-console.json` 等）。如果你先装过插件、后装工作区，需要让插件重读指针：在 `plugin_manager` 的 `list_plugins` 里找到 `moduleName: "recruit-console"` 的条目（DSH 0.3.x 实测 `entryId: "include:recruit-console"`；`set_plugin` 的 `target` 填这个 entryId，不是包名），先把 `enabled` 设为 `false`，再设回 `true`（或直接重启 DSH）。已经是 `true` 时再传 `true` 不会重新装载。然后刷新页面。

### 环境要求

- DeepSeek Harness（DSH）Web / 桌面版，带插件管理器（`plugin_manager`）。
- 已验证环境：DSH 0.3.0-rc.3 系列与 DSH 0.4.0-rc.1（`engines.dsh` 声明 `>=0.3.0-rc.3 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`）。
- Node.js ≥ 22（DSH 自带运行环境）。

---

## 首次启动：自动建工作区

插件启用时会解析一个**工作区根目录**，首次运行自动创建：

```
<root>/
  engine/
    profiles.json     两个示例岗位，enabled 都是 false
    state.json        { greetEnabled: false, dailyCap: 30, updatedAt: null }
  runtime/            日志、筛选快照、花费账本等运行时产物
```

`<root>` 的解析顺序（先命中先用）：

1. 插件配置 `config.root`（在插件配置里指定）
2. 环境变量 `RECRUIT_CONSOLE_ROOT`
3. `~/.recruit-console.json` 里的 `{ "root": "/你的/工作区路径" }`
4. 默认 `~/recruit-console`（Windows 即 `C:\Users\<用户名>\recruit-console`）

已有的 `state.json` / `profiles.json` **不会被覆盖**。老的工作区用 `agint/` 目录名也能直接用：
插件会按 `agint/profiles.json`、`engine/profiles.json` 的顺序检测，有哪个用哪个。

### 想用自己已有的招聘工作区？

在用户主目录写一个 `~/.recruit-console.json`：

```json
{ "root": "D:/my-recruiting-workspace" }
```

然后刷新页面即可；控制台读写的就是这个目录里的 `state.json`、`profiles.json` 和 `runtime/`。

---

## 安全边界（请先读）

- **默认关闭**：`greetEnabled: false`、两个示例岗位 `enabled: false`。打开开关、勾选「参与筛选」都只在本地写文件，直到有执行脚本读取它们。
- **插件本身不会替你点「打招呼」**：它只维护闸门与岗位标准，另外提供一个本机判定入口
  （`POST /plugins/recruit-console/api/judge`，以及 `runtime/judge-queue/` 文件队列，
  让工作区脚本可以借用当前 DSH 的模型做简历判定）。
- **真正的寻源 / 筛选 / 打招呼**由工作区里的执行脚本完成（例如跨 AI 工作区
  `recruit-automation-kit` 的 `engine/screen.mjs`、`greet.mjs`）。只有这些脚本存在时，
  打开开关才会触发一轮 `auto-run.mjs --anytime`。
- **仅本机回环访问**：所有 API 路由只接受 `127.0.0.1` / `::1` 的连接。
- **无遥测**：没有网络上报、没有统计埋点，数据都在你的磁盘上。

---

## 文件与数据

| 路径 | 作用 |
| --- | --- |
| `<root>/<agint|engine>/state.json` | 闸门：`greetEnabled`、`dailyCap`、`updatedAt` |
| `<root>/<agint|engine>/profiles.json` | 岗位库：`profiles[]`，每项含六项 `standard` |
| `<root>/runtime/greet-log.jsonl` | 今日战况 / 最近打招呼的数据源 |
| `<root>/runtime/screen/*.json` | 最近一次筛选的快照 |
| `<root>/runtime/cost-ledger/` | 模型判定花费账本 |
| `<root>/runtime/judge-queue/` | 判定任务文件队列（`out/` 为结果） |

控制台 API（均为本机回环）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/plugins/recruit-console/api/state` | 开关、岗位库、今日战况、花费、最近筛选 |
| POST | `/plugins/recruit-console/api/switch` | 修改 `greetEnabled` / `dailyCap` |
| POST | `/plugins/recruit-console/api/profile` | 修改某个岗位 |
| POST | `/plugins/recruit-console/api/profile-create` | 新增岗位（可带 `seed`、`patch`） |
| POST | `/plugins/recruit-console/api/profile-delete` | 删除岗位 |
| POST | `/plugins/recruit-console/api/judge` | 用当前 DSH 模型按岗位标准判定一份简历文本 |

---

## 开发与本地试用

本仓库即插件包本体（`package.json` 的 `dsh.bundle.patch` 指向 `dsh/cordis.patch.yml`）。
在本地改完代码后，可以在 DSH 里对已安装的 `recruit-console` 做一次重载（例如再次
`set_plugin` 启用），再刷新页面查看效果；`lib/index.js` 是宿主半（Node），`client.js`
是浏览器半。无需构建步骤、没有第三方运行时依赖（只用 Node 内置模块与 DSH 注入的服务）。

目录：

```
recruit-console/
├── package.json          插件清单（dsh.bundle / dsh.client / exports / files）
├── dsh/cordis.patch.yml  把本包挂成 cordis 插件
├── lib/index.js          宿主半：路由 + 读写工作区 + 模型判定
├── lib/cost.mjs          花费账本
├── client.js             浏览器半：侧边栏入口 + 控制台整页
├── seed/                 首次启动的示例岗位与默认状态
├── locale/               Plugin Manager 展示用的中英文标题与描述
├── icon.svg              Plugin Manager 图标
└── LICENSE               MIT
```

## 许可

[MIT](LICENSE)。示例岗位与默认状态只用于演示，请换成你自己的岗位要求。
