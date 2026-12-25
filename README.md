# Agent 工作台（local_ai_agent）

自托管的个人 AI Agent 工作台。每个普通账号拥有独立的私有工作区，支持中英文界面、跨设备对话与联网检索、项目文件与 Git 工作副本审阅、隔离沙箱执行、办公文档处理、长期记忆、本地知识库、技能市场/MCP 扩展及定时任务交付；管理员通过独立账号管理模型凭据、策略、预算、配额、运行诊断与评测中心。

> 当前版本：**`v0.13.0`**（测试阶段 `< 1.0.0`）· [文档首页](docs/README.md) · [整体路线图](docs/plan/README.md#下一阶段落地计划) · [生产部署与恢复](docs/working/gitflow-and-deploy.md) · [历史归档](docs/archive/README.md)

## 核心能力

### 用户端

| 能力 | 当前状态与说明 |
| --- | --- |
| **对话、联网与多模态** | 中英文界面、流式输出、断线恢复、会话搜索、临时会话、思考强度切换、Token 与缓存命中率统计、长会话压缩自动短标题；支持联网 Search & Fetch（基于工作区 DeepSeek 凭据）、图片输入（粘贴/拖放/选图，当前仅 DeepSeek 开启）以及 `ask` / `auto` 人工审批模式。 |
| **项目、文件与产物版本** | 支持工作区二进制文件上传（单文件上限 32 MiB）与个人存储用量查看；普通项目共享目录与 Git 项目独立工作副本审阅；普通文本产物支持静态 HTML 隔离预览及 CSV/Markdown/TXT/JSON 预览（单文件上限 256 KiB、每轮最多 8 份），支持下载、SHA-256 校验与按 ID 复用指定版本。 |
| **隔离沙箱执行** | 基于 Linux 宿主监督进程、Docker、Bubblewrap、seccomp（命名空间内加载）与 cgroup v2 的断网 `noexec` 沙箱；预装 Python 3、Git、jq、ripgrep、SQLite、压缩工具及办公文档库；支持可选项目交付验证开关（`AGENT_PROJECT_DELIVERY`，默认关闭）；失效后保留一次最终回复并输出脱敏进展日志。 |
| **办公文件链路** | 支持工作区选取 XLSX / DOCX / PDF 导入、沙箱处理、产物交付与 Word/PDF 发布内置回读，扫描 PDF 走本地 OCR；聊天单文件上限 1 MiB，办公产物支持下载与再次引用，暂不提供在线文本预览。 |
| **技能与 MCP 扩展** | 支持本地导入 `SKILL.md`、版本固定、按版本配置自动匹配词与聊天候选提示，以及手选技能授权文本统计工具（`skill_text_summary`）；接入腾讯 SkillHub 公共技能市场（搜索、滚动加载、预览、安装、手动升级、卸载恢复）；支持 Context7 及工作区通用远程 MCP（`@连接名` 发现工具、逐次人工审批调用、撤权实时校验）。 |
| **长期记忆** | 区分个人与项目 Markdown 记忆，支持授权召回、锁定、归档、遗忘、手动保存与后台自动整理分离、短追问召回（参考最近 3 条用户消息）、显式排除对象与局部更正审批（精确原文替换及并发修订号校验）；语义整理按工作区授权试用，默认关闭。 |
| **知识库与外部资料** | 本地混合解析（含解压预检与资源限额）、原文引用定位、跨文档例外补读、无依据校验、全库盘点与可选后台 Wiki；普通聊天支持按需只读查询腾讯 ima。 |
| **自动化与通知** | 基于 `pg-boss` 的一次性、Cron 周期与立即运行任务，覆盖联网每日简报、定时知识库问答与登记文本统计脚本，支持人工审批暂停/恢复；通过飞书或 Telegram 独立订阅与去重投递，点击通知返回工作台处理审批或查看结果。 |

### 管理端（`/admin`）

| 栏目 | 能力说明 |
| --- | --- |
| **工作区管理** | 按邮箱或工作区 ID 检索，查看运行、配置、用量、配额与审计，切换账号时保留当前栏目。 |
| **平台设置** | 模型与能力凭据加密存储、测试、轮换与撤销；策略支持预览差异、发布与回滚；按平台默认值与工作区覆盖值设置预算和资源配额。 |
| **运营与审计** | 健康概览、告警、运行时间线与恢复操作、单次请求上下文诊断（区分摘要与对话，追踪压缩、工具归因、短追问召回及预算跳过指标）、存储占用排行与保留期预览/手动清理。 |
| **评测中心** | 管理记忆双组、知识库固定 40 题、W8 通用三题及失败复测，支持预算控制、停止、归档、跨批次基线对照、脱敏报告导入，以及为专用测试账号触发记忆整理与调度诊断。 |

## 近期版本里程碑

- **`v0.13.0`**：记忆召回与局部更正——修复明确更正漏写、当轮旧值与显式排除对象误召回，新增短追问召回、局部审批编辑（修订号并发保护）、上下文诊断指标及两份召回实战手册。
- **`v0.12.0` – `v0.12.1`**：接入腾讯 SkillHub 技能市场（v0.12.1 升级滚动加载与定位恢复）、按版本自动匹配与手选文本统计授权、Word/PDF 发布内置回读、工作区通用远程 MCP（逐次审批）。
- **`v0.11.0`**：打通聊天与项目的 XLSX / DOCX / PDF 导入、沙箱处理与交付，修复扫描 PDF OCR 在多核 amd64 主机的内存限制。
- **`v0.10.0`**：新增可选项目交付检查与最小案例验证（`AGENT_PROJECT_DELIVERY`），修复沙箱清理与项目存储耗尽处理。
- **`v0.9.0` – `v0.9.3`**：接入腾讯 ima 与 Telegram 双渠道通知；补齐沙箱离线工具与资源配额；加固延迟重试、结算诊断、seccomp 加载与文档预检；新增沙箱失效收尾回复与脱敏进展日志。

## 系统架构

```mermaid
flowchart LR
  User["浏览器 / 移动端"] --> Web["Next.js Web (web)"]
  Admin["管理员 (/admin)"] --> Web
  Web --> PG[("PostgreSQL 17 (受限角色分权)")]
  Web --> Files[("工作区卷 / 产物卷")]
  Web --> SkillHub["腾讯 SkillHub API (按需浏览/安装)"]
  Worker["后台 Worker (worker / Pi runtime)"] --> PG
  Worker --> Files
  Worker --> Parser["隔离解析服务 (parser, 断网)"]
  Worker --> Supervisor["Linux 宿主监督进程 (可选)"]
  Supervisor --> Sandbox["Bubblewrap + seccomp 沙箱 (断网/noexec)"]
  Worker --> External["模型 API / 联网 / 远程 MCP / 飞书 / Telegram / ima"]
  Monitor["监控服务 (monitor)"] --> PG
```

> 可选 Compose 叠层：`compose.artifacts.yaml`（Nginx 产物下载加速）、`compose.sandbox.yaml`（对接 Linux 宿主沙箱监督进程）、`compose.memory-vectors.yaml`（本地向量检索）、`compose.memory-nli.yaml`（离线 NLI 校验）。

## 快速启动（本地 Docker Compose）

1. **准备环境变量**

   将 [`.env.example`](.env.example) 复制为 `.env`，至少填写以下参数：

   - 三个独立的数据库密码：`POSTGRES_PASSWORD`、`WORKBENCH_WEB_DB_PASSWORD`、`WORKBENCH_WORKER_DB_PASSWORD`
   - 登录密钥与访问地址：`BETTER_AUTH_SECRET`（至少 32 字符）、`BETTER_AUTH_URL`（默认 `http://127.0.0.1:3000`）
   - 工作区凭据加密密钥：`P3_CREDENTIAL_SECRET`（至少 32 字符，Web / Worker / migrate 共用）

2. **启动核心服务**

   ```sh
   docker compose --profile web up --build -d
   ```

   默认仅监听 `127.0.0.1:3000`，同时启动 `postgres`、`migrate`、`parser`、`worker`、`monitor`、`web`。聊天文件与命令工具另需配置 [Linux 沙箱宿主环境](docs/working/gitflow-and-deploy.md#聊天沙箱宿主配置)。

3. **创建账号并绑定模型**

   公开注册默认关闭，按以下方式开通普通账号（密码至少 12 位；下方 `read` 命令使用 `bash`，`zsh` 写法见[工作台启动说明](docs/working/p1-workbench.md#compose-启动)），首次登录后会自动创建其私有工作区：

   ```bash
   read -rs -p '账号密码：' account_password; echo
   printf '%s\n' "$account_password" | docker compose --profile web run --rm --no-deps -T \
     migrate create-account owner@example.test
   unset account_password
   ```

   然后按文档[开通管理员](docs/working/gitflow-and-deploy.md#开通-a1-管理端)并在 `/admin` 为工作区绑定模型凭据，或通过命令[导入初始凭据](docs/working/p1-workbench.md#模型和文件)。

## 开发与验证

环境要求：**Node.js `22.22.0`**、**npm `10.9.4`**（见 `.nvmrc` 与 `package.json`）。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test             # 运行 Node 单元测试
npm run build:web    # 验证 Next.js 生产构建
```

更多联验入口（部分依赖 Docker 或本地沙箱/解析器镜像）：

- `bash scripts/verify-workbench.sh`：工作区隔离与基础能力集成回归；可附加专项参数 `--memory-flow`、`--skillhub`，或配合本地镜像运行 `--excel` / `--office`（需 `P3_RUNNER_IMAGE`，`--office` 另需 `P5_PARSER_IMAGE`），也支持 `W6_TEST_ORGANIZER=1` 验证自动记忆整理
- `npm run verify:w7:integration`：知识库隔离、Wiki 重建与定时问答联验（支持 `--telegram` 验证双渠道通知）
- `npm run verify:storage`：存储清理与工作区隔离校验
- `python3 -B -m unittest discover -s sandbox`：沙箱策略与存储单测
- `npm run smoke:qwen` / `smoke:deepseek` / `smoke:glm` / `smoke:web`：冒烟脚本

## 当前边界与已知限制

- **模型支持**：当前内置 `deepseek`、`glm`、`qwen` 三种配置，仅 `deepseek` 开启视觉图片输入；联网 Search & Fetch 依赖工作区的 DeepSeek 凭据；暂未开放通用 OpenAI-compatible 自定义供应商配置。
- **办公文件通道**：工作区上传上限为 32 MiB，但聊天导入与交付受消息通道限制，单文件上限为 **1 MiB**；暂不支持 XLS / DOC / PPTX、宏、加密文档与公式重算。
- **沙箱范围**：标准离线数据处理沙箱，不包含 GCC / Go / Rust 编译链或 NumPy / Pandas / FFmpeg，无法联网装包。
- **技能与 MCP 默认策略**：SkillHub 仅接收不含脚本的纯文本/附件包且默认仅手选；通用远程 MCP 需显式 `@连接名` 触发、每次调用需人工审批，定时任务暂不可调用通用远程 MCP。
- **可选实验能力**：语义记忆整理（W6.5）、知识库 Wiki 聊天辅助与项目交付验证（`AGENT_PROJECT_DELIVERY`）默认关闭；ima 当前重点验证了 Markdown 与搜索片段。
- **账号与协作**：严格单人私有工作区，无团队共享空间、SSO 或网页端自助注册/停用；暂不包含浏览器操作（Computer Use）、多 Agent 编排或动态应用实时预览。

## 目录结构

| 目录 | 职责 |
| --- | --- |
| [`app/`](app/) | Next.js 页面（用户工作台与 `/admin` 管理端）及 HTTP API 路由。 |
| [`src/workbench/`](src/workbench/) · [`src/admin/`](src/admin/) | 身份认证、工作区/项目/产物服务、管理端配置/诊断/评测。 |
| [`src/orchestrator/`](src/orchestrator/) · [`src/agent-runtime/`](src/agent-runtime/) | Worker 主循环、审批编排、Pi 会话、模型凭据与联网工具。 |
| [`src/capabilities/`](src/capabilities/) · [`src/knowledge/`](src/knowledge/) | 技能、SkillHub、MCP、记忆体系、知识库检索、Wiki 与腾讯 ima。 |
| [`src/automations/`](src/automations/) · [`src/notifications/`](src/notifications/) | 定时任务队列（`pg-boss`）、飞书与 Telegram 通知投递。 |
| [`src/database/`](src/database/) · [`src/config/`](src/config/) · [`src/usage/`](src/usage/) · [`src/resources/`](src/resources/) | PostgreSQL 迁移、运行时配置、用量账本、预算与存储配额清理。 |
| [`sandbox/`](sandbox/) · [`parser/`](parser/) · [`memory-vectors/`](memory-vectors/) | Linux 沙箱监督与镜像、隔离文档/OCR 解析服务、可选向量服务。 |
| [`scripts/`](scripts/) · [`test/`](test/) · [`docs/`](docs/README.md) | 冒烟/集成/评测脚本、单元测试及完整文档体系。 |

## 文档导航

- [文档首页](docs/README.md) — 完整功能索引与历次版本变更记录
- [工作台与办公文件](docs/working/p1-workbench.md) · [定时任务](docs/working/p2-automation.md) · [技能与 MCP](docs/working/p3-capabilities.md)
- [个人与项目记忆](docs/working/w6-memory.md)（[实战手册](docs/working/memory-recall/README.md)）· [知识库与 ima](docs/working/w7-knowledge.md)（[实战手册](docs/working/kb-recall/README.md)）
- [聊天沙箱](docs/working/sandbox.md) · [评测中心](docs/working/evaluation-center.md) · [Gitflow 与生产部署](docs/working/gitflow-and-deploy.md)
- [整体路线图与待办](docs/plan/README.md) · [历史归档](docs/archive/README.md)
