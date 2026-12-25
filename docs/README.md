# Agent 工作台文档首页

[项目首页](../README.md) · 自托管的个人 AI 助手。每个普通账号有一个私有工作区，可以跨设备继续聊天、处理项目文件、让定时任务交付结果。管理员用独立账号配置模型、控制用量和排查运行问题。

**[v0.13.0 记忆召回与局部更正](working/w6-memory.md)** · [v0.12.1 生产验收](plan/0.12-skillhub.md#生产验收) · [通用 MCP 连接](working/p3-capabilities.md#通用-mcp-连接) · [v0.11.0 办公文件与生产验收](plan/0.11-office.md#生产验收) · [腾讯 SkillHub 接入方案](plan/0.12-skillhub.md) · [本地启动](#本地启动) · [生产部署与恢复](working/gitflow-and-deploy.md) · [整体路线图](plan/README.md#下一阶段落地计划) · [v0.10.0 项目交付验证](plan/0.10-agent.md) · [历史归档](archive/README.md)

## 用户端

| 我要做什么 | 入口与使用说明 |
| --- | --- |
| 继续对话、切换模型、发送截图 | [工作台](working/p1-workbench.md)支持搜索会话、流式回答、断线恢复、思考强度切换与压缩短标题。[图片输入](working/p1-workbench.md#聊天图片)支持粘贴、拖放和从文件选图。 |
| 在项目里处理文件与办公文档 | 左栏按项目浏览会话，另有最近会话。[项目文件与产物](working/p1-workbench.md#项目文件与产物版本)支持普通项目共享目录、Git 工作副本审阅、预览、下载和复用指定版本。[办公文件](plan/0.11-office.md)支持 XLSX / DOCX / PDF 导入、处理、交付与内置回读（聊天单文件上限 1 MiB）。 |
| 在隔离沙箱中运行工具 | [聊天沙箱](working/sandbox.md)预装 Python 3、Git、jq、ripgrep、SQLite、压缩工具及办公库，支持临时空间、inode 与命令超时配额，失效后保留一次最终回复。 |
| 离开网页后继续执行 | [定时任务](working/p2-automation.md)支持一次性、周期和立即运行。通过[飞书](working/p1-workbench.md#飞书通知)或 [Telegram](working/p1-workbench.md#telegram-通知)返回工作台，处理[人工确认](working/p1-workbench.md#聊天中的人工确认)或查看结果。 |
| 复用技能、连接器和偏好 | [能力中心](working/p3-capabilities.md)支持本地导入技能与版本固定、[腾讯 SkillHub 技能市场](working/p3-capabilities.md#腾讯-skillhub-接入与排查)、Context7 及[通用远程 MCP](working/p3-capabilities.md#通用-mcp-连接)（`@连接名` 发现工具、逐次审批调用）。[记忆](working/w6-memory.md)区分个人与项目，支持授权召回、自动整理、短追问召回、局部更正审批、锁定、归档与遗忘。语义整理仍为试用功能。开发与排障见[记忆整理与召回实战手册](working/memory-recall/README.md)。 |
| 从资料中找依据 | [知识库](working/w7-knowledge.md)支持搜索原文、聊天引用、定时问答、全库盘点和可选的后台 Wiki。普通聊天可[按需查询腾讯 ima](working/w7-knowledge.md#绑定-ima)。开发与排障见[知识库召回与纠错实战手册](working/kb-recall/README.md)。 |

## 管理端

从 [`/admin`](http://127.0.0.1:3000/admin) 登录。普通账号及管理员通过部署命令创建，普通账号首次登录后才能按工作区配置。后台查看脱敏运行信息，原文和附件由所属账号在工作台查看。

| 菜单 | 当前能力 |
| --- | --- |
| 工作区管理 | [按邮箱或工作区 ID 查找](working/gitflow-and-deploy.md#开通-a1-管理端)，查看运行、配置、用量、配额与审计，切换账号时保留栏目。 |
| 平台设置 | [模型与能力](working/gitflow-and-deploy.md#发布-a2-模型与能力配置)支持凭据测试、轮换与撤销，策略可预览差异、发布和回滚。按平台默认值和工作区覆盖值设置[预算](working/gitflow-and-deploy.md#a3-用量账本与预算)和[资源配额](working/gitflow-and-deploy.md#a3-资源配额)。 |
| 运营与审计 | [概览和运行中心](working/gitflow-and-deploy.md#a4-运行中心和日志告警)提供健康状态、告警、运行时间线、恢复操作与[上下文诊断](archive/0.8.6上下文诊断完善.md)。[存储管理](archive/0.8.7数据治理.md)支持占用排行、保留策略、预览及手动清理。[评测中心](working/evaluation-center.md)可查看固定回归、对照记忆和知识库报告、复制复测清单，也可为专用测试账号[触发一次记忆整理](working/w6-memory.md#v074-手动触发记忆评测)，平台审计可按工作区和运行查询。 |

## 本地启动

1. 将 [`.env.example`](../.env.example) 复制为 `.env`。设置三个独立的数据库密码、`BETTER_AUTH_SECRET`、浏览器访问地址 `BETTER_AUTH_URL` 和用于工作区凭据的 `P3_CREDENTIAL_SECRET`。
2. 在仓库根目录执行 `docker compose --profile web up --build -d`。默认 [工作台](http://127.0.0.1:3000/) 仅监听本机。聊天文件与命令工具另需配置 [Linux 沙箱](working/gitflow-and-deploy.md#聊天沙箱宿主配置)。
3. 按[账号创建步骤](working/p1-workbench.md#compose-启动)开通普通账号并登录一次。再[开通管理员](working/gitflow-and-deploy.md#开通-a1-管理端)并为该工作区绑定模型，或用[部署命令导入初始凭据](working/p1-workbench.md#模型和文件)。

## 版本与文档导航

| 版本 | 主要变化与记录 |
| --- | --- |
| [v0.13.0](plan/0.13-memory.md) | 记忆召回与局部更正：修复明确更正漏写、当轮旧值与显式排除对象误召回，支持短追问召回、局部审批编辑（并发修订号保护）与上下文诊断指标。[设计评审稿](plan/0.13-memory-design.md) · [使用说明](working/w6-memory.md#v0130-召回与修改) |
| [v0.12.1](plan/0.12-skillhub.md#生产验收) | SkillHub 技能市场改为滚动加载，支持去重、失败重试与详情返回列表定位。 |
| [v0.12.0](plan/0.12-skillhub.md) | 接入腾讯 SkillHub 技能市场（预览、安装、手动升级、卸载恢复），增强按版本技能匹配、手选文本统计授权与 Word/PDF 发布内置回读，接入工作区通用远程 MCP（逐次审批调用）。[MCP 使用说明](working/p3-capabilities.md#通用-mcp-连接) |
| [v0.11.0](plan/0.11-office.md) | 打通聊天与项目的 XLSX / DOCX / PDF 导入、沙箱处理与交付，修复扫描件 OCR 在多核 amd64 主机的内存限制。[生产验收](plan/0.11-office.md#生产验收) |
| [v0.10.0](plan/0.10-agent.md) | 修复沙箱清理和存储耗尽处理。项目交付检查与最小案例验证共用 `AGENT_PROJECT_DELIVERY` 开关，默认关闭。 |
| [v0.9.3](working/sandbox.md#沙箱失效后的最终回复) | 沙箱失效后停止工具重试，保留一次最终回复，记录脱敏的工具结果、文件变化和收尾状态。 |
| [v0.9.2](working/gitflow-and-deploy.md) | 限制延迟任务重试，保留结算失败时的原始诊断，加强沙箱隔离、项目回写和取消处理，限制文档解压与解析资源。 |
| [v0.9.1](working/sandbox.md) | 增加 Python、Git、SQLite 等离线工具，支持临时空间、inode 和命令超时配额。 |
| [v0.9.0](plan/0.9.0外部能力.md) | 绑定腾讯 ima 查询原文，独立订阅飞书和 Telegram 通知。 |
| [v0.8.7](archive/0.8.7数据治理.md) | 查看占用排行和个人用量，预览并手动清理过期数据。 |
| [v0.8.6](archive/0.8.6上下文诊断完善.md) | 区分摘要与对话请求，追踪工具调用和压缩标题。[长会话验收](archive/086-context/README.md) |
| [v0.8.5](working/p1-workbench.md#聊天输入框) | 调整知识库入口和临时会话菜单。 |
| [v0.8.4](working/w8-pilot.md) | 运行固定三题，核对下载产物、警告和用量。 |
| [v0.8.3](working/evaluation-quality.md) | 失败项复测、固定基线、独立题和事实复核。 |
| [v0.8.2](working/evaluation-jobs.md) | 真实模型任务、预算、进度、停止和归档。隔离执行器按需启动。 |
| [v0.8.1](working/evaluation-center.md) | 历史报告分页、版本筛选、搜索和跨页基线。记忆 02 与知识库 24、32 支持一键离线回归和自动归档。 |
| [v0.8.0](working/evaluation-center.md) | 评测中心支持记忆、知识库和固定回归，提供逐题对照、复测清单与隔离结果导入。 |
| [v0.7.9](archive/0.7.9上下文相关性与回答可靠性.md) | 已发布并收尾。记忆误召回、项目应用、知识库引用与双组验收。 |
| [v0.7.8](archive/0.7.8上下文诊断.md) | 在运行中心排查上下文构成、记忆、引用、压缩和请求耗时。 |
| [v0.7.7](archive/0.7.7知识库检索与引用.md) | 知识库章节定位、跨文档补读、组合引用与无依据回答校验。 |
| [v0.7.6](archive/0.7.6发布与验收.md) | 记忆评测调度诊断、双组脱敏报告与版本对照、跨文档规则与例外引用。 |
| [v0.7.5](archive/0.7.5发布与验收.md) | [记忆更正、改述补证、条件复用与查询恢复](archive/0.7.5记忆可靠性调研.md)。生产双组复验已覆盖 11/12 题，语义组通过 11 题，基础组通过 2 题。[第 02 题补验](archive/0.7.9上下文相关性与回答可靠性.md#生产发布与补验)单列。 |
| [v0.7.4](working/w6-memory.md#v074-手动触发记忆评测) | 管理员可对测试账号触发一次记忆整理，独立配置空闲和冷却时间，查询处理状态与审计记录。 |
| [v0.7.3](working/w6-memory.md#p814-手动保存与自动整理) | 分开手动保存与自动整理，拒绝保存后继续回答并阻止该轮自动写入。加强输出限制提示，增加跨会话验收路径。 |
| [v0.7.2](archive/0.7.2实施与验收.md#p8-线上交付范围) | 改进定时问答选库、长文引用、Wiki 批注和列表加载。语义整理保持按工作区授权试用。[记忆实现、评测集与优化路径](working/记忆功能实现与评测优化.md) |
| [v0.7.1](https://github.com/jilinfeng/homebrew_agent_workshop/pull/66) | 左栏按项目分页浏览和新建会话，保留独立的最近会话列表。 |
| [v0.7.0](https://github.com/jilinfeng/homebrew_agent_workshop/pull/63) | W7 本地知识库、混合文档、原文引用与 Wiki。[开发与联验记录](archive/W7-开发与联验记录.md) · [评测基线](plan/W7-评测基线/README.md) |
| [v0.6.0](https://github.com/jilinfeng/homebrew_agent_workshop/pull/54) 至 v0.6.2 | W6 记忆管理、项目根目录和图片存储，后续改进能力中心与管理端分组。[记忆设计与评审](archive/W6-自动记忆设计评审.md) · [项目迁移](working/gitflow-and-deploy.md#从-v050-升级项目与聊天图片) |
| [v0.5.0](https://github.com/jilinfeng/homebrew_agent_workshop/releases/tag/v0.5.0) | W5 图片对话与工作区二进制文件上传。 |
| v0.4.x | [工作台 W1–W4](archive/0.4.0工作台分阶段实施计划.md)和[管理端 A1–A4](archive/0.4.0管理后台分阶段实施计划.md)首版已[签收](archive/0.4.0生产验收清单.md)。当时可选项目子目录，当前执行范围为项目根目录。 |
| v0.1–v0.3 及更早 | [P0–P5 历史记录](archive/分阶段执行清单.md)包括内核验证、个人版、多租户与沙箱。普通账号的成员管理和工作区切换属于旧版方案。 |

## 开发与验证

本地使用 Node.js 22.22.0 和 npm 10.9.4。运行 `npm ci --ignore-scripts --no-audit --no-fund` 安装依赖，`npm test` 跑单元测试，`npm run build:web` 检查生产构建。另见 [Worker 冒烟](working/p0-worker.md)、[工作台回归](working/p1-workbench.md#聊天中的人工确认)和[知识库联验](working/w7-knowledge.md#部署与验证)。

| 目录 | 职责 |
| --- | --- |
| [app](../app/) · [src/workbench](../src/workbench/) · [src/admin](../src/admin/) | 两端页面、HTTP 路由、身份与工作区访问、管理端服务。 |
| [src/orchestrator](../src/orchestrator/) · [src/agent-runtime](../src/agent-runtime/) · [src/automations](../src/automations/) · [src/notifications](../src/notifications/) | Worker、Pi 会话与模型、后台任务和通知投递。 |
| [src/capabilities](../src/capabilities/) · [src/knowledge](../src/knowledge/) · [parser](../parser/) · [memory-vectors](../memory-vectors/) | 技能、SkillHub、MCP、记忆、知识检索、隔离解析与可选向量服务。 |
| [src/database](../src/database/) · [src/config](../src/config/) · [src/usage](../src/usage/) · [src/resources](../src/resources/) | PostgreSQL 迁移、运行配置、计量与资源限制。 |
| [sandbox](../sandbox/) · [scripts](../scripts/) | 沙箱和宿主监督程序、冒烟测试与验收脚本。 |
