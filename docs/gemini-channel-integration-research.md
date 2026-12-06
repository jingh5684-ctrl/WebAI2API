# Gemini 多渠道接入调研与整合建议

调研日期：2026-12-02（本机时间）。
状态：**只读调研与建议，尚未批准或实施服务整合**。本次没有安装/运行第三方服务、运行用户脚本、读取账号实际凭证、上传 Cookie、调用生成模型或重启现有服务。

## 1. 结论

可以整合，但需要区分「模型能力」「上游通道」「协议转换」「客户端执行工具」。当前 WebAI2API 不支持标准工具调用，并不意味着 AI Studio Playground、Antigravity 等渠道不能承载工具调用。

推荐：保留网页适配器，为协议代理增加独立 HTTP 接入层。AIStudio2API 与 Antigravity 代理作为本地独立服务运行，不把其全部源码搬进现有浏览器 Worker。统一鉴权、模型目录、显式路由与日志，但隔离各渠道的登录凭证、运行时和额度。

默认优先：AI Studio Playground、Antigravity。官方 Gemini API Key 是可选的标准接入方式，不以付费 API 替代用户要求的网页/客户端通道。Build 写代码助手及 Robin 作为可选实验渠道；旧 Build 应用代理不能按可用通道承诺。

## 2. 渠道不是同一种东西

| 渠道 | 身份/机制 | 工具调用证据 | 建议 |
|---|---|---|---|
| 官方 Gemini API / 自己项目的 API Key | 项目授权、额度及计费；不依赖打开 AI Studio 页面 | 官方结构化函数调用，仍取决于具体模型 | 可选标准渠道 |
| AI Studio Playground（PG） | Google 已登录账号、MakerSuite RPC；浏览器执行或由本地代理维护运行环境 | AIStudio2API 有函数声明、函数调用、结果、签名的结构化映射；不是所有模型都支持；强制 tool choice 部分通过指令和返回校验实现 | 第一批优先 |
| Catiecli `pg` | 服务端编码 RPC → WS → 已登录页面执行 → 返回原始响应 | 用户脚本本身未实现工具协议转换 | 可参考执行器边界，不靠脚本重建完整服务 |
| Catiecli `pggo` | 原站服务端用上传的 Cookie 执行，无需持续开页面 | Go 后端不在脚本中 | 不复用原站地址，不把“Go”当作独立模型源 |
| Build 应用的 Gemini API Key | Build 生成的应用使用服务端 `GEMINI_API_KEY` | 属于应用访问 Gemini API，不自动获得 Build 写代码助手能力 | 与官方项目 Key 分类管理 |
| 旧 Build 应用代理 | AIStudio2API 的旧 `build` 上游通道 | 文档称上游返回 `PROXY_GENERATION_DISABLED`，默认关闭 | 不纳入默认可用清单；不是本次实测的封禁结果 |
| Build 写代码助手（`-build`） | `CodeAssistantOffline` 等助手通道，带平台系统指令与应用/会话状态 | AIStudio2API 将客户端工具定义、调用历史和结果写成文本代码块，再解析成标准调用；是兼容模拟，不是原生客户端工具声明 | 可选、默认关闭；明确账号限制与远端数据存储风险 |
| Antigravity（反重力） | 客户端账号授权与独立上游协议，不是普通网页点击 | CLIProxyAPI 有工具协议支持及续接相关源码/测试；Antigravity2API 文档声明四协议工具映射 | 第一批优先；具体模型、账号资格及完整闭环待实测 |
| Robin | Gemini 移动端使用的 Robin gRPC；Summeretto 提供 Gemini REST 门面 | Summeretto `toolcall.js` 明确是 prompt 仿真；标准返回格式不等于上游原生声明 | 可选实验渠道，单独标注模拟工具能力 |

应用 Key、代理网关 Key（例如 `cat-...`）、Google Cookie/OAuth/长期令牌是不同凭证，不能相互替代。

官方 Build 文档确认：新 Web 应用的 Gemini API key 存为服务器端 secret，部署到 Cloud Run 后仍由应用使用该 key；导出自托管时需要配置 `GEMINI_API_KEY`。这不代表无限额度、订阅额度自动通用或所有模型都可访问。

## 3. 已查证的公开项目

### AIStudio2API — 首选 Playground 引擎

- 仓库：<https://github.com/Mag1cFall/AIStudio2API>
- 查阅提交：`3a85bded75697e23025a9ac7875b27005d7732e2`。
- LICENSE：MIT（已读取）。
- 文档列出 OpenAI Chat、Responses、Anthropic、Gemini 四协议。
- `internal/api/openai.go` 实际读取 `tools`、`tool_choice`、`tool_calls`、`tool_call_id`，把 tool 消息映射为 FunctionResult，返回调用事件及 `finish_reason=tool_calls`。
- `internal/aistudio/request.go` 有调用与结果关联和 RPC 编码，不是只拼普通聊天文本。
- `docs/build.md` 及 `internal/aistudio/assistant.go` 区分旧 Build 代理与写代码助手，并说明助手的文本模拟工具机制。
- 以上是源码支持证据，不是本机安装成功或真实账号生成验收。

