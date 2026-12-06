# LMArena 工具调用（模拟兼容）

## 支持方式与范围

当前 LMArena 适配器通过网页发送提示词、读取文本，没有原生 function-calling 通道。网关提供的是 **提示词模拟工具调用**：将工具定义与完整对话编入提示词，再将专用 JSON 回答转换为 OpenAI `tool_calls`。不代表网站或每个模型原生支持工具。

- 端点：`POST /v1/chat/completions`。
- 适配器：`lmarena_text`、`lmarena_all` 中的文本模型（包含搜索文本模型）。图片模型及其他网站不支持此功能，请求会明确报错。
- 模型目录中的 `tool_calling: "emulated"` 标记表示网关兼容能力，不是模型实测能力或成功率保证。动态同步模型同样适用。
- 无需额外开关；请求携带 `tools` 或工具调用历史时启用。普通无工具请求保持原有逻辑。
- 工具请求固定到对应 LMArena 适配器，不跨网站回退。

## 请求示例

先从 `GET /v1/models` 选择实际可用的 LMArena 文本模型，原样使用返回的 `id`（单 Worker 通常不带前缀，合并 Worker 也提供带前缀的别名）。以下模型名仅为示例：

```json
{
  "model": "gemini-2.5-pro",
  "messages": [
    { "role": "user", "content": "北京现在天气怎么样？" }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "查询指定城市的当前天气",
        "parameters": {
          "type": "object",
          "properties": { "city": { "type": "string" } },
          "required": ["city"]
        }
      }
    }
  ],
  "tool_choice": "auto",
  "parallel_tool_calls": false,
  "stream": false
}
```

成功请求工具时，响应示意：

```json
{
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_EXAMPLE",
        "type": "function",
        "function": { "name": "get_weather", "arguments": "{\"city\":\"北京\"}" }
      }]
    },
    "finish_reason": "tool_calls"
  }]
}
```

**客户端校验、授权并执行工具**后，在原 `messages` 中追加完整 assistant 消息，再追加对应结果：

```json
{ "role": "tool", "tool_call_id": "call_EXAMPLE", "content": "{\"temperature\":23,\"condition\":\"晴\"}" }
```

使用相同模型再次请求，模型根据结果继续回答。必须回传服务器实际生成的调用 ID；并行调用的每个结果都要回传。第二轮可以继续带 `tools`，也可以省略工具列表、只让模型总结结果。网关不会自动执行 Shell、访问文件或运行函数。

## 参数与失败处理

- `tool_choice`：支持 `auto`（有 tools 时默认）、`none`、`required` 和 `{"type":"function","function":{"name":"get_weather"}}`。
- `parallel_tool_calls`：默认 `true`；`false` 时最多返回一个调用。
- 仅支持 OpenAI `type:function` 工具；不支持旧 `functions/function_call` 协议、custom tools 或 OpenAI Responses API。
- **不支持 `strict:true`**：明确拒绝，避免误称具备原生严格结构化输出能力。参数 Schema 会传给模型，但网关仅校验工具白名单、JSON 对象格式及调用策略，不执行完整 JSON Schema 验证；客户端仍须验证类型、必填项及权限。
- 强制调用但模型未调用、调用未声明工具、非法参数 JSON、错误调用 ID、缺失结果等不会被静默当作成功。请求错误为 HTTP 400；模型协议错误为 HTTP 502。SSE 已打开时通过错误事件加 `[DONE]` 返回。
- `auto/none` 下允许模型直接返回普通文本；只解析完整、带本次协议标记的 JSON 对象，不从正文或代码示例中提取执行指令。允许单个完整 JSON 代码围栏。
- 非流式返回 `message.tool_calls`；流式返回带 `index` 的 `delta.tool_calls`，结束原因是 `tool_calls`。与原网页适配器一样，先等待整段网页输出，期间保活，再一次发送完整调用，不是原生逐 token 工具流。

## 限制与验证

- 工具定义、对话历史及客户端回传的工具结果会作为提示词发送到 Arena 网站。不要传入密钥或不允许外发的文件内容；现有请求历史也会保存提示词及调用结果。
- 可靠性取决于模型的指令遵循能力、网页上下文/输入长度限制、登录状态及网站配额。网站内置联网搜索不等于能直接执行客户端工具。
- 不会绕过登录、验证码或网站限制；此兼容层不是针对不可信内容的安全隔离边界。
- 离线测试：`node --test tests/lmarena-tools.test.js`，覆盖真实 API 路由/队列的本机 HTTP 两轮闭环、JSON/SSE、调用策略、历史 ID、错误与普通请求回归。
- 网页夹具：`node --test tests/lmarena.test.js`（需可用的 Playwright Chromium；Windows 可设置 `PLAYWRIGHT_CHANNEL=msedge`）。所有网页网络请求被拦截为本地夹具，无真实模型调用。
- 离线通过不代表所有线上模型已实测。源代码变更须重启后端进程后生效；本次实现不自动重启现有服务。
