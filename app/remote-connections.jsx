"use client";

import { useEffect, useState } from "react";

const base = "/api/capabilities/mcp";

export default function RemoteConnections({ api, copy, onUse, locale }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const zh = locale === "zh-CN";
  const failed = zh ? "操作失败，请检查公网 HTTPS 地址、凭据和工具列表。" : "Check public HTTPS URL, credentials and tools.";
  useEffect(() => {
    const controller = new AbortController();
    api(base, { signal: controller.signal }).then(setRows, () => {
      if (!controller.signal.aborted) setStatus(failed);
    });
    return () => controller.abort();
  }, [api, failed]);

  async function update(path, data = {}, form) {
    setBusy(true);
    setStatus(copy.testing);
    try {
      const result = await api(base + path, { data });
      form?.reset();
      setRows(await api(base));
      setStatus(result.tools ? copy.connected + " · " + result.tools.join(", ") : "");
    } catch (error) {
      setStatus(error.message === "connectionExists" ? (zh ? "连接名已存在。" : "Name already exists.") : failed);
    } finally { setBusy(false); }
  }

  return <section className="connector-surface remote-mcp">
    <h2>{zh ? "通用 MCP" : "Remote MCP"}</h2>
    <p>{zh ? "在聊天中输入 @连接名 和任务。每次调用外部工具都需确认，参数会发送到对应服务。" :
      "Mention @name in chat. Each external tool call requires approval and sends its arguments to the service."}</p>
    {rows.map(row => <article key={row.name}>
      <strong>@{row.name} · {row.enabled ? copy.enabled : copy.disabled}</strong>
      <p>{row.endpoint} {row.hasCredential && " · Bearer"}</p>
      <small>{row.tools.join(", ")}</small>
      <div className="connector-actions">
        {row.enabled && <>
          <button type="button" className="automation-button" disabled={busy || !onUse} onClick={() => onUse("@" + row.name + " ")}>{copy.useInChat}</button>
          <button type="button" className="automation-button" disabled={busy} onClick={() => update("/" + row.name + "/check")}>{copy.checkConnection}</button>
        </>}
        <button type="button" className="automation-button" disabled={busy}
          onClick={() => update("/" + row.name + (row.enabled ? "/disable" : "/enable"))}>{row.enabled ? copy.disable : copy.enable}</button>
        <button type="button" className="automation-button" disabled={busy} onClick={() => {
          if (window.confirm((zh ? "删除连接及凭据 " : "Delete connection and credentials for ") + row.name + "?")) void update("/" + row.name + "/delete");
        }}>{zh ? "删除" : "Delete"}</button>
      </div>
    </article>)}
    <details>
      <summary>{zh ? "添加 MCP 连接" : "Add MCP connection"}</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = Object.fromEntries(new FormData(form));
        if (!data.credential) delete data.credential;
        void update("", data, form);
      }}>
        <label>{zh ? "连接名（小写字母开头）" : "Name (start with a lowercase letter)"}<input required name="name" pattern="[a-z][a-z0-9\-]{0,31}" placeholder="reports" /></label>
        <label>Streamable HTTP<input type="url" required name="endpoint" placeholder="https://example.org/mcp" /></label>
        <label>Bearer Token {zh ? "（可选）" : "(optional)"}<input name="credential" type="password" autoComplete="new-password" /></label>
        <small>{zh ? "仅连接可信公网服务。测试会发送凭据并读取工具名称，保存时固定工具清单。变更地址、凭据或工具需删除后重新添加。" :
          "Use trusted public services only. Testing sends the token and pins discovered tool names. Recreate to change URL, token or tools."}</small>
        <button className="automation-primary" disabled={busy}>{zh ? "测试并保存" : "Test and save"}</button>
      </form>
    </details>
    <p role="status">{status}</p>
  </section>;
}
