# Gitflow 与 Compose 发布

| 分支 | 起点 | 合入目标 |
| --- | --- | --- |
| `feature/<名称>`、`codex/<名称>` | `develop` | `develop` |
| `release/<版本>` | `develop` | `main` 和 `develop` |
| `hotfix/<版本>` | `main` | `main` 和 `develop` |

`main` 保存发布提交，`develop` 保存当前集成状态。功能和发布均经 PR 验证合并。首个人版为 `v0.1.0`，包括聊天与文件交付、定时简报、Skill、Context7、记忆和经过沙箱预检的登记脚本。账户由管理员创建。

[v0.7.6 放行复核](../archive/0.7.6发布与验收.md)涵盖记忆调度、报告对照和知识库验证。[v0.7.5 发布与验收](../archive/0.7.5发布与验收.md)记录了标签、备份恢复演练、生产冒烟与记忆专项复验。

## 发布镜像与部署

1. 从 `develop` 建发布分支，在 x86 目标机用隔离 Compose 项目验收。经 PR 合入 `main` 后，在实际合并提交打 `vX.Y.Z` 标签，再将发布变更同步到 `develop`。
2. 在现有生产主机上将发布标签的源码检出到独立版本目录，核对 `git rev-parse HEAD` 与标签对应的提交一致。使用该源码在主机上构建镜像，沿用现有 Compose 实例。[镜像工作流](../../.github/workflows/release.yml)另行构建和归档五个镜像。
3. 部署机使用独立的 `production.env`，文件权限设为 `0600`。配置 PostgreSQL 密码、登录密钥、凭据加密密钥、`WORKBENCH_RELEASE_IMAGE` 和 `WORKBENCH_RELEASE_TAG`。局域网服务把 `WORKBENCH_BIND_HOST` 设为主机 LAN IP，`BETTER_AUTH_URL` 设为客户端使用的完整 HTTP 地址和端口。Nginx 是唯一绑定该地址的服务。需要同时从另一条私有网络访问时，增加 `-f compose.additional-interface.yaml`，并为该地址分别配置 `WORKBENCH_ADDITIONAL_BIND_HOST` 和 `WORKBENCH_ADDITIONAL_ORIGIN`。平台默认模型与可用模型由管理端配置。
4. 在验证过的 x86 主机上，使用下方构建的 `-sandbox` 镜像和 `sandbox/supervisor.py` 运行预检，然后启动宿主监督程序。用 `--setenv=P3_RUNNER_IMAGE=…` 给 systemd 单元传入版本化镜像名。启用聊天沙箱或登记脚本时在下方 Compose 命令中增加 `-f compose.sandbox.yaml` 并设置 `P3_SANDBOX_HOST_SPOOL`。 [脚本环境与预检](p3-capabilities.md)

在干净的标签源码目录执行构建。将镜像前缀和版本设为与 `production.env` 中 `WORKBENCH_RELEASE_IMAGE` 和 `WORKBENCH_RELEASE_TAG` 一致的值。镜像名称和构建目标对应 [Compose 发布配置](../../compose.release.yaml) 与 [Dockerfile](../../Dockerfile)。

```sh
prefix="${WORKBENCH_RELEASE_IMAGE:?请先导出实例镜像前缀}"
version="${WORKBENCH_RELEASE_TAG:?请先导出发布标签}"
docker build --target web -t "$prefix-web:$version" .
docker build --target workbench-worker -t "$prefix-workbench:$version" .
docker build --target pi-worker -t "$prefix-worker:$version" .
docker build -t "$prefix-parser:$version" parser
docker build -t "$prefix-sandbox:$version" sandbox
```

