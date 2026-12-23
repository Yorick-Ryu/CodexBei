# Claude 桌面版

在「Claude 桌面版」中填入密钥，点击「一键配置」即可连接 BeiAPI。「更多设置」中可修改 API 地址、刷新模型、设置模型发现和 1M 上下文。这里的配置与 Claude Code CLI 相互独立。能看到模型只说明网关列出了它，实际能否调用还取决于密钥分组与可用上游。

进入页面时先检测 Claude 桌面版是否安装。macOS 检查系统和用户“应用程序”目录，并通过 Spotlight 查找其他位置的 Claude 应用，忽略挂载安装镜像中的副本；Windows 检查常见传统安装目录和当前用户已注册的 MSIX/商店包。残留配置目录不算已安装。未安装时显示与其他页面一致的引导卡，提供“下载桌面版”和“重新检测”；每 10 秒及返回窗口时重新检测，找到应用后开放配置并停止轮询。检测失败会明确显示错误，允许重试。

macOS 安装完成后、进入「Claude 桌面版」页面和窗口重新获得焦点时，CodexBei 会检查当前用户的 Claude Code 桌面组件。组件尚未出现或下载未完成时，页面每 10 秒复查一次。普通版与第三方模式分别使用 `~/Library/Application Support/Claude/claude-code/` 和 `Claude-3p/claude-code/`，终端里的独立 CLI 不参与判断。

如果第三方模式只留下 `download.<构建编号>.zst.partial`，自动从普通版复用同版本、同构建的 `claude.app` 和原始 `.verified`。首次启动还没有目标目录时，只选普通版最新版本下唯一完整的构建，保留原版本和构建编号。复制前后验证 Anthropic 签名、组件标识、版本和架构，再将临时目录移到目标位置。保留原组件、未完成下载、配置和已有目标目录。无匹配副本时继续检测，不下载独立 CLI，也不更改系统代理。校验或复制失败时可手动重试。若 Claude 已经运行，补齐后完全退出并重新打开。

