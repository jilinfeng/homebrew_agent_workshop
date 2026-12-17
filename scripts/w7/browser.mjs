import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { withChrome } from "../chrome-session.mjs";
import { settingsFor, testApi } from "./local-http.mjs";

assert.equal(process.env.P5_TEST_URL, "http://127.0.0.1:39541");
await withChrome(process.env.P5_TEST_URL, async ({ evaluate, signIn, wait, call }) => {
  const ready = (selector) => wait(() => evaluate(`!!document.querySelector('${selector}')`), selector);
  const click = async (selector) => {
    await ready(selector);
    await evaluate(`document.querySelector('${selector}').click()`);
  };
  await signIn("a");
  await click('button[aria-label="工作区文件"],button[aria-label="Workspace files"]');
  await ready(".personal-storage details");
  await click(".personal-storage summary");
  await call("Emulation.setDeviceMetricsOverride", { width:390, height:780, deviceScaleFactor:1, mobile:true });
  await wait(() => evaluate("document.querySelector('.personal-storage').scrollWidth <= document.querySelector('.personal-storage').clientWidth + 1"), "storage mobile width");
  await call("Emulation.clearDeviceMetricsOverride");
  await click(".personal-storage button");
  await ready(".personal-storage details");
  await click(".search-dialog .dialog-close");
  await click(".open-nav");
  await wait(() => evaluate(`[...document.querySelectorAll(".recent-item span")].some(s => s.textContent === "编写门店周报")`), "compacted chat title");
  await click(".knowledge-entry");
  await click(".kb nav button:first-child");
  await ready(".kb-create input[name=name]");
  await evaluate(`{
    const form=document.querySelector(".kb-create");
    form.elements.name.value="客户服务"+Date.now();
    form.requestSubmit(form.querySelector(".kb-primary"));
  }`);
  await ready(".kb-upload input");
  const api = await testApi();
  const name = await evaluate('document.querySelector(".kb-body h2").textContent');
  const { id } = (await api("knowledge/list")).find((row) => row.name === name);
  const lookup = async () => (await api("knowledge/list")).find((row) => row.id === id);
  const settingsButton = ".kb-body > .kb-row button:last-child";
  const grant = '.kb-create input[name=model][value=qwen]';
  await click(settingsButton);
  await click(grant);
  await click(".kb-create .kb-primary");
  await ready(".kb-upload input:enabled");
  await wait(async () => (await lookup()).models.includes("qwen"), "save model grant");
  await click(settingsButton);
  await wait(() => evaluate('document.querySelector(".kb-create input[value=qwen]")?.checked'), "existing grant");
  // A separate client revokes the grant while the original editor is open.
  const changed = { name: name + "-updated", enabled: true, models: [], bindings: [] };
  await api("knowledge/" + id + "/settings", await settingsFor(api, id, changed));
  await wait(() => evaluate('document.querySelector(".kb-body h2").textContent.endsWith("-updated")'), "list poll");
  await click(".kb-create .kb-primary");
  await wait(() => evaluate('/核对授权|review permissions/i.test(document.querySelector(".kb-body [role=status]").textContent)'),
    "stale settings rejected");
  assert.deepEqual((await lookup()).models, []);
  await ready(".kb-upload input:enabled");
  const mixed = process.env.W7_MIXED === "1";
  const sample = mixed ? (await readFile(".w7-runs/parsers/corpus/北港-对账.pdf")).toString("base64") : "";
  await evaluate(`{
    const input=document.querySelector(".kb-upload input");
    const transfer=new DataTransfer();
    transfer.items.add(${mixed ? `new File([Uint8Array.from(atob("${sample}"),c=>c.charCodeAt(0))],"对账.pdf")` : "null"}??new File(["# 客户权益\\n冷链件免收服务费。"],"客户权益.md"));
    input.files=transfer.files;
    input.dispatchEvent(new Event("change",{bubbles:true}));
  }`);
  await ready(".kb-files button:enabled:first-child");
  const root = "knowledge/" + id + "/";
  for (let i = 0; i < 51; i++)
    await api(root + "upload?path=file" + i + ".md", Buffer.from("分页样本"));
  await wait(async () => {
    const row = await lookup();
    return row.ready === 52 && !row.pending && !row.running;
  }, "indexed second page");
  await click(".kb-pager button:last-child:enabled");
  const displayed = () => evaluate('document.querySelectorAll(".kb-files .kb-row").length');
  await wait(async () => (await displayed()) === 2, "last page");
  await click(".kb-pager button:first-child:enabled");
  await wait(async () => (await displayed()) === 50, "first page");
  await evaluate(`{
    const form=document.querySelector(".kb-query");
    form.elements.query.value="${mixed ? "退件凭证" : "服务费"}";
    form.requestSubmit();
  }`);
  await click(".kb-hit");
  await ready(".kb-reader .kb-focus");
  assert.match(
    await evaluate('document.querySelector(".kb-focus pre").textContent'),
    mixed ? /退件凭证/ : /冷链件免收/
  );
  if (mixed) await wait(() => evaluate('document.querySelector(".kb-page")?.naturalWidth>400'), "scanned page");
  for (const [width, height] of [
    [390, 780],
    [1280, 800],
  ]) {
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 740 });
    await wait(
      () =>
        evaluate(
          `[...document.querySelectorAll(".kb,.kb-grid,.kb-body,.kb-reader")].every(el=>el.scrollWidth<=el.clientWidth+1)`
        ),
      "dialog width"
    );
  }
  // With the chat sandbox off, the library editor is independent of project controls.
  await click(".kb > header button");
  await api("knowledge/" + id + "/settings", await settingsFor(api, id, { ...changed, models: ["qwen"] }));
  const task = crypto.randomUUID();
  await api("automations/tasks", { id: task, title: "No sandbox", model: "qwen", topic: "资料核查", kind: "manual" });
  await click(".automation-entry");
  const card = ".automation-card:first-child";
  await click(card + " button[aria-expanded]");
  await click(card + " .kb-trigger");
  await wait(() => evaluate(`[...document.querySelectorAll(".kb-picker label")].some(l=>l.textContent.includes("${changed.name}"))`), "library option");
  await evaluate(`[...document.querySelectorAll(".kb-picker label")].find(l=>l.textContent.includes("${changed.name}")).click()`);
  await click(card + " .kb-picker .new-task:enabled");
  await click(card + " form .automation-primary");
  const selected = async () => (await api("automations")).tasks.find(t=>t.id === task).kb_scope;
  await wait(async () => (await selected())?.sources[0].id === id, "library saved without sandbox");
  await click(card + " button[aria-expanded=false]");
  await click(card + " .kb-trigger");
  await click(card + " .kb-picker .kb-row:nth-child(2) button");
  await evaluate("window.confirm = () => false");
  await click(card + " form .automation-primary");
  assert.ok(await selected());
  await evaluate("window.confirm = () => true");
  await click(card + " form .automation-primary");
  await wait(async () => !(await selected()), "confirmed switch to briefing");
  console.log("W7 browser: sign-in, create, upload, async index, search, open source, mobile and desktop passed");
});
