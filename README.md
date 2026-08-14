# dsh-read-image 插件

让**没有视觉能力的主模型也能"看图"**的 DSH 插件。

## 原理

1. **图片 base64 编码**：读取图片文件，转成 `data:<mime>;base64,...` 数据 URL；
2. **调用纯视觉模型**：通过 OpenAI 兼容的 `chat/completions` 接口，把 base64 图片连同问题发给独立的视觉模型（默认智谱 GLM-4V-Flash）；
3. **结果回传给主模型**：视觉模型的文字描述作为工具结果返回给主模型使用。

> 与内置 `read_image` 的区别：内置工具要求当前路由声明支持图片输入（主模型必须有视觉能力）；本插件输出纯文本，任何主模型都能用。

## 安装

```bash
# 在插件仓库目录内执行（dsh 会把本地目录安装进 web 配置）
dsh plugin --profile web add .
```

安装后**重启 GUI**（重启 `dsh web`）生效。验证是否生效：

```bash
dsh --profile web --dump-config | grep -A 2 read-image
```

## 配置 API Key（智谱 GLM-4V-Flash）

1. 到 https://open.bigmodel.cn 注册并创建 API Key；
2. 用下面推荐的**悬浮配置窗**自己粘贴保存，key 无需经过模型/聊天。

其他方式（备选）：

   - 写入 `~/.dsh/.env`（dsh 启动时加载，需重启 GUI 生效）：

     ```bash
     echo 'VISION_API_KEY=你的key' >> ~/.dsh/.env
     ```

   - 或启动前在终端 `export VISION_API_KEY=你的key`；
   - 或把 key 直接写进插件配置（明文，见下）。

Key 解析优先级：插件配置 `apiKey` → 本地密钥文件（悬浮窗写入）→ 环境变量。

## 悬浮配置窗用法（推荐）

网页 GUI **右下角**有一个「⚙️ read_image api」悬浮按钮，点击弹出可拖拽的小窗口，用于配置视觉模型 API Key——key 只在浏览器与宿主之间传输，**模型和聊天记录都看不到**。

### 操作步骤

1. **打开**：点击右下角「⚙️ read_image api」按钮；窗口出现后可按住标题栏拖动位置，点 ✕ 或再点按钮关闭。
2. **查看状态**：窗口打开时自动显示当前 key 状态：

   | 状态显示 | 含义 |
   | --- | --- |
   | 已配置（本地密钥文件） | 之前通过本窗口保存过，保存在 `~/.dsh/read-image.key` |
   | 已配置（环境变量 VISION_API_KEY） | key 来自 `~/.dsh/.env` 或启动时的环境变量 |
   | 已配置（插件配置 apiKey） | key 写在插件配置里（见「配置项」） |
   | 未配置 | 还没有任何 key，调用 `read_image_vision` 会报错 |

3. **保存**：在密码框粘贴 API Key（点 👁 可切换明文显示），点「保存」——**立即生效，无需重启 GUI**；状态行变绿显示「已保存，立即生效」。
4. **清除**：点「清除」删除本地保存的 key 文件，回到环境变量或未配置状态。

### 安全说明

- key 只写入本机 `~/.dsh/read-image.key`，文件权限 600（仅当前用户可读写）；
- 保存接口只接受本机回环连接（`127.0.0.1`），局域网内其他设备无法修改；
- 状态查询接口只返回「是否已配置 + 来源」，**永远不会把 key 值发回浏览器之外**；
- 窗口输入框默认密码模式，避免旁人看到。

> 若插件没有挂载（例如纯 headless 配置），悬浮窗不会出现，此时请用环境变量方式配置。

## 配置项

所有配置都是可选的，默认值在 `lib/index.js`。修改方式：编辑 `~/.dsh/profiles/web/cordis.patch.yml`，给插件行加 `config`：

```yaml
- insert:
    - id: read-image
      name: dsh-read-image
      config:
        endpoint: https://open.bigmodel.cn/api/paas/v4/chat/completions
        model: glm-4v-flash
        apiKeyEnv: VISION_API_KEY
        maxTokens: 1024
        timeoutMs: 120000
        maxImageBytes: 8388608
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `endpoint` | `https://open.bigmodel.cn/api/paas/v4/chat/completions` | OpenAI 兼容接口完整 URL |
| `model` | `glm-4v-flash` | 视觉模型名 |
| `apiKey` | `""` | 显式 key（优先级最高；其次本地密钥文件，再其次环境变量） |
| `apiKeyEnv` | `VISION_API_KEY` | 存放 key 的环境变量名 |
| `maxTokens` | `1024` | 视觉模型回答的最大 token 数（glm-4v-flash 上限 1024，其他模型可调大） |
| `timeoutMs` | `120000` | 请求超时（毫秒） |
| `maxImageBytes` | `8388608` (8MB) | 图片大小上限，超出报错并提示 |

### 其他视觉模型示例

```yaml
# OpenAI
endpoint: https://api.openai.com/v1/chat/completions
model: gpt-4o-mini
apiKeyEnv: OPENAI_API_KEY

# 阿里云百炼 DashScope（兼容模式）
endpoint: https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions
model: qwen-vl-plus
apiKeyEnv: DASHSCOPE_API_KEY

# 硅基流动 SiliconFlow
endpoint: https://api.siliconflow.cn/v1/chat/completions
model: Qwen/Qwen2.5-VL-7B-Instruct
apiKeyEnv: SILICONFLOW_API_KEY
```

## 使用

主模型会看到 `read_image_vision` 工具，参数：

- `file_path`（必填）：图片路径（相对会话工作目录或绝对路径）；
- `question`（可选）：想针对图片问的问题；不填则让视觉模型完整描述。

## 卸载

```bash
dsh plugin --profile web remove dsh-read-image
```

重启 GUI 后生效。

## 本地开发

插件运行在 dsh 宿主进程内，依赖 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`（与宿主同实例，从 `~/.dsh/profiles/node_modules` 解析）。由于本地路径依赖是软链，需在包目录内放一个解析软链：

```bash
ln -s ~/.dsh/profiles/node_modules node_modules
```

改完 `lib/index.js` 后重启 GUI 生效（补丁层经 HMR 热载，但插件代码变更需重启）。

### 运行测试

```bash
node test/smoke.mjs
```

冒烟测试用 stub 的 ctx/fetch 覆盖工具与悬浮窗全链路（无需真实网络和 key），并验证 base64 往返、请求体格式、错误路径与密钥文件优先级。
