import { Timestamp } from "../components.jsx";

const segments = [
  ["systemTokens", "系统提示", "#254e91"], ["historyTokens", "历史消息", "#357b88"],
  ["userTokens", "当前输入", "#8a5cac"], ["memoryTokens", "记忆与指引", "#b26325"],
  ["definitionTokens", "工具定义", "#5064bd"], ["resultTokens", "工具结果", "#347455"],
  ["assistantTokens", "本轮续答", "#7b6874"],
];
const labels = {
  included:"已注入", budget:"窗口不足", limit:"数量或字节上限", irrelevant:"未达到相关性要求",
  filtered:"去重或过滤", excluded:"项目排除", unapproved:"模型未授权",
  disabled:"未开启或未授权", temporary:"临时会话", strict:"仅指定库，不读取记忆", timeout:"超时",
  override:"用户本轮覆盖", enabled:"已启用", recovery:"失败恢复，未注入记忆",
  permission:"记忆授权或版本变化，未复用", knowledge:"知识库隔离，未复用", continued:"允许复用",
  fresh:"新会话", resumed:"审批恢复", rate:"服务限流", authorization:"授权失败", network:"网络错误",
  aborted:"已中止", overflow:"上下文溢出", threshold:"达到压缩阈值", manual:"手动压缩",
  completed:"完成", failed:"失败", unknown:"结果未知", started:"进行中", prepared:"已准备", sent:"已发起",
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
      {t.outline && <details><summary>请求消息顺序（前 {t.outline.length} 条）</summary>
        <p>{[...t.outline].map(role => roles[role]).join(" → ")}</p></details>}
    </>}
    <p>模型窗口 {number(t.window)} · 输出上限 {number(t.outputLimit)} · 非缓存输入 {number(t.input)} / 缓存 {number(t.cached)} / 输出 {number(t.output)}</p>
    <p>历史 {labels[t.history] ?? "未记录"} · 历史消息 {number(t.historyMessages)} · 移除工具 {number(t.removedTools)}</p>
    {t.compression && <p>压缩 {labels[t.compression]} · {labels[t.compressionState]} · 压缩前 {number(t.beforeTokens)} Token · 压缩后约 {number(t.afterTokens)} Token
      · 消息净减少 {number(t.discardedMessages)} 条（用户减少 {number(t.reducedUsers)} · 助手减少 {number(t.reducedAnswers)} · 工具结果减少 {number(t.reducedTools)}） · 摘要 {number(t.summaryBytes)} 字节</p>}
    <p>记忆 {labels[t.memory] ?? "未记录"}{t.eligible != null &&
      <> · 可用 {t.eligible} → 去重及过滤 {t.visible} → 相关 {t.ranked} → 入选 {t.selected} → 注入 {number(t.included)}
        {t.selected > t.included && " · 上下文预算不足"}{t.ranked > t.selected && " · 数量或字节上限"}</>}</p>
    {t.notes?.length > 0 && <details><summary>记忆筛选明细（前 {t.notes.length} 条，编号前缀）</summary>
      {t.notes.map(([id, reason], i) => <p key={i}><code>{id}</code> · {labels[reason]}</p>)}
    </details>}
    {t.libraries != null && <p>知识库 {t.libraries} 个 · 候选文档 {t.candidates} · 证据 {t.evidence} 块（{number(t.evidenceBytes)} 字节） · 补读 {t.expansions} 次 · 超限跳过 {t.overBudget} · 来源失效 {t.stale}</p>}
  </>;
}

export function ContextTrace({ rows }) {
  let round = 0;
  const sources = rows[0]?.sources;
  return <section className="context-trace" aria-label="上下文诊断">
    <h2>上下文诊断</h2>
    <p className="admin-cell-note">按请求发起顺序展示历史记录。各部分按文本估算，图片单列，不含协议开销。计费以用量账本为准。</p>
    {!rows.some(row => row.trace) && <p>暂无历史上下文快照。不会用当前配置重建。</p>}
    {sources && <details><summary>运行证据与引用（文档编号前缀）</summary>
      {sources.documents.map((id,i) => <p key={i}>D{i+1} · {id} · {sources.blocks.some(b => b.doc === id) ? "已读取" : "未记录有效证据"}</p>)}
      {sources.blocks.map(b => <p key={b.id}>{b.id} · {b.doc} · {b.cited ? "已引用" : "未引用"}</p>)}
      {!sources.blocks.length && <p>暂无最终证据</p>}
    </details>}
    {rows.map(({ trace, metric, tool, model, state, outcome, at, charged, quality }, i) => {
      const request = metric === "model";
      if (request) round++;
      const title = request ? "请求 " + round + " · " + model : "工具 · " + (tool ?? "其他");
      return <details key={i} open={request && (round === 1 || Boolean(trace?.failure))}>
        <summary>{title}　<Timestamp date={new Date(at)}/>　{number(trace?.elapsed)} ms　{labels[outcome ?? state]}
          {trace?.failure && <strong> · {labels[trace.failure]}</strong>}</summary>
        {request && <p>账本 {number(charged)} Token · {quality === "reported" ? "服务商上报" : quality === "estimated" ? "估算" : "未确认"} · {labels[trace?.stage] ?? "无请求快照"}</p>}
        {request && trace && <Breakdown t={trace}/>}
        {!request && <p>{trace ? "已记录工具调用，不保留参数和返回正文。" : "暂无工具耗时记录。"}</p>}
      </details>;
    })}
  </section>;
}