### CLIProxyAPI / Antigravity2API — Antigravity 候选

- <https://github.com/router-for-me/CLIProxyAPI>
- 查阅提交：`52532d8f3d082d21360a192c6d76c8783847de97`；MIT（已读取）。
- README 声明 Antigravity、Gemini 等通道及函数工具支持；源码目录含独立 Antigravity executor、授权、签名缓存与多轮续接测试，已抽查续接测试文件。没有执行其测试。
- <https://github.com/Mag1cFall/Antigravity2API>
- README 声明 Antigravity 模型目录、账号管理、OpenAI/Anthropic/Gemini 协议及并行工具调用；LICENSE 为 MIT。此候选主要为文档核对，尚未完整审查源码或运行。
- 二者先选一个维护，不建议同时堆叠两套 Antigravity 引擎。

### Summeretto — Robin 的具体实现

- <https://github.com/0xcr1st0f0r0/Summeretto>
- 查询到 HEAD：`5bde1df545a1d417cf38076c67351abadfac54f9`，`service/lib/toolcall.js` 按该提交读取。
- LICENSE：AGPL-3.0（已读取）；修改、分发或网络提供修改版服务前需核对对应义务，独立 HTTP 进程不是免除许可证义务的保证。
- `service/lib/gemini.js`、`service/lib/toolcall.js` 和 `service/README.md` 明确采用提示词仿真工具调用，并把结果包装为 Gemini functionCall。
- 文档指出账号级会话隔离、上游模型降级和用量估算边界；不能将估算 token 当真实账单。

### CatLocal — 与本需求接近的参考整合

- <https://github.com/someonelikeromen/catlocal>
- 查询到 HEAD：`256c2fe2390b58194c8ff0357880fe89bbced1f4`；README 与抽查源码从 main 读取，未证明所有文件与该 SHA 完全同快照。
- 组合 Summeretto、aistudio-api 和 Catiecli 脚本，包含 `/api/pg/ws`、Cookie 推送及 Robin 绑定兼容入口。
- 已读取 `src/channels/robin.mjs` 和 `src/convert.mjs`，存在真实 HTTP 对接及 OpenAI/Gemini 工具映射代码。
- **命名差异**：该项目默认把 `pggo-` 也路由到浏览器执行，不等同于原 Catiecli 的云端无头模式。
- 自身代码 MIT；`userscript/NOTICE.md` 明确第三方 Catiecli 脚本不受其 MIT 许可覆盖，并声明未获得明确再分发许可。因此不能直接当作整包 MIT 软件复制分发。
- 默认免鉴权、凭证采集能力和依赖版本需要另行核验；没有执行安装脚本，也未证明整套服务当前可用。

### 其他候选与身份限制

- <https://github.com/DeconstructedCube/aistudio-api>：默认分支是 `master`，不是 `main`。提交 `c770aaf3c76a10dbcd6584d033bb76ffa80ccd27` 的 README 可读取，声明 Gemini 原生接口及函数调用；README 的 MIT 徽章对应根目录 `LICENSE` 在本次请求为 404，复制源码前需继续核实许可。
- <https://github.com/jianli9158/cpa-plugin-aistudio2api>：AIStudio2API 的 CLIProxyAPI 原生插件候选，文档声明 MIT，并明确提醒 `-build` 风险且默认关闭；未加载插件或验证 ABI。
- 搜索到了 `bertram-wei/CatieCli` 与 `FelixMax0718/CatieCli`，其说明偏向早期 Gemini/OAuth 代理，不能证明就是用户脚本 2.21.0 所依赖的最新站点后端。旧 README 指向的 `mzrodyu/CatieCli` main README 本次返回 404；不能据此断言整个项目已删除。

## 4. 用户提供脚本的证据

文件：`Catiecli_Playground_Executor-2.21.0.txt`（用户上传副本，5167 行）。只静态阅读，未执行。

- 127–134 行附近：原 Catiecli WS、pggo push、Robin bind、脚本更新地址与 Google MakerSuite 上游地址分开。
- 4277 行附近：任务体是已经编码好的 `{wire, binding}`，不是直接交给页面的完整 Gemini JSON。
- 4346 行附近：读取上游字节流并回传原始文本片段；服务端仍需解析协议和组装兼容响应。
- 3542 行附近：pggo 上传 Cookie、账号标识、浏览器信息及部分请求头；服务器执行器不在脚本内。
- 603 行附近：Robin 仅提交 oauth_token 与邮箱；Google 上游调用、令牌交换和刷新实现缺失。
- 未发现独立 Antigravity 或 Build 通道实现，也没有脚本自身的明确开源许可。

