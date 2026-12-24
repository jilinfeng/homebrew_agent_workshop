import { Timestamp, url } from "../components.jsx";
import { segments, summarizeContext } from "../../../src/admin/context-summary.js";

const labels = {
  applied:"已补入", no_signal:"无延续信号", topic_shift:"已换题", missing_agreement:"未找到约定", none:"未补入",
  included:"已注入", budget:"窗口不足", limit:"数量或预算上限", irrelevant:"未达到相关性要求",
  filtered:"去重或过滤", excluded:"项目排除", omitted:"明确排除或已替代",
  impersonal:"通用问题跳过", ambiguous:"对象歧义", unapproved:"模型未授权",
  disabled:"未开启或未授权", temporary:"临时会话", strict:"仅指定库，不读取记忆", timeout:"超时",
  override:"用户本轮覆盖", partial_override:"本轮局部覆盖", enabled:"已启用", recovery:"失败恢复，未注入记忆",
  permission:"记忆授权或版本变化，未复用", knowledge:"知识库隔离，未复用", continued:"允许复用",
  fresh:"新会话", resumed:"审批恢复", rate:"服务限流", authorization:"授权失败", network:"网络错误",
  aborted:"已中止", overflow:"上下文溢出", threshold:"达到压缩阈值", manual:"手动压缩",
  completed:"完成", failed:"失败", unknown:"结果未知", started:"终态未记录", prepared:"已准备", sent:"已发起",
  released:"已释放", reserved:"已预留", denied:"预算或策略拒绝", settled:"已结算", tool:"工具",
};
const roles = { S:"系统", U:"用户", A:"助手", T:"工具", X:"其他" };
const number = value => value == null ? "—" : value.toLocaleString("zh-CN");

function Breakdown({ t }) {
  const total = segments.reduce((sum, [key]) => sum + t[key], 0);
  return <>
    {t.messages != null && <>
      <div className="context-bar" aria-hidden="true">{segments.map(([key,,color]) =>
        <span key={key} style={{ background: color, flexGrow: t[key] }} />)}</div>
      <div className="context-values">{segments.map(([key,label,color]) =>
        <span key={key}><i style={{background:color}}/>{label} {number(t[key])}</span>)}</div>
      <p>估算 {number(total)} Token · 消息 {t.messages} 条 · 工具 {t.tools} 个 · 图片 {t.images} 张</p>
      {t.kbResultTokens != null && t.memoryResultTokens != null && t.resultTokens > 0 &&
        <p>工具结果中，知识库约 {number(t.kbResultTokens)} · 记忆约 {number(t.memoryResultTokens)} · 其他或未识别约 {number(t.resultTokens-t.kbResultTokens-t.memoryResultTokens)} Token。已计入上方合计。</p>}
      {t.outline && <details><summary>请求消息顺序（前 {t.outline.length} 条）</summary>
        <p>{[...t.outline].map(role => roles[role]).join(" → ")}</p></details>}
    </>}
    <p>模型窗口 {number(t.window)} · 输出上限 {number(t.outputLimit)} · 非缓存输入 {number(t.input)} / 缓存 {number(t.cached)} / 输出 {number(t.output)}</p>
    <p>历史 {labels[t.history] ?? "未记录"} · 历史消息 {number(t.historyMessages)} · 移除工具 {number(t.removedTools)}</p>
    <p>记忆 {labels[t.memory] ?? "未记录"}{t.eligible != null &&
      <> · 可用 {t.eligible} → 去重及过滤 {t.visible} → 相关 {t.ranked} → 入选 {t.selected} → 注入 {number(t.included)}
        {t.selected > t.included && " · 上下文预算不足"}{t.ranked > t.selected && " · 数量或预算上限"}</>}</p>
    {t.followup && <p>追问 {labels[t.followup]} · 预算跳过 {number(t.budgetTruncated)} 条</p>}
    {t.notes?.length > 0 && <details><summary>记忆筛选明细（前 {t.notes.length} 条，编号前缀）</summary>
      {t.notes.map(([id, reason], i) => <p key={i}><code>{id}</code> · {labels[reason]}</p>)}
    </details>}
    {t.libraries != null && <p>知识库 {t.libraries} 个 · 候选文档 {t.candidates} · 证据 {t.evidence} 块（{number(t.evidenceBytes)} 字节） · 补读 {t.expansions} 次 · 超限跳过 {t.overBudget} · 来源失效 {t.stale}</p>}
  </>;
}

const change = n => n > 0 ? "+" + number(n) : number(n);

function Overview({ stats: s }) {
  if (!s.requests) return <p>本次运行没有模型账本记录。</p>;
  const sent = s.reported + s.estimated + s.unknown;
  return <div className="context-overview">
    <div><b>模型请求 {s.requests}</b><p>对话 {s.dialogs} · 摘要 {s.summaries} · 未分类 {s.unclassified}</p></div>
    <div><b>账本 {number(s.charged)} Token</b><p>其中摘要 {number(s.summaryTokens)} · 待结算 {s.pending}</p></div>
    <div><b>已确认压缩完成 {s.completed} 次</b><p>已发起快照中上报 {sent ? s.reported + "/" + sent : "—"} · 估算 {s.estimated} · 未确认 {s.unknown}</p></div>
    {s.reads > 0 && <div><b>成功读取 {s.reads} 次</b><p>其中已标记相同参数复读 {s.repeats} 次，仅检测知识库和记忆读取。</p></div>}
    <nav aria-label="定位上下文请求">
      {s.peak && <a href={"#"+s.peak.anchor}>对话输入峰值 {number(s.peak.value)}</a>}
      {s.tools && <a href={"#"+s.tools.anchor}>最大工具结果约 {number(s.tools.value)}</a>}
      {s.failure && <a href={"#"+s.failure}>首次失败</a>}
    </nav>
  </div>;
}

