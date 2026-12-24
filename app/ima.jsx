"use client";

import { useEffect, useState } from "react";

const base = "/api/knowledge/ima/";
export function imaMessage(code, t) {
  const messages = {
    imaDisabled: ["管理员尚未开启 ima。", "ima is disabled."],
    imaStale: ["授权或模型已变化，请重新选择。", "Access or model changed. Select again."],
    imaUpstream: ["ima 服务异常，请稍后重试。", "ima server error. Try later."],
    imaHttpDenied: ["ima 请求被拒绝，请稍后重试或检查授权。", "ima request refused. Retry or check access."],
    imaInvalidResponse: ["ima 响应不完整。", "Incomplete ima response."],
    imaLimited: ["ima 已限流，请稍后重试。", "ima rate limit reached."],
    imaTimeout: ["ima 查询超时。", "ima request timed out."],
    imaIncomplete: ["未能完整核对所选目录。", "Could not verify the full folder scope."],
    imaRestricted: ["找到了文件，ima 未开放原文。", "Original unavailable."],
    imaDenied: ["请检查 ima 凭据和访问权限。", "Check credentials and permissions."],
    imaTitles: ["仅找到标题，未读取原文。", "Titles only, no source text."],
    imaEmpty: ["本次 ima 查询没有命中。", "No ima matches in this response."],
    imaTooLarge: ["超过读取上限。", "Source too large."],
    credentialUnavailable: [
      "请联系管理员配置凭据加密。",
      "Ask the administrator to enable credential encryption.",
    ],
  };
  return t(...(messages[code] ?? ["ima 暂不可用，请稍后重试。", "ima unavailable. Try again."]));
}

export function ImaSettings({ api, t, initial }) {
  const [info, setInfo] = useState(initial);
  const [credentials, setCredentials] = useState(!initial.revision);
  const [chosen, setChosen] = useState(initial.bindings);
  const [page, setPage] = useState(null);
  const [folder, setFolder] = useState(null);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  async function call(action, data, done) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      done(await api(base + action, { data: { ...data, revision: info.revision } }));
    } catch (e) {
      setError(imaMessage(e.message, t));
    } finally {
      setPending(false);
    }
  }
  function reset(next) {
    setInfo(next);
    setChosen(next.bindings);
    setPage(next.page ?? null);
    setCredentials(!next.revision);
    setFolder(null);
    setQuery("");
  }
  function find(cursor) {
    call("libraries", { query, cursor }, (next) =>
      setPage(cursor ? { ...next, items: [...page.items, ...next.items] } : next),
    );
  }
  function browse(item, cursor) {
    call("folders", { token: item.token, cursor }, (next) =>
      setFolder({ ...next, item, items: cursor ? [...folder.items, ...next.items] : next.items }),
    );
  }
  function choose(item) {
    setChosen((old) => [...old.filter((b) => b.id !== item.id), item]);
    setFolder(null);
  }
  const whole = t("整库", "Entire library");
  return (
    <fieldset className="ima-settings" disabled={pending}>
      <h2>腾讯 ima</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!info.enabled ? (
        <p>{imaMessage("imaDisabled", t)}</p>
      ) : credentials ? (
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            call("connect", { clientId: form.get("clientId").trim(), apiKey: form.get("apiKey").trim() }, reset);
          }}
        >
          <p>
            <a href="https://ima.qq.com/agent-interface" target="_blank" rel="noreferrer">
              {t("前往 ima 获取凭据", "Get ima credentials")}
            </a>
          </p>
          <small>
            {t(
              "工作台只读取资料。密钥可能有写权限，请妥善保管。",
              "Read-only use. The key may also allow writes.",
            )}
          </small>
          {info.revision && (
            <p>
              {t(
                "更新成功后需重新选库，旧引用将失效。",
                "Updating resets libraries and invalidates previous references.",
              )}
            </p>
          )}
          <label>
            Client ID
            <input name="clientId" required maxLength={512} />
          </label>
          <label>
            API Key
            <input name="apiKey" required type="password" maxLength={512} autoComplete="new-password" />
          </label>
          <button className="kb-primary">{t("绑定并选库", "Connect and choose")}</button>
          {info.revision && (
            <button type="button" onClick={() => setCredentials(false)}>
              {t("取消", "Cancel")}
            </button>
          )}
        </form>
      ) : folder ? (
        <>
          <strong>
            {folder.item.name} / {folder.current.path || whole}
          </strong>
          <small>
            {t(
              "ima 在整库搜索，工作台只读取所选目录及子目录内的文件。",
              "ima searches the library. Only files in this subtree are read.",
            )}
          </small>
          <div className="kb-row">
            <button onClick={() => setFolder(null)}>{t("取消", "Cancel")}</button>
            <button onClick={() => browse(folder.root)}>{t("根目录", "Root")}</button>
            <button className="kb-primary" onClick={() => choose(folder.current)}>
              {folder.current.path ? t("使用此目录", "Use this folder") : whole}
            </button>
          </div>
          {folder.items.map((item) => (
            <button key={item.token} onClick={() => browse(item)}>
              {item.path} ›
            </button>
          ))}
          {folder.next && (
            <button onClick={() => browse(folder.item, folder.next)}>{t("加载更多", "More")}</button>
          )}
        </>
      ) : (
        <>
          <small>
            {t("已绑定 · 勾选常用库，聊天时按需使用。", "Connected · Choose libraries to use in chat.")}
          </small>
          <form
            className="kb-row"
            onSubmit={(e) => {
              e.preventDefault();
              find();
            }}
          >
            <input
              aria-label={t("知识库名称", "Library name")}
              placeholder={t("按名称找库", "Library name")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button>{t("找库", "Find")}</button>
          </form>
          {page && !page.items.length && <small>{t("没有匹配的库", "No matching libraries")}</small>}
          {[...new Map([...chosen, ...(page?.items ?? [])].map((b) => [b.id, b])).values()].map((item) => {
            const selected = chosen.find((b) => b.id === item.id);
            return (
              <div key={item.id} className="kb-row">
                <label>
                  <input
                    type="checkbox"
                    checked={!!selected}
                    disabled={!selected && chosen.length >= 20}
                    onChange={(e) =>
                      e.target.checked ? choose(item) : setChosen(chosen.filter((b) => b.id !== item.id))
                    }
                  />
                  {item.name} {item.creator}
                </label>
                {selected && (
                  <button onClick={() => browse(selected)}>
                    {selected.path || whole} · {t("选目录", "Folder")} ›
                  </button>
                )}
              </div>
            );
          })}
          {page?.next && <button onClick={() => find(page.next)}>{t("加载更多", "More")}</button>}
          <div className="kb-row">
            <button
              className="kb-primary"
              onClick={() =>
                call("bindings", { tokens: chosen.map((b) => b.token) }, (next) => {
                  reset(next);
                  setNotice(t("已保存，可在聊天的知识库菜单中选择。", "Saved. Select a library in chat."));
                })
              }
            >
              {t("完成", "Done")}
            </button>
            <button onClick={() => setCredentials(true)}>{t("更新凭据", "Update credentials")}</button>
          </div>
        </>
      )}
      {info.revision && !folder && (
        <button
          onClick={() => {
            if (
              confirm(t("清除本地授权和凭据？ima 文件会保留。", "Remove the connection? Files in ima are kept."))
            )
              call("disconnect", {}, reset);
          }}
        >
          {t("解绑账号", "Disconnect")}
        </button>
      )}
    </fieldset>
  );
}

