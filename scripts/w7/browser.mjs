import assert from "node:assert/strict";
import { withChrome } from "../chrome-session.mjs";

assert.equal(process.env.P5_TEST_URL, "http://127.0.0.1:39541");
await withChrome(process.env.P5_TEST_URL, async ({ evaluate, signIn, wait, call }) => {
  const ready = (selector) => wait(() => evaluate(`!!document.querySelector('${selector}')`), selector);
  const click = async (selector) => {
    await ready(selector);
    await evaluate(`document.querySelector('${selector}').click()`);
  };
  await signIn("a");
  await click(".open-nav");
  await click(".knowledge-entry");
  await click(".kb nav button:first-child");
  await ready(".kb-create input[name=name]");
  await evaluate(`{
    const form=document.querySelector(".kb-create");
    form.elements.name.value="客户服务"+Date.now();
    form.requestSubmit(form.querySelector(".kb-primary"));
  }`);
  await ready(".kb-upload input");
  await evaluate(`{
    const input=document.querySelector(".kb-upload input");
    const transfer=new DataTransfer();
    transfer.items.add(new File(["# 客户权益\\n冷链件免收服务费。"],"客户权益.md"));
    input.files=transfer.files;
    input.dispatchEvent(new Event("change",{bubbles:true}));
  }`);
  await ready(".kb-files button:enabled:first-child");
  await evaluate(`{
    const form=document.querySelector(".kb-query");
    form.elements.query.value="服务费";
    form.requestSubmit();
  }`);
  await click(".kb-hit");
  await ready(".kb-reader .kb-focus");
  assert.match(await evaluate('document.querySelector(".kb-focus pre").textContent'), /冷链件免收/);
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
  console.log("W7 browser: sign-in, create, upload, async index, search, open source, mobile and desktop passed");
});