function Compression({ entry, workspace }) {
  const { trace: t, next, nextDiff: diff } = entry;
  if (!t?.compressionState) return null;
  return <aside className="context-event">
    <b>{!t.compressionAt ? "旧版压缩记录" : t.compressionAt === "before" ? "请求前压缩" : "请求后压缩"}
      {" · "}{labels[t.compression]} · {labels[t.compressionState]}</b>
    {t.compressionMs != null && <> · {number(t.compressionMs)} ms</>}
    {t.compressionIncomplete && <p><strong>多个压缩事件共用一条记录，仅显示首次事件。</strong></p>}
    {entry.groupSize && <> · 摘要请求 {entry.groupSize} 次</>}
    {t.compressionState === "completed" && <>
      <p>SDK 压缩前 {number(t.beforeTokens)} → 压缩后约 {number(t.afterTokens)} Token · 摘要 {number(t.summaryBytes)} 字节</p>
      <p>消息净减少 {number(t.discardedMessages)} 条（用户 {number(t.reducedUsers)} · 助手 {number(t.reducedAnswers)} · 工具结果 {number(t.reducedTools)}）</p>
      {next && <p><a href={url("/admin/runs",{workspace,kind:"chat",run:next.id})}>查看同会话下一轮</a>
        {" · "}{labels[next.history] ?? "历史未记录"}
        {next.messages != null && <> · 消息 {number(next.messages)} 条</>}
        {diff ? <> · 相比请求 {diff.from}，消息 {change(diff.messages)} · 上报输入 {change(diff.input)} Token</> : " · 无法直接比较"}</p>}
      {entry.trailing && !next && <p>暂无可用后续记录</p>}
    </>}
  </aside>;
}

export function ContextTrace({ rows, workspace }) {
  const { stats, entries } = summarizeContext(rows);
  const sources = rows[0]?.sources;
  return <section className="context-trace" aria-label="上下文诊断">
    <h2>上下文诊断</h2>
    <p className="admin-cell-note">按请求发起顺序展示历史记录。各部分按文本估算，图片单列，不含协议开销。计费以用量账本为准。</p>
    <Overview stats={stats}/>
    {stats.completed > 0 && <p className="admin-cell-note">压缩耗时包含摘要请求，账本已计入其用量。下一轮可能含新输入，差值不能直接当作节省量。</p>}
    {stats.unclassified > 0 && <p>部分请求缺少用途记录，未参与分类、压缩计数和峰值比较。</p>}
    {!rows.some(row => row.trace) && <p>暂无历史上下文快照。不会用当前配置重建。</p>}
    {sources && <details><summary>运行证据与引用（文档编号前缀）</summary>
      {sources.documents.map((id,i) => <p key={i}>D{i+1} · {id} · {sources.blocks.some(b => b.doc === id) ? "已读取" : "未记录有效证据"}</p>)}
      {sources.blocks.map(b => <p key={b.id}>{b.id} · {b.doc} · {b.cited ? "已引用" : "未引用"}</p>)}
      {!sources.blocks.length && <p>暂无最终证据</p>}
    </details>}
    {entries.map(entry => {
      const { trace, metric, tool, model, state, outcome, at, charged, quality, diff, round } = entry;
      const request = metric === "model";
      const phase = trace?.phase === "dialog" ? "对话" : trace?.phase === "summary" ? "压缩摘要" : "用途未知";
      const title = request ? "请求 " + round + " · " + phase + " · " + model : "工具 · " + (tool ?? "其他");
      return <div key={entry.anchor} id={entry.anchor} className="context-operation">
        {trace?.compressionAt === "before" && <Compression entry={entry} workspace={workspace}/>}
        <details open={Boolean(trace?.failure) || (request && round === 1)}>
        <summary>{title}　<Timestamp date={new Date(at)}/>　{number(trace?.elapsed)} ms　{labels[outcome ?? state]}
          {trace?.failure && <strong> · {labels[trace.failure]}</strong>}</summary>
        {request && <p>账本 {number(charged)} Token · {quality === "reported" ? "服务商上报" : quality === "estimated" ? "估算" : "未确认"} · {labels[trace?.stage] ?? "无请求快照"}</p>}
        {diff === null && <p>模型、历史复用状态或快照不一致，无法直接比较。</p>}
        {diff && <div className="context-diff">
          <b>对比请求 {diff.from} · 消息 {change(diff.messages)} · 上报输入 {change(diff.input)} Token</b>
          <p>期间成功读取 {diff.reads} 次 · 工具结果变化约 {change(diff.results)} Token</p>
          <p>分项估算变化　{diff.parts.map(([label,n]) => label + " " + change(n)).join("　")}</p>
        </div>}
        {request && trace && <Breakdown t={trace}/>}
        {!request && trace?.repeatRead === 1 && <p>相同参数再次读取，可能需要复核。此提示不代表结果相同。</p>}
        {!request && <p>{trace ? "已记录工具调用，不保留参数和返回正文。" : "暂无工具耗时记录。"}</p>}
        </details>
        {trace?.compressionAt !== "before" && <Compression entry={entry} workspace={workspace}/>}
      </div>;
    })}
  </section>;
}