export function ImaPreview({ api, reference, t }) {
  const [result, setResult] = useState();
  useEffect(() => {
    let active = true;
    const { id, runId } = reference;
    api(base + "preview", { data: { id, runId } })
      .then((data) => {
        if (active) setResult(data);
      })
      .catch((e) => {
        if (active) setResult({ error: e.message });
      });
    return () => {
      active = false;
    };
  }, [reference]);
  const i = result?.offset ?? -1;
  return (
    <>
      <h2>{reference.path}</h2>
      <small>
        ima · {reference.library} · {t("工作台预览", "Workbench preview")}
      </small>
      {!result ? (
        t("正在核验…", "Checking…")
      ) : result.error ? (
        imaMessage(result.error, t)
      ) : (
        <>
          {result.changed && (
            <p role="alert">{t("当前版本与回答时不同。", "Source changed since this answer.")}</p>
          )}
          <pre className="ima-preview">
            {i < 0 ? (
              result.body
            ) : (
              <>
                {result.body.slice(0, i)}
                <mark
                  ref={(el) => {
                    el?.scrollIntoView({ block: "center" });
                  }}
                >
                  {result.body.slice(i, i + result.length)}
                </mark>
                {result.body.slice(i + result.length)}
              </>
            )}
          </pre>
        </>
      )}
    </>
  );
}

export function suggestIma(text) {
  const q = text.trim();
  const phrase =
    q.match(/[“「《"]([^”」》"\n]{1,40})[”」》"]/u)?.[1] ?? q.split(/的|是什么|有哪些|如何|[？?]/u)[0];
  return /^[\p{Script=Han}]{2,12}$/u.test(phrase) ? phrase : "";
}
