import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { withChrome } from "./chrome-session.mjs";

export async function verifySidebar({ http, json, ownerA, ownerB }) {
  const client = new pg.Client();
  const id = randomUUID();
  const path = "/api/projects/" + id + "/chats";
  await client.connect();
  try {
    await client.query("INSERT INTO p5_projects (id, workspace_id, name) VALUES ($1, $2, 'Sidebar fixture')", [id, ownerA.workspace]);
    assert.deepEqual(await json(path, ownerA), { chats: [], next: null });
    await http(path, { ...ownerB, expect: 404 });
    await http(path + "?before=invalid", { ...ownerA, expect: 404 });
    // Identical timestamps exercise the tie breaker. Only project history reaches beyond the global 100.
    await client.query(`INSERT INTO p1_sessions (id, workspace_id, project_id, title, updated_at)
      SELECT gen_random_uuid(), $1, $2, 'Sidebar chat ' || i, now() - interval '1 year'
      FROM generate_series(1, 105) i`, [ownerA.workspace, id]);
    const ids = [];
    let next = null;
    do {
      const page = await json(path + (next ? "?before=" + next : ""), ownerA);
      assert.ok(page.chats.length && page.chats.every((chat) => chat.title.startsWith("Sidebar chat ")));
      ids.push(...page.chats.map((chat) => chat.id));
      assert.ok(ids.length <= 105);
      next = page.next;
    } while (next);
    assert.equal(new Set(ids).size, 105);
    assert.deepEqual(ids, [...ids].sort().reverse());
    const recent = await json("/api/workbench/chats", ownerA);
    assert.equal(recent.length, 100);
    assert.ok(recent.some((chat) => !chat.projectId));
    assert.ok(recent.some((chat) => chat.projectId === id));
    if (process.env.P5_TEST_CHROME) await checkLayout();
    console.log("Project history pagination, workspace isolation and independent recent conversations passed");
  } finally {
    await client.query("DELETE FROM p1_sessions WHERE project_id=$1", [id]);
    await client.query("DELETE FROM p5_projects WHERE id=$1", [id]);
    await client.end();
  }
}

async function checkLayout() {
  await withChrome(process.env.P5_TEST_URL, async ({ signIn, wait, evaluate, call }) => {
    await signIn("a");
    await wait(() => evaluate('!!document.querySelector(".recent-item")'), "recent conversations");
    const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const folder = '.history-folder[title="Sidebar fixture"]';
    await wait(() => evaluate(`Boolean(document.querySelector('${folder}'))`), "project folder");
    await click(folder);
    await wait(() => evaluate('document.querySelectorAll(".project-session").length === 20'), "project page");
    await click(".project-sessions .history-more");
    await wait(() => evaluate('document.querySelectorAll(".project-session").length === 40'), "older chats");
    assert.ok(await evaluate('Array.from(document.querySelectorAll(".project-session")).every(row => row.textContent.startsWith("Sidebar chat "))'));
    await click(".history-projects .history-toggle");
    await wait(() => evaluate('document.querySelector(".history-groups").hidden && !document.querySelector(".recents-list").hidden'), "collapse only projects");
    await click(".history-projects .history-toggle");
    await click(".recents .history-toggle");
    await wait(() => evaluate('document.querySelector(".recents-list").hidden && !document.querySelector(".history-groups").hidden'), "collapse only recents");
    await click(".recents .history-toggle");
    await click(".language-toggle");
    await wait(() => evaluate('document.querySelector(".history-projects .history-toggle").textContent === "Projects"'), "English project navigation");
    await click(".language-toggle");
    for (const [width, height] of [[1280, 800], [1024, 480], [390, 780]]) {
      const mobile = width < 740;
      await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      if (mobile) {
        await evaluate('document.querySelector(".open-nav").click()');
        await wait(() => evaluate('!!document.querySelector(".sidebar.is-open")'), "open sidebar");
      }
      assert.equal(await evaluate(`(() => {
        const list = document.querySelector(".recents-list");
        const groups = document.querySelector(".history-groups");
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const positions = () => [rect(".recents-label").top, rect(".sidebar-sign-out").bottom, rect(".composer").bottom];
        groups.scrollTop = 0;
        list.scrollTop = 0;
        const before = positions();
        groups.scrollTop = groups.scrollHeight;
        const offset = groups.scrollTop;
        if (!offset || list.scrollTop || groups.clientHeight < 68 || groups.scrollWidth > groups.clientWidth) return false;
        list.scrollTop = list.scrollHeight;
        return groups.scrollTop === offset && rect(".history-groups").bottom <= rect(".recents-label").top &&
          list.clientHeight >= 36 && list.scrollTop > 0 &&
          rect(".recent-item:last-child").bottom <= rect(".recents-list").bottom + 1 &&
          rect(".recents-list").bottom <= rect(".sidebar-sign-out").top &&
          positions().every((value, i) => value === before[i] && value > 0 && value <= innerHeight);
      })()`), true, `Independent recent chat scrolling at ${width}x${height}`);
    }
    await click(".project-session");
    await wait(() => evaluate('document.querySelector(".composer-location")?.title === "Sidebar fixture" && !document.querySelector(".sidebar.is-open")'), "open project chat on mobile");
    await click(".open-nav");
    await click('.history-project[data-active="true"] .icon-button');
    await wait(() => evaluate('!location.search.includes("chat=") && document.querySelector(".composer-location")?.title === "Sidebar fixture"'), "new project chat");
    await click(".open-nav");
    await click(".new-task");
    await wait(() => evaluate('document.querySelector(".composer-location")?.title === "不归入项目"'), "new unassigned chat");
    await click(".open-nav");
    await click(".projects-entry");
    await wait(() => evaluate('!!document.querySelector(".project-panel")'), "project management");
    await click(".open-nav");
    await click(".sidebar-sign-out");
    await wait(() => evaluate('!!document.querySelector(".sign-in-form")'), "sign out from sidebar");
    console.log("Recent chat scrolling, fixed sidebar controls and sign-out passed");
  });
}
