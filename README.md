# dsh-read-media-omni

一个为 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 提供全模态媒体理解能力的插件。

它只向主模型注册一个工具：**`read_media_omni`**。主模型把图片、音频或视频及问题交给该工具，插件调用可配置的全模态模型，再把文字答案返回给主模型。因此，即使当前对话模型不能直接接收视频或音频，也可以借助它完成媒体理解。

默认使用 NVIDIA **Nemotron 3 Nano Omni 30B A3B Reasoning**，也可以在配置窗中切换其他兼容服务。

## 功能

- **图片理解**：内容描述、OCR、文档/图表/界面分析。
- **音频理解**：语音转写、内容摘要、声音事件分析。
- **视频理解**：按时间线总结画面、语音、可见文字和事件。
- **本地与远程输入**：支持本地文件及 HTTP(S) 媒体 URL。
- **可配置服务**：API 地址、API Key、模型名称均可在页面修改。
- **保存即生效**：连接配置持久化，下一次工具调用即可使用。
- **安全的凭据复用**：可读取 DSH 凭据服务，不要求把 Key 发送到聊天中。
- **异步请求支持**：兼容 NVIDIA `202 + NVCF-REQID` 状态轮询。
- **单一工具**：不注册重复的图片别名，减少工具上下文占用。

## 工作原理

```text
主模型
  └─ read_media_omni(file_path, question)
       ├─ 本地文件 → DSH 文件系统 → base64 data URL
       ├─ HTTP(S) URL → 直接作为媒体 URL
       └─ OpenAI 兼容的全模态 chat/completions 请求
            └─ 文本答案 → 返回主模型
```

本地文件通过 DSH 文件系统后端读取，相对路径按会话工作目录解析。插件本身不需要 Python、FFmpeg 或 OpenAI SDK。

## 环境要求

- 支持当前插件接口的 DSH 版本；本插件在 `0.2.1-rc.2` 上验证。
- 一个兼容本文所述多模态请求格式的推理服务及有效凭据。
- 只有从源码安装依赖或运行测试时，才需要单独准备 Node.js 20+。

## 安装

### 直接从 GitHub 安装

```bash
dsh plugin --profile web add https://github.com/BOY-Chinese/dsh-read-media-omni.git
```

### 从源码目录安装

```bash
git clone https://github.com/BOY-Chinese/dsh-read-media-omni.git
cd dsh-read-media-omni
dsh plugin --profile web add .
```

如果安装后没有看到工具或配置按钮，请重启 DSH Web，并新建一个会话后再试。其他 profile 可将命令中的 `web` 换成目标 profile 名称；悬浮配置窗仅在 Web 环境提供。

## 快速开始

### 1. 准备 API 凭据