因此它是客户端参考材料，不是完整 Catiecli 源码包。不能只替换域名就宣称整套服务恢复。Google 会话凭证与长期令牌只应进入本人明确授权的本地/自托管服务；不沿用已停服务域名及第三方自动更新源。

## 5. 本项目需要改变的边界（提案，未实现）

现状源码：
- `src/backend/utils/aistudioRpc.js` 的 `runPrompt()` 接收 prompt 并点击网页 Run；文本适配器只提取文字。
- `src/server/api/openai/parse.js` 把消息压成字符串，并以最后一条 user 消息作为当前输入，无法正确承载完整工具往返。
- `src/server/respond.js` 只包装 content/reasoning，没有 tool_calls 输出契约。
- `src/backend/pool/Worker.js` 初始化必须启动/共享浏览器，不适合作为纯 HTTP 代理的强制前置条件。

推荐路由：

```text
客户端（PI / Cline / 其他兼容客户端）
  → WebAI2API 统一鉴权 + 显式渠道路由
      ├─ 现有网页通道 → 原有队列/浏览器 Worker（保留）
      ├─ studio/…    → 本机 AIStudio2API（默认 Playground）
      ├─ agy/…       → 本机 Antigravity 引擎（二选一）
      ├─ api/…       → 自有 Gemini API Key（可选）
      ├─ build/…     → Build 助手（默认关闭，模拟工具）
      └─ robin/…     → Summeretto（默认关闭，模拟工具）
```

前缀是建议命名，不是当前已存在的模型 ID。

第一批建议范围：
1. 新增独立 HTTP provider 配置与连接器；显式路由在旧 `parseRequest()` 压平消息之前分流。优先同协议转发，避免把成熟代理的结构重新拆坏。
2. 完整保留 messages、tools、tool_choice、调用 ID、工具结果及提供方要求的思考签名扩展；保留 SSE、usage、错误状态、取消传播。不经过只返回文本的旧响应构造器。
3. 对模型目录增加渠道命名空间和工具能力标签：`structured / emulated / unsupported / unverified`；不把所有同名 Gemini 合并为同一能力。
4. 使用本地引擎自己的鉴权与账号管理，不从其他浏览器偷偷读取凭证。统一入口可以管理连接状态，不必复制一整套账号 UI。
5. 默认关闭跨渠道回退；尤其不能将结构化工具请求静默切到仅普通聊天或模拟工具通道。同一工具回合保留渠道/账号续接语义。
6. 旧网页通道收到 tools 时明确报告暂不支持，不再静默忽略。外部文件、终端、MCP 工具由客户端执行和授权，网关不会因模型返回调用就获得本机执行权限。

第一批不包括：重写 WAA/设备认证、恢复受限账号访问、导入所有 Cookie、自动创建云项目/Build 应用、公开暴露管理端或把所有候选打包安装。

## 6. 后续验收标准

本次只完成静态调研；以下是实施后需运行的检查，不是已通过结果：
- 离线验证 tools/tool_choice 透传、并行调用、分片 arguments、tool_call_id 对应及 tool 末尾消息不丢失。
- 验证两轮工具闭环、签名保存、取消、超时、401/403/429、SSE 中途失败和默认不跨渠道回退。
- 经用户授权账号进行最小真实请求：模型输出一个无副作用测试工具调用 → 客户端返回固定结果 → 模型据此完成回答；流式与非流式分别测试。
- 确认路由目标、实际返回模型、用量来源；区分真实 usage 与估算值。
- 回归现有 LMArena 等网页通道；不能把独立代理健康响应当成模型生成或工具闭环成功。

## 7. 主要来源

- 官方 Build/API key 文档：<https://ai.google.dev/gemini-api/docs/aistudio-build-mode>（本次重定向至 <https://aistudio.google.com/docs/aistudio-build-mode>，已读取 API Key management 内容）
- AIStudio2API 源码：<https://github.com/Mag1cFall/AIStudio2API/blob/3a85bded75697e23025a9ac7875b27005d7732e2/internal/api/openai.go>
- AIStudio2API Build 说明：<https://github.com/Mag1cFall/AIStudio2API/blob/3a85bded75697e23025a9ac7875b27005d7732e2/docs/build.md>
- Summeretto 工具兼容实现：<https://github.com/0xcr1st0f0r0/Summeretto/blob/5bde1df545a1d417cf38076c67351abadfac54f9/service/lib/toolcall.js>
- CatLocal 脚本许可说明：<https://github.com/someonelikeromen/catlocal/blob/main/userscript/NOTICE.md>

第三方 README 的性能、额度、封禁与既有测试描述均属于其作者陈述，不是本次复现结果。可用模型、账号资格及上游政策以实际授权环境为准。
