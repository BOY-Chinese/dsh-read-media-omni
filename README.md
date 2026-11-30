# dsh-read-media-omni：Nano Omni 全模态媒体理解

让 DSH 主模型通过一个纯文本工具间接**看图、听音频、理解视频**。媒体交给 NVIDIA **Nemotron 3 Nano Omni 30B A3B Reasoning**，模型回答再以文本返回给主模型，因此主模型本身不需要具备视频或音频输入能力。

包名和插件 id 统一为 `dsh-read-media-omni` / `read-media-omni`，工作区目录为 `~/code_work/read-media-omni`。插件只向主模型注册 **`read_media_omni`** 一个工具，避免额外占用工具上下文。

## 能力

| 模态 | 格式 | NVIDIA content part | 默认本地文件上限 |
| --- | --- | --- | --- |
| 图片 | PNG、JPG/JPEG、WebP | `image_url` | 8 MiB |
| 音频 | WAV、MP3 | `audio_url` | 64 MiB |
| 视频 | MP4、MOV、WebM | `video_url` | 200 MiB |

- 本地文件经 DSH 文件系统后端解析，遵循会话工作目录与文件沙箱，再编码成 base64 data URL。
- 也可直接传 HTTP(S) 媒体 URL；该 URL 必须能被 NVIDIA 服务端访问，不能传 `file://`。
- 支持自定义问题：OCR、界面分析、逐字转写、按时间线总结视频、针对某一细节追问等。
- 支持 Nano Omni thinking 参数、视频音轨开关，以及 NVIDIA `202 + NVCF-REQID` 异步轮询。
- 不依赖 Python、OpenAI SDK 或 FFmpeg。

> **隐私：**调用工具会把所选媒体和你提出的问题发送给 NVIDIA。不要对不希望离开本机的文件使用它。

## 安装

在本目录执行：

```bash
dsh plugin --profile web add .
```

插件代码变化后重启 `dsh web`。检查安装：

```bash
dsh --profile web --dump-config
```

## API Key：直接复用 DSH 的 NVIDIA 配置

如果 DSH「模型 / Models」页面已经配置 NVIDIA provider，**不需要再填 Key**。插件每次调用都会通过官方凭据接口解析：

```js
ctx.get("credentials").resolve(credentialRef("NVIDIA_API_KEY"))
```

这与 DSH 主模型读取 NVIDIA Key 的方式一致，不会把密钥写进提示词或聊天记录。

Key 的优先级如下：

1. 插件配置里的显式 `apiKey`（不推荐明文写入）；
2. 悬浮配置窗保存的本机 `~/.dsh/read-media-omni.key`；
3. **DSH 凭据服务中的 `NVIDIA_API_KEY`**；
4. 无凭据服务时，从启动环境 / `.env` 读取 `NVIDIA_API_KEY`。

### omni api 配置窗

Web GUI 右下角有「⚙️ omni api」按钮，打开「omni api 配置」后可编辑三项：

