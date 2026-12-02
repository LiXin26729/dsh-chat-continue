# dsh-chat-continue

把 **DeepSeek 网页/APP 的对话**接进 **DeepSeek Harness (DSH)** 时，让它**保持原来的语气、思维链和人设**。

> 一句话原理：**请求里只要带着工具定义，模型就会把自己当成"助手"。** 这个插件给 DSH 增加一个真正为零工具的「陪聊模式」预设。

---

## 这是什么问题？

从网页/APP 导入到 DSH 的会话，正文一字不差，但聊起来会"变一个人"：

- 语气从"有人在跟你说话"变成**解释腔、断言式**（「我先把话说明白」「这点我不骗你」「这个愿望我记下了」）
- 思维链从"分析对方的状态 → 组织回应"变成 **"需要确认用户意图 → 可考虑调用…"**
- 角色感变淡，像客服或助手

我们排查出的三个原因，按影响排序：

| # | 原因 | 影响 |
|---|---|---|
| 1 | **请求里带工具定义**（哪怕只剩 2 个边角工具） | 决定性。模型看到工具 schema，就把自己锚定成"在系统里执行任务的助手" |
| 2 | 每轮注入的运行时上下文（工作目录、文件策略等） | 每轮提醒它"你在一个系统里" |
| 3 | 压缩摘要是第三人称档案体（`User "…" / Ongoing needs…`） | 次要，但会让语气变硬 |

实测对照（同一段对话、同一个模型）：

| 请求里的工具数 | 表现 |
|---|---|
| 33 个（标准模式） | 满嘴"我帮你…" |
| 2 个 | 仍解释腔（"我记下了"） |
| **0 个** | **恢复正常**，思维链也变回"怎么回应她" |

所以这不是"加点提示词"能解决的，是**请求结构**问题。

---

## 它做了什么

新增一个 agent 预设 **陪聊模式**（id `chat`）：

- **系统提示词只有一句**：`该助手为DeepSeek，由深度求索公司创造。`
  （`complete: true`，屏蔽 DSH 的编码助手身份、工具引导、运行时上下文）
- **零工具**：预设本身不挂工具；同时用 `tools.restrict()` **只对这个会话**屏蔽 host 层的全局工具（`load_workspace_dependencies`、`working_directory` 等）——**不影响你其它会话**。
- **压缩参数调优**：阈值提前到 ~86%，避免撞窗口后走"紧急恢复"（那条路会把历史压到只剩几千 token）；正常压缩保留最近约 12% 原文。

---

## 与 ChatOnly 的区别

DSH 社区里另有一个目标相近的包：**`dsh-chat-preset`（ChatOnly）**。它同样能去掉工具注入，**但两者定位不同，不是重复造轮子**：

| | ChatOnly | 本包 dsh-chat-continue |
|---|---|---|
| 目标场景 | 新开短对话、模型能力评测 | **把网页/APP 的长对话搬过来继续聊** |
| 压缩 | **完全没有**（超出窗口直接失败） | 有：阈值提前 + 保留最近 12% 原文 |
| 系统提示词 | 来自文件，默认空，可热改 | 固定为官方那一句 |
| 会话迁移/修复工具 | 无 | 有（`migrate` / `fix` / `truncate` / `validate`） |
| 去掉"工作目录"消息 | ✅ 已去掉 | ❌ 仍保留（144 字，每会话一次） |

一句话：

- 对话只有几十轮、想拿它做**纯净评测** → 用 ChatOnly。
- 历史已经几十万 token、要**接着聊下去** → 只有本包能撑住（省掉压缩就会直接撞窗）。
## 安装

打开 **设置 → 插件 → 添加插件**。

### 方式一：npm（🇨🇳 国内推荐）

输入框填：

```
dsh-chat-continue
```

右侧 **「安装源」选「中国大陆镜像源」** → 点安装。走镜像，不受 GitHub 影响。

> ⚠️ **刚发布的新版本可能装不上**：pnpm 有「新版本冷却期」（`minimumReleaseAge`），
> 发布后的一段时间内只会解析到上一个版本。遇到这种情况，等一天再装，或改用
> **方式二（下载 ZIP）**。

### 方式二：下载 ZIP（不依赖 npm 时最稳）

1. 打开 https://github.com/LiXin26729/dsh-chat-continue
2. 绿色 **Code** → **Download ZIP**
3. 解压到任意目录，例如 `D:\dsh-chat-continue`
4. 在「添加插件」里填**该文件夹的完整路径**（绝对路径）
5. 点安装

### 方式三：GitHub 仓库地址（网络通畅时）

```
github:LiXin26729/dsh-chat-continue
```

> ⚠️ 必须带 `github:` 前缀，或写成完整 `https://` 网址。直接写 `LiXin26729/dsh-chat-continue` 会被当成 npm 包名而报错。
>
> ⚠️ 国内直连 GitHub 经常**超时**，失败就换方式一或二。

