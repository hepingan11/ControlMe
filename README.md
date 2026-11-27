# ControlMe

这是一个基于 **Fabric 客户端 Mod + 本地 API** 的 Minecraft 控制台。网页只负责展示和提交操作，窗口发现、认证、消息校验和 Minecraft 主线程执行都在后端完成。

ControlMe 可以在游戏聊天中用 `@触发名称` 回答问题，也能按请求执行跟随、采集、合成、蓝图建造和游戏内战斗。对话、模型请求和技能执行结果可在控制台的「对话追踪」查看。

## 当前版本

- Minecraft Java 版：26.1、26.1.1、26.1.2、26.2、26.3
- Fabric Loader 和对应 Minecraft 版本的 Fabric API
- Java 25，构建 Mod 需要 JDK 25
- 控制台使用 Node.js 和 npm，下方命令以 Node.js 22 和 PowerShell 为例
- 控制台默认监听 `127.0.0.1:3210`，Mod API 监听回环地址

## 启动控制台

先将对应版本的 ControlMe JAR 和 Fabric API 放入 Minecraft 实例的 `mods` 目录，再启动游戏。[构建和安装 Fabric Mod](#构建和安装-fabric-mod)

在仓库根目录安装依赖并启动控制台。

```powershell
npm ci
npm start
```

Windows 下也可以运行 `./ControlMe-dashboard.cmd`。打开 <http://127.0.0.1:3210> 后，在顶部选中游戏窗口。需要 AI 回复时，在「设置」中保存模型配置并开启自动回复，然后在游戏里发送 `@ControlMe 你好`（使用配置的触发名称）。

网页使用独立路由，支持直接访问、刷新和浏览器前进/后退：

| 路由 | 内容 |
| --- | --- |
| `/overview` | 工作区总览、最近聊天和快捷入口（默认页面） |
| `/chat` | 聊天记录与消息发送 |
| `/traces` | 每次 AI 对话的实时执行追踪与历史详情 |
| `/automation` | 自动回复运行状态、挖矿和跟随任务 |
| `/world` | 当前窗口的环境与背包状态 |
| `/settings` | AI 模型、自动回复及语音配置 |
| `/parameters` | 水平和垂直扫描范围、寻矿破块上限及挖掘模式 |
| `/knowledge` | 知识条目管理 |
| `/experiences` | 经验提交、审核和批量管理 |

页面模板和交互分别位于 `web/pages/<页面>.html` 和 `web/pages/<页面>.js`，路由表位于 `web/routes.js`，由前端导航和后端页面白名单共用。仅挂载当前页面，首次进入时按需加载；切换页面会保留本次会话的未提交表单，刷新浏览器后不保留。后台每 3 秒刷新连接和当前页面的实时数据，知识库与经验库在进入页面或手动刷新时加载。业务参数、窗口选择和执行权限仍由后端校验。

## AI 对话过程可视化

打开侧边栏的「对话追踪」，或从聊天中心点击「查看 AI 对话过程」。每次命中触发名称都会生成独立记录，包括重复、冷却或忙碌而跳过的消息。

时间线记录触发校验、目标窗口、实际匹配的知识与经验、历史上下文限制、活跃任务、每轮模型请求参数与请求内容、模型可见输出、Token 用量（接口返回时）、工具名称/参数/结果、命令流变量赋值/分支/循环判断、发送确认、语音与经验保存结果。每个事件可展开查看结构化详情，同时显示发生时间、相对耗时和模型轮次。支持搜索、状态筛选、跟随最新、展开/收起、JSON 导出；手动选择历史记录后不会被新触发抢走。

页面通过 SSE 实时接收更新，断线时自动重连并保留定时刷新。模型接口目前采用非流式请求：请求期间显示等待状态，响应完成后展示可见文本及工具调用，不模拟逐字思考，也不保存/展示模型内部思维链或加密推理字段。

记录由后端脱敏后保存到 `data/conversations/`，严格只保留最新 50 次触发。新记录产生时按触发先后清理最早的记录及其本地文件，较早的进行中记录也遵守同一规则；清理诊断记录不会取消正在执行的对话或任务。启动时同样清理超过 50 条的历史记录，已清理的详情接口返回 404，页面自动转到最新记录。每次最多 1000 个事件、4 MB，每个事件详情最多 192 KB；达到详情容量限制会明确标注截断或遗漏，不影响实际执行。重启时保留的未完成记录标记为「已中断」，不会伪装成成功或自动重放操作。目录已加入 Git 忽略规则；可通过 `CONTROLME_TRACES_DIR` 指定其他目录，指定 `CONTROLME_CONFIG_PATH` 时默认与该配置放在同一父目录下的 `conversations/`。记录包含本地聊天及上下文，API Key、窗口令牌和认证字段不会明文写入追踪。

页面顶部显示累计 Token 消耗量，按模型返回的用量累计每轮输入和输出。首次启用时从现存追踪记录汇总，之后累加值单独保存在追踪目录的 `token-usage.json`，清理追踪或重启后继续累计。

只读接口：

- `GET /api/conversations?limit=50&status=running&windowId=...`（`status`、`windowId` 可选，参数由后端校验）
- `GET /api/conversations/<追踪 UUID>`
- `GET /api/conversations/stream`（SSE，仅推送更新通知，详情通过上述接口读取）

验证：`node --test tests/conversation-traces.test.mjs tests/web-routing.test.mjs`。

## 模型预设与当前模型识别

`/settings` 顶部的「模型预设」支持保存最多 20 套连接配置，包括预设名称、模型标识、Base URL、接口格式、API Key、Temperature 和最大回复 Token。点击「保存当前模型为新预设」可从下面的模型表单创建预设，也可以编辑已有预设。保存只更新预设内容；选中预设后点击「切换并生效」才会应用。

切换只修改上述文本模型连接参数，窗口、指令限制、语音配置、系统提示词等继续独立管理。当前正在执行的对话会固定使用开始时的模型、接口、Key 和请求参数，避免一次工具循环中混用不同协议；下一次对话使用新配置。追踪记录会保留该次对话的模型及预设名称。删除预设或编辑已生效预设不会暗中覆盖当前模型参数；如果预设内容与生效参数不再一致，页面会标记为「自定义配置」。

预设 Key 仅保存到后端本地配置文件，读取接口只返回 `apiKeySet`。新增预设时 Key 留空会复制当前生效配置的 Key；编辑已有预设时留空会保留该预设自己的 Key，勾选「清除」才会删除。自动回复开启时，缺少 Key 的预设不能激活。配置操作在后端校验并串行、原子写入，失败时保留原生效配置。旧版配置无需手动迁移。

在游戏里发送 `@ControlMe 你是什么模型？`、`@ControlMe 你现在用的是什么模型？` 或 `@ControlMe what model are you using?`，后端会直接按当前生效配置回答，无需向模型接口发起一次猜测请求。其他对话也会收到后端提供的 `runtime_model_identity` 上下文。这里识别的是实际请求所使用的模型标识；如果网关使用别名，本服务无法独立核验别名背后的真实模型，不会冒充已经核实。

接口：

- `GET /api/automation/model-profiles`：读取脱敏的预设列表、当前预设及模型身份。
- `POST /api/automation/model-profiles`：新增预设，字段为 `name` 及上述六个连接参数。
- `PUT /api/automation/model-profiles/<UUID>`：编辑预设，`apiKey` 留空保留已有值，`clearApiKey: true` 清除。
- `POST /api/automation/model-profiles/<UUID>/activate`：切换并持久化生效。
- `DELETE /api/automation/model-profiles/<UUID>`：删除预设，保留当前连接参数。

验证：`node --test tests/model-profiles.test.mjs tests/model-profile-api.test.mjs tests/web-routing.test.mjs`。重启 Node 控制台后即可使用。

## AI 游戏指令限制

设置页的「AI 指令限制模式」可选白名单或黑名单。两份名单分别保存，每行填写一个完整指令名。

```text
/tpa
/home
/warp
```

后台配置由 `commandPolicyMode`（`whitelist` 或 `blacklist`）、`commandWhitelist` 和 `commandBlacklist` 保存。每份名单最多 64 项，保存时会去除首尾空格、转为小写并去重。默认使用白名单并允许 `/tpa`，空白名单禁用所有 AI 游戏指令。黑名单拦截名单内的指令，空黑名单允许所有格式有效的指令。每次提交时，后端读取最新配置，`minecraft_teleport` 使用同一规则。

后端按第一个完整指令名匹配。白名单中带命名空间的名称需单独填写。黑名单中的 `/tpa` 会拦截 `/tpa`、`/minecraft:tpa` 和 `/essentials:tpa`，`/tpall` 是独立条目。黑名单中的 `/minecraft:tpa` 只匹配该完整名称。参数和参数中的子指令按原文发送。整条指令限单行 256 字符，换行、制表符和其他控制字符会由后端拒绝。

AI 工具模式调用 `minecraft_command`，参数为 `{"command":"/tpa SomePlayer"}`。命令流模式使用 `{"commands":[{"op":"send_command","args":{"command":"/tpa SomePlayer"}}],"reply":""}`。实际调用及结果会显示在「对话追踪」。后端拒绝以 `/` 开头的最终文字回复和普通聊天消息。指令通过 Mod 的专用 `/command` 接口，在游戏主线程调用 Minecraft 的指令发送方法。

调试接口 `POST /api/skills/minecraft_command` 接收 `{"windowId":"<窗口 ID>","command":"/tpa SomePlayer"}`，多窗口时必须指定目标。后端校验参数和当前指令限制。成功返回 `submitted: true` 只表示客户端已提交，实际游戏效果以服务器反馈为准，超时或结果不确定时不要自动重试。

客户端需要加载包含 `/command` 接口的 ControlMe JAR。验证命令为 `node --test tests/minecraft-command.test.mjs tests/web-routing.test.mjs` 和 `python tests/test_command_bridge.py`。

## 本地开发调试

在项目目录执行下面的命令即可启动后端：

```powershell
npm start
```

开发期间使用 Node 的文件监听模式，修改后端文件会自动重启：

```powershell
npm run dev
```

如果蓝图放在 Minecraft 的 `.minecraft\schematics`，可以在启动前指定目录，不需要复制到项目中：

```powershell
$env:CONTROLME_BLUEPRINT_DIR = 'G:\Game\你的实例\.minecraft\schematics'
npm run dev
```

验证服务是否启动：

```powershell
Invoke-RestMethod http://127.0.0.1:3210/api/status
```

如果提示端口 `3210` 已被占用，先停止已运行的 dashboard 进程，再启动 `npm run dev`。

## 目录结构

```text
src/
  core/           自动回复、任务状态、事件队列和工具执行器
  minecraft/      Mod API、Minecraft 数据 schema 和事件适配
  skills/         挖矿、跟随、合成、蓝图等后端技能
  integrations/   外部语音服务适配
  bench/          Numen Bench 数据加载器
tests/            Node、Python 和 Java 回归测试
web/              控制台页面
ControlMe-Mod/    Fabric 客户端 Mod 工程
data/blueprints/  示例蓝图与默认蓝图目录
data/numen-bench/  转换后的 Numen Bench 场景数据
scripts/          Mod 构建产物安装脚本
```

Git 忽略仓库根目录的 `logs/`、`media/`，以及本地运行配置、追踪记录、伴侣记忆、依赖和 Mod 构建产物。Numen Bench 的来源和版本差异见 [data/numen-bench/README.md](data/numen-bench/README.md)。

## 多窗口

新版 Mod 将窗口登记到当前系统用户的共享目录，两个使用不同游戏目录的客户端也能被同一个控制台发现。

```text
<userHome>\.controlme\windows\<instanceId>.json
```

网页会列出所有仍能通过健康检查的实例。检测到多个实例时必须先选择目标窗口；后端会再次校验窗口 ID，避免前端传入过期或伪造的目标。

## 独立伴侣与跨轮记忆

用第二个账号启动安装了本 Mod 的 Minecraft 客户端，使用独立游戏目录并加入同一多人服务器。在控制台顶部按账号名选择伴侣窗口，到自动回复设置保存。后端绑定该账号并读取其窗口的聊天日志。重启客户端后，后端会匹配同一账号的窗口并恢复相应服务器的记忆。

启用自动回复后，在同一服务器的聊天中输入 `@ControlMe 砍树`（使用设置中的触发名），默认采集 16 块原木或菌柄。也可以直接发 `@ControlMe 砍64块金合欢木头`。如果先发 `@ControlMe 砍64块木头`，同一玩家可在两分钟内回复 `@ControlMe 金合欢` 补充树种。后端接单后在后台采集，按背包净增量验收，任务进度可通过 `GET /api/tasks` 查看。

在单人存档中，选择自己的 Minecraft 窗口并启用自动回复，即可用同样的 `@触发名 砍树` 指令。任务按本地账号、存档和维度隔离。此功能需要更新 Mod 和控制台后端。

自动砍树先扫描有天然叶冠、扎根地面的垂直原木，再按相邻树干分组。贴着木板的疑似建筑原木会跳过；每次砍伐前重新验证树冠。优先选择当前可达原木多的树簇，同一树簇尽量从上往下连续处理，再集中拾取。如果视线被天然树叶挡住，会逐片清理并复扫，每块原木最多尝试清理 6 片叶子，每次任务最多清理 64 片。

用 `POST /api/tasks` 和 `{ "action": "cancel", "taskId": "…", "windowId": "…" }` 取消。对可续跑的失败或中断任务，将 `action` 改为 `resume` 并提供伴侣当前的窗口 ID。后端校验伴侣账号、服务器和维度，通过重新读取库存计算剩余数量。断线和服务重启后的中断任务需要显式续跑。

伙伴记忆保存在 `data/companion-memory/`，按伴侣 UUID、服务器地址和可识别的公开聊天发送者隔离。记忆包含双方发言和最近的工具结果片段。累积到 12 轮或超过 20,000 字符时，下一次对话会用当前模型压缩较早的历史，再带着摘要和最近原文回答。每次回答最多带最近 6 轮，摘要调用失败时会保留原始历史并继续回复，单个会话文件最多保留 48 轮原文。私聊与无法识别发送者的聊天跳过长期记忆。

命令行查看窗口：

```powershell
node ./ControlMe-chat-bridge.mjs windows
```

## 构建和安装 Fabric Mod

将 `JAVA_HOME` 指向 JDK 25，在 PowerShell 中按所需的 Minecraft 版本构建。省略 `-Pminecraft_version` 时，默认构建 26.2。

```powershell
cd ControlMe-Mod
.\gradlew.bat build '-Pminecraft_version=26.3'
```

构建产物位于 `ControlMe-Mod\build\<Minecraft版本>\libs\ControlMe-<Minecraft版本>-0.3.0.jar`。将对应的 JAR 和同版本的 Fabric API 放入客户端实际使用的 `<gameDir>\mods`，并移出其中旧版的 ControlMe JAR。PCL 开启版本隔离时，`<gameDir>` 是对应的版本目录。

完全退出 Minecraft 后，可在项目根目录用安装脚本替换并备份旧 JAR。脚本会核对安装前后的 SHA-256。

```powershell
.\scripts\install-mod.ps1 -MinecraftVersion '26.3' -ModsDirectory 'G:\path\to\26.3\mods'
```

安装后重新启动 Minecraft。控制台的窗口标题会显示当前游戏版本。

## API

- `GET /health`
- `GET /state`
- `GET /inventory`
- `POST /chat`，请求体 `{ "message": "..." }`
- `POST /command`，请求体 `{ "command": "/tpa SomePlayer" }`；需要窗口认证，成功包含 `commandBridgeVersion: 1`、`submitted: true`
- `POST /voice`，请求体为不超过 4 MB 的 16 位 PCM WAV，由 Plasmo Voice 客户端 LoopbackSource 播放

每个实例使用启动时生成的 Bearer token。Node 后端只接受本地地址，并在发送前限制消息长度、换行和目标窗口。

## AI 自动回复

打开控制台左侧的「设置」，选择 LLM 接口格式，填写 Base URL、API Key、模型、触发名称和系统提示词，然后启用自动回复。支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。后端增量读取游戏聊天日志，收到 `@触发名称` 消息后按配置处理，并将回复发送到选定的 Minecraft 窗口。

配置保存在项目目录的 `data\auto-reply.json`，API Key 不会通过网页接口明文返回。后端会校验 URL、模型、提示词长度、消息长度、换行和目标窗口。只有一个窗口在线时，自动回复直接使用该窗口，游戏重启后也无需重新保存。多个窗口在线时，在顶部切换「操作窗口」会保存自动回复的目标。如果浏览器恢复的选择与后端绑定不一致，可以点击「将当前窗口用于自动回复」同步。顶部没有选中窗口时，保存设置会保留原有的绑定。

自动回复设置中的“历史消息条数”和“历史上下文字符数”可以自定义发送给 AI 的聊天背景，后端限制范围分别为 1～100 条和 256～30000 个字符；当前消息始终单独保留，不受历史条数限制。

设置中的“同步语音回答”开启后，文字回复发送成功才会生成 WAV，再交给 Minecraft Mod 的 `/voice` 接口。播放方式可选“本机播放”或“模拟麦克风发送给玩家”。模拟麦克风模式会调用 Plasmo Voice 的编码器和 UDP 上行链路，服务器会按正常语音权限、静音状态和语音距离处理，附近玩家可以听见。语音接口支持 OpenAI 兼容、VoiceRSS 免费接口和千问 TTS。VoiceRSS 每天提供 350 次免费请求，注册后取得 API Key，在设置中选择“VoiceRSS 免费（350 次/天）”、填写语音 API Key、语言 `zh-cn` 和音色 `Luli` 即可使用；VoiceRSS 不需要填写 Base URL 或模型。OpenAI 兼容模式仍使用 `/audio/speech`，语音 Base URL 留空时复用 AI Base URL。Minecraft 必须安装 Plasmo Voice（当前整合包中的 `语音模组-fabric-26.2.jar`），并完全重启客户端加载新 Mod。

千问语音：选择“千问 TTS（实时语音合成）”，在“语音 API Key”填写千问平台的 Key，默认模型为 `qwen3-tts-flash-realtime`，音色为 `Cherry`，语言为 `zh-cn`。语音 Base URL 留空时使用[官方模型 API 示例](https://www.qianwenai.com/models/qwen3-tts-flash-realtime#api-reference)中的 `wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime`，也可填写与 Key 对应的百炼 WebSocket 地址（如 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`）；千问不会复用 AI 的 Base URL 或 Key。后端按[客户端事件](https://help.aliyun.com/zh/model-studio/qwen-tts-realtime-client-events)和[服务端事件](https://help.aliyun.com/zh/model-studio/qwen-tts-realtime-server-events)处理实时会话，将 24 kHz、16 位单声道 PCM 合并为 WAV，完整合成成功后才播放；超时、提前断线、无效或超过 4 MB 的音频会报错。语音速度沿用 -10～10，映射为千问的 0.5～2.0 倍速（0 为正常速度）。语音 Key 只保存在后端配置中，不会通过配置读取接口明文返回。验证：`node --test tests/qwen-tts.test.mjs tests/voice.test.mjs`。

自动回复配置接口：

- `GET /api/automation/config`
- `PUT /api/automation/config`

语音排错：设置页的“检查语音连接”调用 `GET /api/voice/status?windowId=...`，会显示语音通道、有效距离、麦克风静音、UDP 连接和最近一次发送错误。Mod 的 `GET /voice` 返回 `voiceBridgeVersion: 2`；旧版仅返回入队成功，必须完全重启 Minecraft 更新。新版 `POST /voice` 等到本机播放或客户端发送完成才返回 `completed: true`，不会把入队当成完成。附近语音使用服务器的普通 `proximity` 通道和默认编码器配置，不会自动改用群组/广播通道；真实麦克风正在发言时拒绝并发发送。模拟麦克风模式默认不回放给发送者，需要用附近另一位玩家确认接收；客户端发送完成不能证明对方已听见。Minecraft 重启后窗口 ID 会变化，多窗口在线时请重新选择并保存目标窗口。回归验证：`python tests/test_voice_bridge.py`、`node --test tests/voice.test.mjs`。

## 知识库

点击网页左侧“知识库”即可添加、编辑、停用或删除条目。每条知识包含标题、关键词和正文，最多保存 200 条；自动回复时会根据触发聊天内容匹配最多 5 条相关知识，并把不超过 12000 个字符的相关内容加入 AI 上下文。

知识库文件保存在 `data\knowledge-base.json`，管理接口为 `GET/POST/PUT/DELETE /api/knowledge-base`。所有条目的标题、关键词、正文长度和 ID 都由后端校验。

## 自主进化与经验学习

自动回复成功后，后端会把本次用户问题、助手回答和技能结果保存为一条“待审核经验”，文件位于 `data\experiences.json`。待审核经验不会进入模型上下文；在网页左侧“经验学习”中审核通过后，系统才会按聊天内容检索并注入相关经验。经验只能影响回答内容和表达，不能改变安全策略、窗口选择、技能参数上限或执行权限。

也可以在游戏中发送明确反馈：`@ControlMe 记住这条` 或 `@ControlMe 以后都这样：先观察实时状态再回答` 会启用最近一条经验；`@ControlMe 回答错了` 会停用最近一条经验。后端只识别这些明确命令，不根据模型自行判断学习结果。经验接口为 `GET/POST/PUT/DELETE /api/experiences`、`POST /api/experiences/:id/approve`、`POST /api/experiences/:id/reject` 和 `POST /api/experiences/feedback`。

Agent 技能协议见 [skill.md](skill.md)。当前技能包括：`minecraft_inventory` 读取非空背包槽位，`minecraft_environment` 读取位置、状态、附近实体和周边方块。Node 接口分别为 `GET /api/skills/minecraft_inventory` 和 `GET /api/skills/minecraft_environment`，命令行入口分别为 `inventory` 和 `environment`。

第一阶段挖矿技能 `minecraft_mining` 已提供有限任务控制：`POST /api/skills/minecraft_mining` 开始，`GET /api/skills/minecraft_mining?windowId=...` 查询，`POST /api/skills/minecraft_mining/stop` 停止。当前 Mod 只扫描玩家周围 5 格内的已加载目标方块；发现目标后会短距离靠近再挖掘，没有目标时原地等待，不会主动寻矿。后端限制目标方块、任务时长、目标数量和最大挖掘方块数。新增的 `minecraft_observe` 会聚合玩家当前行为、环境和任务状态，自动回复每次触发都会注入实时上下文。详细参数和 CLI 示例见 [skill.md](skill.md)。

## 挖矿工具选择

聊天中的 `@ControlMe 开始挖矿` 或 `@ControlMe 挖 8 块铁矿` 由后端直接启动后台寻矿（使用已配置的触发名）。它按矿簇和站位覆盖量选择路线，到达后复扫确认，结束时按背包增量回报。扫描受「参数设置」上限约束。用 `@ControlMe 停止挖矿` 取消，或用 `@ControlMe 挖附近` 显式使用旧版近距离模式。

「参数设置」可分别调整水平和垂直扫描上限。最大挖掘方块数合计矿石和开路方块，填 `0` 表示不限破块数量，保存后对新任务生效。「开启穿墙挖掘」允许尝试交互范围内被遮挡的方块，操作仍由服务器裁定。「暴力挖矿」让寻矿按路线长度选路，并用合适的工具挖开路径上的方块。

默认的自动寻矿从当前站位批量估算局部路径，按「走路、开路、挖掘、拾取的预计总耗时 ÷ 预计可采矿块数」选站。走路路线避开未加载区块、液体和危险落点，跳跃与落地计入预计耗时。只估算能明确露出目标的单块遮挡；行动前核验，挖开后重算。任务进度保留所选站位和评分明细。此功能需要同时更新 Mod 与控制台后端。

自动寻矿会比较绕行与清除附近挡路方块后的完整路线耗时，把破坏方块的时间计入成本。只有预计明显省时，且经过 Mod 复核，才会逐块清理、重新规划；普通路线走不通时仍可有限开路。开路仅考虑可见、够得着的普通挡路方块，每次任务最多八块。探索航点按实际距离计算，对角移动也遵守单次 32 格的限制。单个航点超距或区块未加载时改试其他航点。

自动寻矿可从矿石正上方逐格下挖。手边没有可直接采的矿时，优先考虑已确认安全的脚下破块；找不到常规采矿站位时，Mod 也会报价附近可走到的下挖站位，靠近格心后重新检查。草方块可以作为直挖的覆盖层。Mod 每次检查落点有稳固支撑、净空且无液体，确认落地后才继续扫描。覆盖层与矿石计入任务总破块上限。直挖被拒绝时，任务进度记录最近一次拒绝原因；符合条件的目标仍可尝试侧向台阶。

寻矿也会比较「垫高高」方案。临时方块按每块 0.1 秒计入预计放置成本，拆除另计。Mod 从真实背包中选足量的低价值安全方块（如地狱岩、泥土、圆石），没有合适材料就跳过垫高方案。每次垫高只计一个矿石目标，挖完回收垫块，再规划下一块。

旧版附近挖矿会先读取背包，按“下界合金镐 → 钻石镐 → 铁镐 → 金镐 → 石镐 → 木镐”选择工具；主背包和副手中的镐会交换到快捷栏后再使用。实际挖掘时仅选择能正确采集目标方块的镐，无可用镐则停止。任务状态会显示 `equipping`（切换镐子中）和实际 `selectedTool`。此能力需要更新并重启 Mod，校验与交换都由后端和 Mod 执行。验证：`node --test tests/mining.test.mjs`、`python tests/test_mining_tools.py`。

Mod 在客户端主线程执行方块交互。在交互距离内，挖掘和放置可以保留个人背包。需要行走时，Mod 会关闭可用 Esc 退出的普通容器。游戏暂停、光标上有物品或当前界面需要手动处理时，任务会提示具体原因。

当 Mod 正在控制当前窗口时，游戏顶部中央会显示任务提示，标明移动、挖掘、放置、建造、合成或跟随等状态。寻路和移动时显示本次目标终点的 X、Y、Z。打开聊天框会暂缓自动移动，关闭后继续，仍遵守移动超时限制。等待或暂停时显示黄色提示，任务结束后自动隐藏。手动操作不会触发提示。

高处方块够不到时，放置、破坏和蓝图施工可以在安全站位使用「垫高高」：从背包中选低价值的安全方块，最多向上垫四层，处理目标后逐层拆除临时方块并落回地面。无安全落点或垫块状态变化时停止，任务结果会报告未确认回收的坐标。普通跟随和移动不会建垫块。

## 跟随玩家

新增 `minecraft_players`（识别附近玩家）和 `minecraft_follow`（选择并持续跟随）。聊天输入 `@ControlMe 跟随`，AI 会先识别 32 格内的其他玩家，多人时选择最近的一位并锁定 UUID；也可使用 `跟随 Steve`、`跟随我` 和 `停止跟随`。靠近后保持约 3 格距离，目标继续移动时恢复跟随；与挖矿任务互斥。Mod 会在周围 12 格内进行局部寻路：一格台阶跳跃通过，两格及以上障碍绕行，小于四格的落差允许直接下落（可能受到摔落伤害），四格及以上落差避开；现在支持下楼梯和连续下降。支持半砖、楼梯和连续台阶，不再因目标总高度差超过三格直接停止；无可通行路线持续 5 秒后停止。世界状态面板新增“无视周围安全行走”按钮，打开后允许通过危险方块并接受更大的下落风险，仍保留实体碰撞和生命状态检查。

接口为 `GET /api/skills/minecraft_players`、`POST/GET /api/skills/minecraft_follow` 和 `POST /api/skills/minecraft_follow/stop`；参数限制、状态和命令行示例见 [skill.md](skill.md)。替换构建的 Mod jar 后，完全退出并重启 Minecraft，同时重启控制台使新技能生效。

新增 `minecraft_teleport` 传送技能。玩家在聊天中发送 `@ControlMe 传送到我这里来`、`@ControlMe tp 到我这里` 或 `@ControlMe 传送过来` 时，后端从聊天前缀解析真实玩家 ID，并通过 Mod 发送 `/tpa 玩家ID`。不会接受消息正文中的任意目标 ID，也不会执行疑问句或取消指令。接口为 `POST /api/skills/minecraft_teleport`，参数为 `windowId` 和经过后端校验的 `targetName`。

验证命令为 `node --test tests/follow.test.mjs` 和 `python tests/test_follow_navigation.py`。

## 游戏内战斗与切磋

启用自动回复后，可以发送 `@ControlMe 清理附近的怪`、`@ControlMe 用弩射那只骷髅` 或 `@ControlMe 停止战斗`。后端根据窗口、维度和实体标识校验目标，Mod 执行战斗并返回各目标的结果。

多人游戏中可用 `@ControlMe 来跟我打一架` 邀请切磋。Mod 先核验聊天发送者，后端再判断邀约，目标绑定到发出邀约的玩家。赛后回复依据游戏确认的结果生成。可在「对话追踪」查看开场、执行和赛后结果。

## 日志路径

自动回复优先读取所选窗口登记的 `<gameDir>\logs\latest.log`。未取得窗口日志路径时，会使用 `CONTROLME_LOG_PATH` 或代码中的默认整合包路径。控制台端口可通过 `CONTROLME_DASHBOARD_PORT` 修改。

## 统一事件与任务状态

控制台现在维护统一的后端事件队列。聊天日志只是 `chat.message` 事件来源之一；`MinecraftEventSource` 会轮询 Mod 的实时状态，把连接、世界快照、挖矿和跟随任务状态变化写入同一队列，高频快照会合并，失败和断线事件会提升为紧急事件。

任务状态保存在 `data\tasks.json`，包括目标状态、进度、失败原因、是否可重试、尝试次数和续跑次数。模型可以通过 `minecraft_tasks` 查询、续跑或取消任务；控制台接口为 `GET/POST /api/tasks`，事件诊断接口为 `GET /api/events`。所有续跑参数仍由后端重新校验，安全停止、背包已满和目标丢失不会自动重试。

## Numen 风格工具执行器

工具登记和执行已经迁移为后端控制的 Numen 风格边界：模型只能看到工具名称、说明和参数 schema，真正的处理器只保留在 Node 后端。`ToolRegistry` 会拒绝重复或非法工具名，并在调用处理器前重新校验 JSON 参数；工具名允许一次大小写修复，未知工具会返回结构化失败。

`ToolExecutor` 对每个模型回复中的调用按顺序执行，逐个发出 `agent.tool_started` 和 `agent.tool_result` 事件，再把结果写回 ReAct 对话。执行批次有数量和单调用时限；聊天、断线和其他紧急事件可以中断当前调用，当前和排队调用都会以失败结果结算，模型不会收到未配对的工具消息。工具清单和执行器诊断可通过 `GET /api/tools` 查看。

## Minecraft 工具调用与命令流

工具调用模式根据当前聊天内容选取本轮工具。闲聊省略工具定义，库存查询仅发送库存工具，组合目标可同时使用多个相关工具组。含糊的游戏请求可请求一次额外的只读工具组，下一轮生效。后端校验实际调用是否属于当轮工具集，并独立检查任务的取消和续跑权限。

模型收到的扫描结果保留可操作候选、命中数量和截断标记。任务上下文只包含当前窗口的近期任务摘要。对话追踪在每次模型请求中记录工具数量、工具定义字节数和请求体字节数，接口返回的用量用于比较输入 Token 与缓存命中。

自动回复设置中的“Agent 执行模式”可以选择“工具调用”或“命令流”。命令流模式不会把工具 schema 发送给模型，而是要求模型返回受限 JSON：

```json
{
  "commands": [
    { "op": "observe", "args": {} },
    { "op": "scan_blocks", "args": { "radius": 16, "maxResults": 32 } }
  ],
  "reply": ""
}
```

命令流还支持后端限制的控制命令和状态引用：`set` 保存变量，`if` 执行条件分支，`repeat_until` 和 `repeat_while` 执行有最大次数和总步数上限的循环；参数可以引用 `$vars.target`、`$last.result.position.x` 或 `$results[0].result.state`。条件只支持 `equals`、`notEquals`、`gt`、`gte`、`lt`、`lte`、`contains`、`in`、`truthy`、`falsy` 以及 `and`、`or`、`not` 组合。

Node 后端会逐条解析命令，映射到现有技能执行器，并重新执行参数、窗口、维度、目标方块、数量、超时和取消校验。命令结果会回传给模型，模型再决定下一批命令；任务完成时返回 `commands: []` 和最终 `reply`。命令流只允许后端白名单中的 Minecraft 操作，不执行 Shell、JavaScript、Python 或任意文件系统命令。

命令流模式适合让模型动态规划多个动作，减少为每个高层需求单独编写工具 schema 的需要。移动、寻路、连续挖掘等高频逻辑仍由后端和 Mod 执行，模型只在动作完成、失败或状态变化后重新规划。

## 自动合成

新增 `minecraft_recipes` 和 `minecraft_craft`：查询当前服务器已解锁的真实配方，支持背包 2×2 与交互范围内可见工作台的 3×3 合成。模型可以依次完成“原木 → 木板 → 木棍/工作台 → 工具”，每一步结果回到 ReAct 再判断；前置材料和工作台仍需实际获取。数量表示本次新增产物，按配方整批取整。

Mod 在主线程校验材料、背包空间、维度、容器和任务互斥，通过原版协议填料、取出并读回背包。合成任务接入统一事件/状态和取消机制，失败后不自动重放；取消时保留已完成产物，无法安全回收的材料通过 `recoveryRequired` 提示检查。

接口、限制和验证说明见 [自动合成说明](docs/crafting.md) 与 [技能协议](skill.md)。替换 Mod 后需完全退出并重启 Minecraft，同时重启 Node 控制台。

## 蓝图建造与 Litematica 投影

建造工具读取 `.litematic` 文件，默认扫描 `data/blueprints/`，也会查找所选游戏实例的 `schematics`。可以用 `CONTROLME_BLUEPRINT_DIR` 或 `CONTROLME_BLUEPRINT_DIRS` 指定其他目录。

客户端装有 Litematica 并选中投影后，可在聊天中发送 `@ControlMe 打印投影`。后端会复核投影、蓝图文件、原点和维度。当前支持整体无旋转、无镜像且子区域未修改的投影。

施工默认使用背包材料，缺料或等待支撑的方块会暂时跳过。补齐材料后可续跑，任务会跳过已符合蓝图的方块。明确要求备齐材料再开工时，后端可在施工点水平 64 格内补采原木或菌柄，并用同种木料合成木板。单次建造的补采上限为 256 根。[蓝图建造说明](docs/blueprint-building.md)