下载按钮使用 [Wangnov/claude-app-mirror](https://github.com/Wangnov/claude-app-mirror) 社区镜像：macOS 打开 `https://claudeapp.agentsmirror.com/latest/mac`（通用 DMG）；Windows 根据 CodexBei 构建架构选择 `/latest/win-x64` 或 `/latest/win-arm64`（MSIX）。镜像由第三方维护，项目声明同步未经修改的官方安装包并提供校验和，CodexBei 不托管或修改这些文件。官方下载入口仍为 <https://claude.com/download>。

## 刷新模型与密钥

手动配置和网站一键配置共用同一套保存逻辑。保存时，CodexBei 会在 macOS 钥匙串或 Windows 凭据管理器中加密保存一份密钥。重新打开「更多设置」会使用这份密钥获取模型，也可以点击「刷新」。已保存的密钥由 Rust 后端使用，输入框只显示圆点占位。手动输入的密钥在保存成功后清空。

旧版用户如果只有 Claude 加密的密钥，可在本机重新填写密钥后点击「一键配置」，或从网站重新配置一次。留空仍能在原地址上沿用 Claude 的加密值并切换模型发现设置，但 CodexBei 无法用这一加密值刷新模型。不要将密钥、配置或带密钥的链接发送给他人。

系统凭据条目使用服务名 `cn.beiapi.codexbei.claude-desktop` 和专属 profile ID，仅保留最近一次保存的密钥。它与规范化后的 API 地址绑定，末尾的 `/v1` 和斜杠视作同一地址。更换域名、端口、协议或网关路径后需重新输入密钥。地址编辑时保留手动输入的内容，点击「刷新」或「一键配置」后才向新地址请求。

保存配置后重新打开 Claude 生效。首次使用可能需要在 Claude 中确认第三方网关。仅支持 Anthropic Messages API 和完整的原生 Claude 模型 ID；DeepSeek、Kimi 等别名需要额外映射网关，当前不支持。`[1M]` 后缀转为 `supports1m`，不会直接写入模型 ID。

## 模型发现

- 默认开启。CodexBei 只预览可用模型，保存时清除专属 profile 中旧的 `inferenceModels`，并写入 `modelDiscoveryEnabled: true`。完全退出再打开 Claude，它会向网关请求 `GET /v1/models`。新增模型是否显示取决于网关连通性、当前密钥权限和 Claude 的识别规则。旧配置需要保存一次才会清除固定列表。
- 关闭后，保存时写入固定的 `inferenceModels`。可手动填写完整模型 ID。列表按 Mythos、Fable、Opus、Sonnet、Haiku 排序，同系列新版在前。Claude 默认使用列表首项，当前会话模型在 Claude 中切换。要更新固定列表，请刷新后重新保存。
- 1M 上下文偏好默认开启。自动发现时由网关返回的模型能力决定是否能使用 1M。固定列表模式还会标记 `supports1m`。两种模式都需要上游实际支持。参见 [Claude 的模型配置](https://claude.com/docs/third-party/claude-desktop/configuration#inferencemodels)。

“更多设置”中的“允许访问所有网站”控制网页抓取、内置浏览器和命令的出站联网，首次配置默认关闭，已有配置会读取当前状态。开启写入 `coworkEgressAllowedHosts: ["*"]`、`builtinBrowserEnabled: true` 和 `builtinBrowserDefaultDomainPolicy: "allow"`；关闭时域名列表为空、浏览器站点策略为 `block`，会替换现有自定义联网白名单。模型请求、搜索和 MCP 自身连接不受此开关控制；网站自身、网络环境和 Claude 站点安全检查仍可能限制访问。保存后需重开 Claude，并新建任务验证。

## 网站一键配置

网站选择“Claude 桌面版”后使用独立链接 `codexbei://configure/claude-desktop`，参数为 `base_url`、`api_key`、`model` 和 `preset=claude-desktop-v1`。仅接受 HTTPS 网关和完整原生 Claude 模型，拒绝重复参数、CLI preset 与模型别名。不要在日志、截图或文档中记录带真实密钥的链接。

CodexBei 自动切换到桌面版页面；未安装时保留待处理连接并显示安装引导，检测到安装后继续。保存前获取原生模型列表，保留已有模型发现、1M 和联网偏好；首次联网权限仍默认关闭。较新的链接取代正在请求中的旧链接，旧请求不能覆盖新配置。

网站一键配置需要 CodexBei 0.1.13 或更高版本。停用网站入口不会改变已保存的本地 Claude profile。

## 配置存储

- macOS：`~/Library/Application Support/Claude/` 和 `Claude-3p/`。
- Windows：`%LOCALAPPDATA%/Claude/` 和 `Claude-3p/`；无标准目录时识别有配置文件的版本后缀目录，多个候选时拒绝猜测。
- 两个 `claude_desktop_config.json` 的 `deploymentMode` 设为 `3p`；独立 profile 写入 `Claude-3p/configLibrary/8a6b4459-8b93-4dc2-a094-b734be1a9190.json`，更新 `_meta.json` 的条目和 `appliedId`。保留其他 profiles、MCP 与无关设置。
- 配置写入前先验证四个文件。新密钥按 Claude 的配置协议写入其专属 profile，在 Claude 首次读取并加密前可能是明文。CodexBei 不再把完整的前后配置另存到磁盘。写入文件或系统凭据失败时，使用内存中的原始内容回滚，跳过已被其他程序修改的文件。旧版本的 `claude-desktop/backups/` 可能含有密钥，升级不会读取或删除它们。
- 新版 Claude 会把 profile 的密钥转为本机加密值，不能复制该文件给另一台电脑。每台设备用自己的 CodexBei 连接生成配置。

实现参考 [CC Switch](https://github.com/farion1231/cc-switch/blob/22a4e50e1867744591af6a562a910e9bc63fad08/src-tauri/src/claude_desktop_config.rs) 的路径与 profile 协议，未复制源码。官方说明：[Gateway](https://claude.com/docs/third-party/claude-desktop/gateway)、[配置参考](https://claude.com/docs/third-party/claude-desktop/configuration)。

## 验证入口

使用 `cargo test --manifest-path src-tauri/Cargo.toml claude_desktop` 检查配置保留、网关隔离、模型发现、密钥轮换、写入失败回滚与 Windows 路径。隔离预览和常规单元测试使用内存凭据。使用 `cargo test --manifest-path src-tauri/Cargo.toml native_credential_round_trip -- --ignored` 验证本机系统凭据读写，测试会创建并删除一个随机命名、只含虚构密钥的条目。UI 测试使用模拟 IPC。真实 Claude 消息和 Windows 实机需要单独验收。