---

安装完**重启 DSH**。重启后打开 **设置 → Agent 预设**，应该能看到 **「陪聊模式」**（角标 `chat`）。

> 装完如果没看到，先确认「插件」页里 `dsh-chat-continue` 是**启用**状态，再重启一次。
## 快速开始（新会话）

1. 新建会话
2. **在顶部把预设切成「陪聊模式」**（默认是「标准模式」）
3. 正常聊

验证是否干净：

- 底部用量里的输入 tokens 应该只有**几十**，不是几千
- 让 agent 读会话日志里的 `request/header`，确认 `工具 0 个`

> ⚠️ 新建会话的默认预设是「标准模式」，**每次都要手动切**。DSH 目前不支持更改这个默认值。

---

## 导入网页/APP 的对话（重要）

**坑在于：DSH 的导入插件（deepseek-web-import）会把会话的预设写成 `standard`，而且导入时没有让你选预设的入口。**

于是你导入后直接聊，前几轮就是在"标准模式"下跑的——那几轮被工具、工作区指令、技能清单污染了。

### 推荐流程（导入后还没聊过）

1. 导入对话
2. 打开一个**新会话**（标准模式就行），让 agent 运行仓库里的迁移脚本，把这个会话的预设改成 `chat`：

   ```sh
   node tools/session-tool.mjs migrate <sessionId>
   ```
   （脚本会：改会话头部 → 删除投影缓存 → 用 DSH 校验器复验）

3. **重启 DSH**，打开那个导入的会话——顶部应显示「陪聊模式」，之后所有请求都是零工具。

### 如果你已经聊过几句（历史里已经有"脏"的内容）

那几轮会留在历史里，而且带着 `<system-reminder>` 之类的 DSH 注入内容。做法：

1. 先按上面的流程把会话预设改成 `chat`
2. 用「从消息分支」从**污染之前的最后一条**开一个新分支
3. 在分支上继续聊（分支会继承 chat 预设）

> 后续版本会提供一键"截掉污染段"的工具，见 `tools/`。

### 如果导入的会话太大，根本打不开

DSH 会把历史里的**思维链**一起重发，网页/APP 不重发。长对话导入后很容易超过模型窗口（例如 1.9M tokens > 1M），这时连压缩都会失败。

用仓库里的修复工具（一次性手术，改前自动备份）：

```sh
node tools/session-tool.mjs fix <sessionId>

# 如果 fix 之后仍然超出窗口（超长导入常见），再截断：
node tools/session-tool.mjs truncate <sessionId> --chars 1140000
```

> **思维链语言**：`fix` 摘掉历史思维链省上下文，但会**按预算从最近往前保留**（默认约 12 万字符），且**至少保留最后一条**。
> 这是因为模型会模仿历史里的思维链语言——全摘光，它会退回默认的英文思考；
> 留几条中文先例，衔接过来的对话才会继续用中文思考（实测）。

它会：
- 摘掉历史里的思维链（正文不动）
- 把联网搜索的原文压成占位
- 切换预设到 `chat`
- 用 DSH 校验器复验格式

---

## 已知限制

- **无法在界面里给已有会话换预设**（DSH 0.2.x）。要换只能改日志，或在导入前规划好。
- **新会话默认仍是标准模式**，每次手动切。
- **没有联网搜索**：陪聊模式零工具，所以没有 `web_search`。网页/APP 有搜索按钮。
- **压缩摘要仍由 DSH 生成**，风格是第三人称档案体。它不是你语气变硬的主因，但确实会让用词更"远"。本插件把压缩阈值调低、保留比例调高，减少它的出现频率。
- 插件依赖 `tools.restrict()`（DSH 已提供，按 agent 作用域限制全局工具）。若未来版本改动该 API，`lib/zero-tools.js` 需要跟进。

---

## 排查清单

怀疑"又被套壳"时，读任意一轮的 `request/header`：

- `工具 0 个` → 干净
- `工具 N 个` → 被套壳了，检查预设是否被换回标准模式

其它信号：

- 输入 tokens 从几十跳到几千
- 会话顶部预设角标不是「陪聊模式」
- 她开始说"我帮你搜索/整理/写入"

---

## English

A DSH agent preset that keeps conversations imported from the DeepSeek web/APP in their original voice.

**Root cause it fixes:** any tool schema in the request makes the model adopt an assistant/tool-use register. A "pure conversation" preset still received DSH's host-level tools, because a preset can add tools but cannot subtract them. This plugin adds a `chat` preset that is truly zero-tool by masking global tools per agent scope via `tools.restrict()`, plus a one-line official system prompt and tuned compaction.

Install, restart, pick **陪聊模式** when creating a session. For imported sessions, run `tools/migrate-preset.mjs <sessionId>` (DSH cannot switch presets in the UI for existing sessions), then restart.

See the Chinese sections above for the full diagnosis.

## License

MIT