| 字段 | 行为 |
| --- | --- |
| 请求 API 地址 | 完整的 OpenAI 兼容 `chat/completions` URL；默认是 NVIDIA hosted 地址 |
| API Key | 留空保存会沿用当前凭据；输入新值则更新插件专用 Key，永不在页面回显 |
| 请求模型名称 | 默认 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`，可改成其他兼容模型 |

- 地址和模型保存到 `~/.dsh/read-media-omni.settings.json`，采用原子替换，**保存后立即用于下一次调用**；
- 插件启动时会重新加载该文件，因此重启后设置仍保留；页面保存值优先于 YAML 中的 `endpoint` / `model`；
- Key 单独保存在 `~/.dsh/read-media-omni.key`，两个文件权限均为 `0600`，连接设置文件绝不包含 Key；
- 「清除 Key」只清除插件专用 Key，不改变地址和模型，随后回退到 DSH 凭据；
- 写入接口仅接受回环连接、本地 Origin 和 `application/json`，并拒绝跨站请求；
- headless 配置没有悬浮窗，不影响工具执行。

> 目标服务必须兼容本插件使用的 `image_url` / `audio_url` / `video_url` 多模态 content parts 和请求扩展参数，并非任意 OpenAI 文本接口都适用。媒体和有效 Key 会发送到所填地址，请只配置可信服务。

## 给 AI 的使用方式

安装后，主模型会看到：

### `read_media_omni`

参数：

- `file_path`（必填）：本地媒体路径或 HTTP(S) URL；相对路径按会话工作目录解析；
- `question`（可选）：希望 Nano Omni 回答的问题。省略时按媒体类型进行完整分析。

适合这样向主模型提需求：

```text
用 read_media_omni 看 /path/to/clip.mp4，按时间顺序列出画面事件、语音和可见文字。
用 read_media_omni 听 meeting.wav，按原语言逐字转写，听不清的地方不要猜。
用 read_media_omni 读取 screenshot.webp，完整转录界面文字并解释每个按钮。
```

## 视频和音频边界

- Nano Omni 模型卡建议单段视频**严格小于 2 分钟**。本工具不会自动切分长视频；请先切分，再逐段调用并汇总。
- 音频模型上限约 1 小时，采样率至少 8 kHz；语音默认按原语言转写，不自动翻译。
- 默认让模型同时使用视频音轨，可设置 `useAudioInVideo: false` 关闭。
- 本地字节上限是插件的本地安全限制，**不是 NVIDIA 对请求体大小的保证**。base64 会增加约 33% 的传输体积，并在编码与 JSON 拼接时占用额外内存；大媒体优先压缩或改用可访问的 HTTPS URL。
- NVIDIA 文档虽列出 `start_offset` / `duration`，但没有明确其 hosted 行为与单位，因此本工具暂不暴露这两个参数，也不把它们冒充可靠的视频切割功能。
- hosted API 未开放 FPS / 帧数设置；`--media-io-kwargs` 是自托管 vLLM 启动参数，不能照搬到本插件。

## 配置

通常无需配置。需要调整时，在 `~/.dsh/profiles/web/cordis.patch.yml` 的插件行加 `config`：

```yaml
- insert:
    - id: read-media-omni
      name: dsh-read-media-omni
      config:
        endpoint: https://integrate.api.nvidia.com/v1/chat/completions
        model: nvidia/nemotron-3-nano-omni-30b-a3b-reasoning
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

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `endpoint` | NVIDIA `/v1/chat/completions` | hosted 推理地址 |
| `model` | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 模型 id |
| `apiKeyEnv` | `NVIDIA_API_KEY` | DSH 凭据引用名 |
| `maxTokens` | `16384` | 最大输出 token，包含思考，hosted 上限 65536 |
| `reasoningBudget` | `8192` | 思考预算；范围 -1…32768，-1 表示不限制 |
| `enableThinking` | `true` | 是否启用思考；关闭后使用较低 temperature |
| `useAudioInVideo` | `true` | 视频请求是否使用内嵌音轨 |
| `timeoutMs` | `600000` | POST 与所有轮询共享的总预算 |
| `pollIntervalMs` | `2000` | 202 轮询间隔，最小 100 ms |
| `max*Bytes` | 见上表 | 各模态本地文件上限 |

当回答因 `max_tokens` 被截断时，工具结果会带警告。可见的 `<think>…</think>` 块不会返回给主模型；只有最终答案会进入工具结果。

## 卸载

```bash
dsh plugin --profile web remove dsh-read-media-omni
```

重启 GUI 后生效。

## 本地开发与测试

插件运行在 DSH 宿主进程内，peer 依赖从 `~/.dsh/profiles/node_modules` 解析。本地路径安装需要软链：

```bash
ln -s ~/.dsh/profiles/node_modules node_modules
node test/smoke.mjs
```

测试不访问真实网络，覆盖：三种媒体 content part、DSH 凭据复用与优先级、配置窗安全、相对路径、远程 URL、大小限制、错误响应、思考块清理、输出截断提示和多轮 202 轮询。

## NVIDIA 官方资料

- [模型卡](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning.md)
- [模型专属 API Reference](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning/apireference.md)
- [NIM 多模态输入指南](https://docs.nvidia.com/nim/large-language-models/latest/advanced-use-cases/multimodal-input.html)
- [202 状态轮询](https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-nano-omni-30b-a3b-reasoning-statuspolling.md)