默认服务使用 NVIDIA API Key。可以在 [NVIDIA API Catalog](https://build.nvidia.com/) 获取。

如果 DSH 的模型设置中已经配置了 `NVIDIA_API_KEY`，插件会直接复用，**不需要重复填写**。

### 2. 打开配置窗

在 DSH Web 页面右下角点击 **「⚙️ omni api」**，打开 **「omni api 配置」**：

| 字段 | 默认值与行为 |
| --- | --- |
| 请求 API 地址 | `https://integrate.api.nvidia.com/v1/chat/completions` |
| API Key | 留空保存会保留当前凭据；输入新值则更新插件专用 Key |
| 请求模型名称 | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` |

点击「保存」后，地址和模型立即生效，并会在重启后自动恢复。

Key 输入框留空与点击「清除 Key」不同：

- **留空保存**：不修改现有 Key；
- **清除 Key**：只删除插件专用 Key，然后回退到 DSH 凭据或环境变量；
- 页面不会回显已保存的 Key，只显示凭据是否已配置及其来源。

### 3. 让主模型读取媒体

可以直接对主模型说：

```text
读取 ./demo.mp4，按时间顺序列出画面事件、语音和可见文字。
```

```text
转写 ./meeting.wav，保留原语言，听不清的地方不要猜。
```

```text
分析 ./screenshot.png，转录界面文字并解释主要控件。
```

主模型会调用 `read_media_omni` 并根据返回的文字继续回答。

## 工具参数

### `read_media_omni`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | string | 是 | 本地媒体路径或 HTTP(S) 媒体 URL；相对路径按会话工作目录解析 |
| `question` | string | 否 | 针对媒体的问题或分析要求；省略时按媒体类型执行默认分析 |

示例：

```json
{
  "file_path": "./clip.mp4",
  "question": "List the events chronologically with timestamps, visible text, and speech."
}
```

工具返回结构化结果，再由 DSH 渲染为文本：

| 字段 | 说明 |
| --- | --- |
| `content` | 全模态模型给出的最终文字答案 |
| `path` | 实际读取的本地路径或远程 URL |
| `model` | 本次请求使用的模型名称 |
| `kind` | `image`、`audio` 或 `video` |
| `finishReason` | 服务返回的结束原因；无法确定时为 `unknown` |

如果回答因输出 token 上限而截断，结果中会包含警告。可见的 `<think>…</think>` 推理块会从最终工具答案中移除。

## 支持的媒体与限制

| 模态 | 扩展名 | 请求 content part | 默认本地文件上限 |
| --- | --- | --- | --- |
| 图片 | `.png`、`.jpg`、`.jpeg`、`.webp` | `image_url` | 8 MiB |
| 音频 | `.wav`、`.mp3` | `audio_url` | 64 MiB |
| 视频 | `.mp4`、`.mov`、`.webm` | `video_url` | 200 MiB |

注意事项：

- 默认 NVIDIA 模型建议单段视频**严格小于 2 分钟**，音频最长约 1 小时。其他模型以各自文档为准。
- 插件不会自动切分长视频；请先切分，再逐段调用并汇总。
- 默认启用视频音轨，可通过高级配置 `useAudioInVideo: false` 关闭。
- 本地文件会编码为 base64，传输体积约增加 33%，编码和构造 JSON 时还会产生额外内存开销。
- 文件上限是插件的本地保护限制，不代表服务端的请求体上限。大文件应压缩、切分，或改用服务端可访问的 HTTPS URL。
- `file://` URL 不能用于 hosted 服务。远程 URL 必须能被**推理服务端**访问，而不是只能在你的设备上访问。
- 不自动转码；实际可用格式还受所选模型和服务端实现限制。

## 使用其他模型或服务

「OpenAI 兼容」在这里不只指文本聊天接口。目标服务至少需要支持：

1. Bearer API Key 认证；
2. `chat/completions` 请求；
3. 所需的 `image_url`、`audio_url`、`video_url` content parts；
4. 本地文件所需的 base64 data URL；
5. 本插件使用的 `max_tokens`、`temperature`、`top_p` 和非流式响应。

默认 NVIDIA 配置还会使用：

- `chat_template_kwargs.enable_thinking`；
- `chat_template_kwargs.use_audio_in_video`（视频）；
- `reasoning_budget`（启用思考时）；
- 可选的 NVIDIA `202 + NVCF-REQID` 异步轮询。

因此，普通 OpenAI 文本接口或未实现这些扩展的兼容层不一定可用。遇到 `400` / `422` 时，请先确认服务端是否支持对应媒体与扩展参数，并尝试在高级配置中关闭思考或视频音轨。

## 凭据解析顺序

每次调用都会重新解析凭据，优先级如下：

1. 插件 YAML 中显式设置的 `apiKey`（不推荐明文保存）；
2. 配置窗保存的插件专用 Key；
3. DSH 凭据服务中的 `apiKeyEnv`，默认 `NVIDIA_API_KEY`；
4. DSH 启动环境或环境文件中的同名变量。

配置数据保存在 DSH 配置根目录：

- `read-media-omni.settings.json`：只保存 endpoint 和 model，不包含 Key；
- `read-media-omni.key`：只保存配置窗设置的插件专用 Key。

在支持 POSIX 权限的系统上，两个文件均以 `0600` 创建。配置窗保存的 endpoint/model 优先于 YAML 中的对应项。

## 高级配置

需要调整 token、超时、文件上限或 headless 行为时，可在对应 DSH profile 的 Cordis patch 中修改 `read-media-omni` 配置。例如：

```yaml
- id: read-media-omni
  config:
    apiKeyEnv: NVIDIA_API_KEY
    maxTokens: 16384
    reasoningBudget: 8192
    enableThinking: true
    useAudioInVideo: true
    timeoutMs: 600000
    pollIntervalMs: 2000
    maxImageBytes: 8388608
    maxAudioBytes: 67108864
    maxVideoBytes: 209715200
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `endpoint` | NVIDIA hosted `chat/completions` URL | 完整推理地址；也可在配置窗修改 |
| `model` | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 请求模型名称；也可在配置窗修改 |
| `apiKey` | 空 | 显式 Key；优先于其他凭据来源，不推荐明文使用 |
| `apiKeyEnv` | `NVIDIA_API_KEY` | DSH 凭据引用及环境变量名称 |
| `maxTokens` | `16384` | 输出 token 上限，包含思考；NVIDIA hosted 最大值为 65536 |
| `reasoningBudget` | `8192` | 思考预算，范围 `-1`…`32768`；`-1` 表示不限制 |
| `enableThinking` | `true` | 是否启用模型思考 |
| `useAudioInVideo` | `true` | 是否使用视频内嵌音轨 |
| `timeoutMs` | `600000` | 初始请求与全部轮询共享的总超时预算 |
| `pollIntervalMs` | `2000` | 202 状态轮询间隔，最小 100 ms |
| `maxImageBytes` | `8388608` | 本地图片大小上限 |
| `maxAudioBytes` | `67108864` | 本地音频大小上限 |
| `maxVideoBytes` | `209715200` | 本地视频大小上限 |

## 隐私与安全

- 调用工具会把所选媒体、问题和有效 API Key 发送到配置的推理服务。只使用可信端点，不要上传无权分享的内容。
- 配置窗的 Key 不进入聊天提示词，也不会通过状态接口回显。
- 配置写入接口仅接受回环连接、本地 Origin 和 `application/json`，并拒绝跨站请求。
- 本地文件读取遵循 DSH 文件系统策略；远程媒体则由推理服务根据其网络环境访问。
- 不建议把真实 Key 写入 YAML、聊天记录、日志或提交到版本控制。

## 故障排查

| 现象 | 检查与处理 |
| --- | --- |
| 工具或配置按钮没有出现 | 确认插件已安装到当前 profile，重启 DSH Web，并新建会话 |
| `no omni API key configured` | 在配置窗输入 Key，或配置 `apiKeyEnv` 对应的 DSH 凭据/环境变量 |
| `401` / `403` | 检查 Key 是否有效、是否有目标模型权限，以及是否把 Key 发到了错误端点 |
| `404` | 确认填写的是完整 `chat/completions` 地址，并核对模型名称 |
| `400` / `422` | 检查媒体格式、base64 支持及扩展参数兼容性；尝试关闭思考或视频音轨 |
| `413` 或内存压力较大 | 压缩/切分媒体、降低本地上限，或改用服务可访问的 HTTPS URL |
| 长时间等待或超时 | 检查服务负载和网络，必要时提高 `timeoutMs`；202 任务会共享同一总预算 |
| `202 without NVCF-REQID` | 服务返回了非标准异步响应；该服务与当前轮询协议不兼容 |
| 本地文件不存在 | 检查路径、扩展名及会话工作目录；必要时使用绝对路径 |
| 回答被截断 | 提高 `maxTokens`，并确保思考预算给最终答案保留足够空间 |

## 开发与测试

```bash
git clone https://github.com/BOY-Chinese/dsh-read-media-omni.git
cd dsh-read-media-omni
npm install
node test/smoke.mjs
```

可选的发布内容检查：

```bash
npm pack --dry-run
```

测试不访问真实网络，覆盖：

- 图片、音频、视频请求格式；
- DSH 凭据解析与 Key 优先级；
- endpoint/model 的保存、重新加载和下一次调用即时生效；
- Key 留白保留、清除及敏感信息隔离；
- 配置窗访问控制与浏览器脚本语法；
- 文件上限、远程 URL、错误响应、思考块清理和输出截断提示；
- NVIDIA 202 多轮状态轮询。

## 卸载

```bash
dsh plugin --profile web remove dsh-read-media-omni
```

卸载插件不会自动删除 DSH 配置根目录中的设置或 Key 文件；如有需要，请在确认不再需要后自行处理这些凭据。

## 参考资料

- [NVIDIA Nemotron 3 Nano Omni 模型卡](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning.md)
- [模型 API Reference](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning/apireference.md)
- [NVIDIA NIM 多模态输入指南](https://docs.nvidia.com/nim/large-language-models/latest/advanced-use-cases/multimodal-input.html)
- [NVIDIA 202 状态轮询](https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-nano-omni-30b-a3b-reasoning-statuspolling.md)

## License

[MIT](LICENSE)
