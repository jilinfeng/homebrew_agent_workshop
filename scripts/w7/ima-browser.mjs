import { withChrome } from "../chrome-session.mjs";
import assert from "node:assert/strict";

export async function imaBrowser() {
  await withChrome(process.env.P5_TEST_URL, async ({ call, evaluate, wait, signIn }) => {
    const ready = (selector) => wait(() => evaluate(`!!document.querySelector('${selector}')`), selector);
    async function click(selector) {
      await ready(selector);
      await evaluate(`document.querySelector('${selector}').click()`);
    }
    await signIn("a");
    await click(".open-nav");
    await click(".knowledge-entry");
    await click(".kb nav button:nth-child(2)");
    await ready(".ima-settings input[name=clientId]");
    await evaluate(`{
      const form=document.querySelector(".ima-settings form");
      form.elements.clientId.value="synthetic-id";
      form.elements.apiKey.value="synthetic-key";
      form.requestSubmit();
    }`);
    await click(".ima-settings input[type=checkbox]");
    await click(".ima-settings label + button");
    await click(".ima-settings > strong ~ button:last-child");
    await wait(
      () => evaluate("document.querySelector('.ima-settings > strong')?.textContent.includes('Example')"),
      "child folder",
    );
    await click(".ima-settings .kb-primary");
    await wait(
      () => evaluate("document.querySelector('.ima-settings label + button')?.textContent.includes('Example')"),
      "selected directory",
    );
    await click(".ima-settings .kb-primary");
    await ready(".ima-settings [role=status]");
    assert(
      await evaluate(
        "document.querySelector('.kb-body').scrollWidth<=document.querySelector('.kb-body').clientWidth+1",
      ),
    );
    await click(".kb header button");
    await call("Emulation.clearDeviceMetricsOverride");
    await click(".composer .kb-trigger");
    await click(".ima-pick button[aria-pressed]");
    await ready(".ima-term");
    await evaluate(`document.querySelector(".composer textarea").focus()`);
    await call("Input.insertText", { text: "核验的样例字段是什么？" });
    await wait(() => evaluate("document.querySelector('.ima-term input')?.value==='核验'"), "keyword suggestion");
    await evaluate("document.querySelector('.composer').requestSubmit()");
    await click(".kb-refs button");
    await ready(".ima-preview mark");
    assert.equal(await evaluate("document.querySelector('.ima-preview mark').textContent"), "核验");
    assert(!(await evaluate("!!document.querySelector('.ima-term')")));
    console.log("ima browser binding, folder, composer and source preview passed");
  });
}
