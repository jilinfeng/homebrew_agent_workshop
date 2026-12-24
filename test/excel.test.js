import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { officeLimit, officeFormat } from "../src/workbench/office.js";
import { fileDirectory, listFiles, workspaceOffice, workspaceFileSnapshot, writeWorkspaceFile } from "../src/workbench/workspaces/files.js";
import { findArtifactByName, stageArtifact } from "../src/workbench/artifacts/artifacts.js";

test("XLSX workspace copies are scoped, bounded and excluded from text tools", async t => {
  const root = await mkdtemp(join(tmpdir(), "excel-"));
  const previous = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.P1_DATA_DIR;
    else process.env.P1_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const id = randomUUID();
  const bytes = Buffer.alloc(officeLimit, 255);
  await writeWorkspaceFile(id, "订单.XLSX", bytes);
  await writeWorkspaceFile(id, "large.xlsx", Buffer.alloc(officeLimit + 1));
  assert.deepEqual(await listFiles(id), []);
  assert.deepEqual(await listFiles(id, { office: true }), ["订单.XLSX"]);
  assert.deepEqual(await workspaceOffice(id, "订单.XLSX"), bytes);
  await assert.rejects(workspaceOffice(id, "large.xlsx"), /1 MiB/);
  await assert.rejects(workspaceOffice(randomUUID(), "订单.XLSX"), /ENOENT/);
  await assert.rejects(workspaceFileSnapshot(id, "订单.XLSX"), /fileForbidden/);
  await symlink("订单.XLSX", join(await fileDirectory(id), "alias.xlsx"));
  await assert.rejects(workspaceOffice(id, "alias.xlsx"));
});

test("published XLSX lookup accepts the exact name and preserves project and workspace scope", async () => {
  const client = { query: async (_, params) => {
    assert.equal(params[0], "owner");
    assert.deepEqual(params.slice(2), ["汇总.xlsx", "project"]);
    return { rows: [{ id: "original" }] };
  } };
  assert.equal((await findArtifactByName("owner", "project", "汇总.xlsx", client)).id, "original");
  for (const name of ["../file.xlsx", "x.xlsm", "x.xls", ".hidden.xlsx", "x.xlsx.txt.exe"]) {
    assert.equal(officeFormat(name), undefined);
    await assert.rejects(findArtifactByName("owner", "project", name, client), /notFound/);
  }
});

test("text publishing cannot inject a workbook and staging rejects malformed Base64", () => {
  const file = { name: "表.xlsx", content: "UEsDBA==" };
  assert.throws(() => stageArtifact(new Map(), file));
  for (const content of ["UEsDBA==!", "bm90YXppcA==", Buffer.alloc(officeLimit + 1).toString("base64")]) {
    assert.throws(() => stageArtifact(new Map(), { ...file, sourcePath: "/output/result.xlsx", content }), /XLSX/);
  }
});