使用现有项目名、环境文件路径和实例启用的 Compose 配置文件。升级时先在旧版本完成[停写、备份与校验](#备份恢复与回滚)，保持停写直至迁移结束。确认每步成功后再继续。

```sh
workbench() {
  docker compose --env-file ../../production.env -p homebrew-agent-workshop \
    -f compose.yaml -f compose.artifacts.yaml -f compose.release.yaml \
    --profile web "$@"
}

workbench up -d --wait postgres
workbench run --rm --no-deps migrate migrate
workbench up -d --no-build
```

环境文件需要设置不同于 `POSTGRES_PASSWORD` 且彼此独立的 `WORKBENCH_WEB_DB_PASSWORD` 和 `WORKBENCH_WORKER_DB_PASSWORD`。迁移服务创建和更新这两个受限 PostgreSQL 登录角色。

从包含成员管理的旧版本切换到个人工作区版本时，先备份旧实例。使用新的 PostgreSQL 数据库和空的工作区、产物卷启动，再创建账号、登录并导入模型凭据。切换旧入口前完成验证，回滚时使用旧版本和切换前的备份。 [模型凭据导入](p1-workbench.md#模型和文件)

升级时先停止 Web 和 Worker，再执行迁移。确认迁移退出码为 0 后启动服务，并验证登录、聊天、产物下载和定时任务。启用知识库时补验[搜索、引用与定时问答](w7-knowledge.md#部署与验证)。反向代理容器在 Web 重建后重启，以重新解析 Web 服务地址。账号创建使用 `workbench run --rm --no-deps -T migrate create-account <邮箱>`，从标准输入传入密码。

### 从 v0.5.0 升级项目与聊天图片

升级前检查限定在子目录的任务，记录原路径。让这些任务已排队、运行中或待审批的运行先结束或取消，否则 `project-root.sql` 会阻止迁移。迁移会暂停原来限定子目录的活跃一次性和周期任务，保留旧回复解析文件链接所需的路径。升级后核对任务指令中的相对路径并确认允许访问整个项目，再恢复调度。手动运行、继续旧会话也使用项目根目录。需要隔离文件时请拆分项目。

确保迁移容器与 Web、Worker 挂载同一个工作区卷，且迁移用户可写。停写后先完成三份备份和校验。按原图合计大小的两倍预留工作区空间，另为 PostgreSQL 表整理留出临时空间。执行常规 `migrate`，程序按历史运行时间和项目归属导出原图，校验文件内容并更新引用，再删除 `p1_chat_images.bytes` 列并整理旧表。项目图片保存到项目根目录下的 `uploads/YYYY-MM-DD/`。Git 项目保留会话草稿边界。

迁移中断后先检查磁盘和挂载，保持停写再重跑。已导出的相同文件会复用。存量导入会保留旧附件，超出配额的工作区不能继续新增文件。核对迁移前后附件条数和总字节数，抽查普通会话与项目会话的原图、缩略图及文件树。备份与恢复必须配套使用同一时点的数据库和卷。回退到依赖旧二进制列的版本时，必须从升级前的完整备份恢复到独立实例。

### 开通 A1 管理端

迁移成功后，用部署命令创建独立的管理员账号。密码至少 12 个字符，从标准输入传递。以下示例使用 zsh，`workbench` 沿用上面的发布配置。使用本地 Compose 时，直接使用 `docker compose --profile web`。

```sh
read -rs 'admin_password?管理员密码：'
printf '%s\n' "$admin_password" | workbench run --rm --no-deps -T migrate create-admin ops@example.test
unset admin_password
```

从 PC 浏览器打开部署入口下的 `/admin`，用管理员邮箱登录。管理员账号没有个人工作区。在「工作区管理」按普通账号邮箱或工作区 ID 查找，点击「运行记录」查看聊天与自动化运行的状态、诊断摘要及关联标识。会话原文、工具参数及输出、文件和凭据继续由所属账号在工作台访问。

对尚未被 Worker 领取的排队聊天，点击「取消排队」并提交原因。工作台随即显示已取消。平台审计可按工作区或运行 ID 查询这次操作及其原因。发布验收使用测试账号和测试运行，先核对普通账号的后台访问受限，再从管理端取消排队聊天并检查审计。

### 发布 A2 模型与能力配置

在 PC 管理端的「平台设置 → 模型与能力」设置平台策略。管理单个账号时，从「工作区管理」点击目标账号的「模型与能力」。可在同一工作区内切换运行记录、模型与能力、用量与预算、资源配额和审计记录。点击「切换工作区」选择另一账号后会打开相同栏目。

模型与能力分为「模型」「Skill」「MCP」「工具与审批」「通知」页签。每个工作区继承平台默认值，可选用平台允许的模型、停用能力、固定已导入的 Skill 版本及收紧审批。切换页签时保留同一份草稿，点击「预览差异」可以一起检查并发布。若其他管理员先发布，请刷新后重新预览。可从「版本记录」选择历史配置，回滚会复制该配置并发布一个新版本。

在工作区的「模型」「MCP」和「通知」页签展开对应条目的「管理凭据」进行绑定或测试。迁移会保留现有模型及 Context7 凭据，并赋予版本 ID。飞书和 Telegram 的连接测试都会向配置的目标发送一条测试消息。飞书支持自定义机器人 Webhook 及可选签名密钥。[Telegram](p1-workbench.md#telegram-通知) 默认关闭，先执行迁移并更新 Web 和 Worker，确认旧进程退出后再启用。Telegram 的请求路径含 Token，出口代理和跟踪工具不得记录完整 URL。模型凭据未配置时，工作台显示对应模型未配置。对于允许无鉴权访问的 Qwen 端点，可给需要使用它的工作区绑定 `local`。凭据轮换、启停和撤销均创建新凭据版本，配置回滚沿用当前凭据状态。 [飞书自定义机器人](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN)

运行详情可追溯实际使用的平台配置、工作区覆盖、Skill 和凭据版本。模型和连接器在调用前复核当前状态。工具停用会作废尚未开始的批准，之后重新启用也需发起新的运行或确认。已开始的运行若绑定的模型凭据发生变更，后续模型调用将被阻止，重新运行会使用当前凭据。

### A3 用量账本与预算

PC 管理端的「平台设置 → 用量与默认预算」按工作区、月份、运行、模型和运行类型查询模型与工具调用。平台默认预算适用于各工作区，管理员可为工作区按指标覆盖。留空时计量，工作区留空继承平台值，填 `0` 可禁用相应调用。保存需要填写变更原因并生成审计记录。

账本的自然月时区默认是 `Asia/Shanghai`。不同部署可在首次应用账本迁移前设置 `WORKBENCH_BUDGET_TIMEZONE`。一笔调用计入预留时所属月份。实际用量回报后据实结算，缺少回报的成功请求显示估算。已开始但结果不明的调用显示未知，按原预留占用预算。尚未开始的预留在取消、失败或 Worker 恢复时释放。

聊天、定时任务、评测、记忆整理和知识库 Wiki 可在同一账本按运行类型筛选。委托聊天 Worker 执行的定时任务只记在父任务运行下。审批等待期间尚未执行的工具调用不占预算，批准后按当时的额度重新预留。预算触顶时保留已有回复与已生成并待发布的完整产物。管理员可同时查询调用计量、预算预留和触顶原因。

### A3 资源配额

- 执行数据库迁移，并随同 Web 和 Worker 更新宿主监督程序及其沙箱 Compose 文件。用独立管理员账号在 PC 打开 `/admin/resources`，可查看全局排队和并发用量。选定工作区后可修改覆盖值，填写原因后保存，变更进入平台审计。
- 默认每个工作区并发 1、等待 2，全局并发 2。全局队列上限默认留空。聊天执行时长 300 秒，沙箱默认 1 核、512 MiB、128 个进程及线程，单条 Bash 30 秒。定时任务保持 140 秒、1 核、256 MiB 和 64 个进程及线程，登记脚本的单次时限仍生效。人工审批和等待并发期间不计执行时长。批准后按最新配额重新准入。
- 存储上限默认留空，按工作区文件、项目工作文件、历史图片原件、记忆、知识库原件及已发布产物等文件字节计量。知识库索引、页图和批注另计逻辑大小，详见[存储核算](../../src/resources/storage.js)。Git 元数据、会话日志和沙箱临时输出使用各自的存储机制。超出上限时，已存在的文件和产物可以读取及下载，缩小文件和等长覆盖仍可进行。项目沙箱先在独立副本执行写入，再在配额内替换项目目录。
- 用 `npm run build:web` 和 `bash scripts/verify-workbench.sh` 验证 HTTP、两套 Worker 准入和数据库规则。在符合下节要求的 Linux x86_64 测试宿主上构建沙箱镜像，设置 `P3_RUNNER_IMAGE` 和 `P5_TEST_REAL_SANDBOX=1` 后执行同一验收脚本，检查容器 CPU、内存、进程数限制及项目写入拦截。
- 延迟自动化任务等待资源时不扣减重试次数。处理异常后分别等待至少 2、4、8 秒，第四次失败进入终态。发布失败保留交付内容，排除故障后可在运行中心补交。取消请求不受退避时间限制。
- 解析服务的内存上限为 1536 MiB，进程与线程总数上限为 96。解析子进程另设 1200 MiB 地址空间上限。DOCX 和 PPTX 仅接受存储或 Deflate 压缩的条目，按流校验所有条目，共享 96 MiB 解压预算。

### A4 运行中心和日志告警

- 使用独立管理员账号打开 PC 管理端的「概览」「运行中心」和「评测」。运行时间线关联脱敏审批、配置版本、用量记录、产物 ID、通知结果和运维审计。连接器停用沿用对应工作区的「模型与能力」配置。
- Web 部署同时启动 `monitor` 服务。用 `workbench logs -f monitor` 查看 JSON 告警。Worker 心跳超过 60 秒、最老可执行任务排队达到 5 分钟，或同一工作区的连接器在 10 分钟内连续失败 3 次时记录告警。日志区分首次触发、持续提醒和恢复，包含可定位的运行或工作区。
- 运维暂停只作用于所选任务的自动调度。恢复周期任务时从当前时间继续调度。单次任务在暂停期间错过触发时记为跳过。运行中的取消由 Worker 执行，外部写入结果不明时可在运行详情记录人工核对结论。存储恢复后可按原产物 ID 补交，已确认进入终态且仍持有沙箱槽位的运行可请求回收。
- 隔离环境运行 `WORKBENCH_EVALUATION_REPORT=/absolute/path/a4-report.json bash scripts/verify-workbench.sh` 生成固定回归报告。Linux 沙箱验收加上 `P5_TEST_REAL_SANDBOX=1` 和本地沙箱镜像。报告区分模拟与 Linux 沙箱，记录通过、失败、跳过及已定位的隔离运行 ID。将报告挂载到迁移服务，执行 `node src/admin/evidence.js evaluation /evidence/a4-report.json` 后可在「评测」查看。真实模型发布验收使用隔离测试工作区和专用测试凭据。
- 最近备份校验从 `node src/admin/evidence.js backup /evidence/backup` 导入。命令校验清单中的数据库文件和两个卷归档。恢复演练完成后，用 `node src/admin/evidence.js restore /evidence/restore.json` 记录验收结果。JSON 包含前一步输出的 `backupId`，以及数据库、工作区文件、产物和双账号隔离均已检查的 `database`、`workspaceFiles`、`artifacts`、`accountIsolation` 布尔值。这三个导入命令使用部署迁移账号。

### 聊天沙箱宿主配置

- Linux x86_64 宿主机继续使用 UID 1000 的 systemd 用户服务、cgroup v2 和 Bubblewrap AppArmor 规则。安装 `fuse2fs`，确认 `mke2fs`、`fusermount3` 和 `/dev/fuse` 可用，在 `/etc/fuse.conf` 启用 `user_allow_other`。每轮聊天默认共享 128 MiB、4,096 inode 的独立临时文件系统。发布前按[沙箱验收记录](sandbox.md)检查镜像、配额和宿主机余量。
- 项目 `/work` 始终使用独立的 ext2 镜像，最多发布 25,000 个目录项。工作区未设置存储上限时，允许在原大小基础上增加 1 GiB，镜像额外预留目录、数据块和文件系统开销。每次发布将目录权限收紧为 `0700`，普通文件为 `0600`，原本所有者可执行的文件为 `0700`。
- 升级时一并更新宿主监督程序、Worker 和沙箱镜像。镜像构建阶段为目标架构生成内层 seccomp 过滤器，容器直接启动 Bubblewrap 以匹配宿主 AppArmor 规则，完成命名空间初始化后由只读启动器加载过滤器，再执行 Node。运行 `python3 sandbox/supervisor.py --verify` 检查隔离和子进程启动。项目写入取消通过独立的 `.cancel` 文件通知，Worker 在收到放弃发布或已提交的确认前保留存储锁。监督程序无响应时仍以请求期限兜底，Bash 按配置的超时加 10 秒，其他操作最多 25 秒。
- 给宿主监督程序设置 `P3_RUNNER_IMAGE` 为本次发布的沙箱镜像，`P5_WORKSPACE_HOST_ROOT` 为此次部署实际挂载的 `workspace-data` 卷在 Docker 主机上的路径，`P5_ARTIFACT_STAGING_DIR` 为与 `spool/` 同级、由监督账号持有的 `0700` 暂存目录。命名卷路径用 `docker volume inspect` 获取。
- 有多个 systemd drop-in 时，核对最终生效的镜像和卷路径。重载并启动用户服务后，确认 `spool/ready.json` 的心跳持续更新且包含本次发布对应的聊天协议版本（沙箱加强要求 `chatProtocol=7`，主管进程、Worker 和镜像需同步更新，登记脚本协议为 `protocol=3`）。开通原入口前，通过本机私有入口验证登录、真实模型聊天、项目文件逐层浏览和预览、产物下载和一次性登记脚本。 [P5 复验与生产记录](../archive/分阶段执行清单.md#v030-生产发布)

## 备份、恢复与回滚

升级前记录正在运行的镜像 ID 和发布标签。停止 Web 和 Worker，保持 PostgreSQL 运行，在同一个停写窗口备份数据库、工作区和产物。数据库用 `pg_dump -Fc`，工作区卷覆盖会话 JSONL、上传文件及旧报告文件，产物卷保存已发布的文件。将 `backup` 设为本次备份专用的新目录绝对路径。沿用旧实例的 `workbench` 函数，并核对项目名和卷名。任一命令失败时停止升级，保留已有备份。

```sh
umask 077
mkdir -p "${backup:?请先设置备份目录}"
workbench stop web worker monitor
workbench exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' \
  > "$backup/postgres.dump"
project=homebrew-agent-workshop
for volume in workspace-data artifact-data; do
  docker run --rm --user 0:0 --entrypoint tar \
    -v "${project}_${volume}:/data:ro" node:22.22.0-bookworm-slim \
    -C /data -czf - . > "$backup/$volume.tar.gz"
done
(cd "$backup" && sha256sum postgres.dump workspace-data.tar.gz artifact-data.tar.gz > SHA256SUMS)
(cd "$backup" && sha256sum -c SHA256SUMS)
workbench exec -T postgres pg_restore --list < "$backup/postgres.dump" > /dev/null
tar -tzf "$backup/workspace-data.tar.gz" > /dev/null
tar -tzf "$backup/artifact-data.tar.gz" > /dev/null
```

核对三份备份均成功生成且校验通过。升级时保持停写并回到[部署步骤](#发布镜像与部署)。仅做日常备份时，使用原版本执行 `workbench start worker web monitor` 和 `workbench restart nginx` 恢复服务。

恢复演练使用独立 Compose 项目、新数据库和新数据卷。恢复含 P5 的数据库备份时，在目标集群用对应版本运行 `workbench run --rm --no-deps migrate configure-roles`，为备份中的授权记录预建角色。保留 `pg_restore` 的权限恢复。核对备份校验值，通过 `pg_restore --exit-on-error --no-owner` 导入空数据库，再将两个压缩包分别解到对应空卷，保留其中原有的数字 UID 和 GID。启动指定版本，实际打开旧会话并下载工作区文件和产物，确认记录与文件配对。

应用回滚优先切回上一个兼容的数据版本和已记录的镜像。如果旧应用不能使用已迁移的数据库，在独立卷中恢复同一时间点的三个备份，复验后再切换入口。保留当前卷和切换前的安全快照，便于重新上线。首次发布没有历史标签时，可以停止新入口并保留卷，必要时再从验证过的备份重建。

## v0.1.0 发布验收

2026 年 12 月 10 日，按提交 385eee6 在 x86 Linux 主机部署 v0.1.0。GHCR 四个镜像的摘要与生产加载结果已核对。镜像摘要、镜像 ID 和提交记录见 [GitHub Release](https://github.com/jilinfeng/homebrew_agent_workshop/releases/tag/v0.1.0)。 [GitHub Actions 镜像构建](https://github.com/jilinfeng/homebrew_agent_workshop/actions/runs/48535647851)

- 升级演练从旧库迁移简报。将 PostgreSQL、工作区和产物卷的备份导入独立 Compose 项目，核对原下载地址、会话及 JSONL、工作区文件和产物校验值。
- 生产入口使用两个私网地址的 HTTP，均已验证登录。通过 iPhone WebKit 配置独立登录，打开 HTML 预览并验证下载内容。
- 实际 DeepSeek 和 GLM 对话分别完成 Search、Fetch 和 HTML 交付，工具日志记录了 7 和 4 次有正文的读取。两份简报均包含 XAU/USD、Au99.99 行情口径和来源地址。沙箱预检后，登记脚本从生产任务入口发布 Markdown，退出码为 0。
- 完成首份生产快照并校验 PostgreSQL、工作区及产物卷。服务重启后继续提供登录和下载。

### v0.7.8 上下文诊断检查

恢复演练和生产迁移后分别确认 `context-trace.sql` 已登记。隔离环境打开管理端运行详情，检查「上下文诊断」。生产冒烟仅对本次专用工作区统计已完成模型请求，核对每次请求均有消息计数、发起状态和耗时，并验证服务商用量回执。无需导出正文。回退到 v0.7.7 时保留可空字段和历史记录。
