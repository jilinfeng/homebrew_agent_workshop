import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { unpackSkill, hubPackage, browseHub } from "../src/capabilities/skillhub.js";

const markdown = strToU8("---\nname: report\ndescription: Test report\n---\nRead the attachment.");
const content = strToU8("规则");
const pack = (extra, level = 6) => Buffer.from(zipSync({ "SKILL.md": markdown, ...extra }, { level }));
const unpack = bytes => unpackSkill(bytes, "report", "1.0.0");

test("preview binds version, source and exact imported bytes, independent of ZIP metadata", async () => {
  const files = { "references/a.md": content, "assets/b.txt": content };
  const { preview, input } = await unpack(pack(files));
  const other = pack({ "assets/b.txt": content, "_meta.json": strToU8("{}"), "references/a.md": content }, 0);
  assert.deepEqual(preview.files, ["assets/b.txt", "references/a.md"]);
  assert.equal(input.attachments.length, 2);
  assert.equal((await unpack(other)).preview.digest, preview.digest);
  assert.notEqual((await unpackSkill(other, "report", "1.0.1")).preview.digest, preview.digest);
  assert.notEqual((await unpackSkill(other, "other", "1.0.0")).preview.digest, preview.digest);
  assert.notEqual((await unpack(pack({ ...files, "assets/b.txt": markdown }))).preview.digest, preview.digest);
});

test("reject malformed archives, paths, symbolic links, binary data and scripts", async () => {
  for (const path of ["scripts/setup.sh", "/file", "references/../file", "references/a\\b", "unknown.txt"]) {
    await assert.rejects(unpack(pack({ [path]: content })));
  }
  await assert.rejects(unpack(pack({ "references/link": [content, { os: 3, attrs: 0o120777 << 16 }] })), /hubInvalid/);
  await assert.rejects(unpack(pack({ "assets/a.txt": Uint8Array.of(0xff) })));
  await assert.rejects(unpack(pack({ "SKILL.md": content })), /invalidSkill/);
  await assert.rejects(unpack(Buffer.from("not a zip")), /hubInvalid/);
  const damaged = pack({}, 0);
  damaged[damaged.indexOf(markdown) + 10] ^= 1;
  await assert.rejects(unpack(damaged), /hubInvalid/);
  const duplicate = pack({ "assets/a": content, "assets/b": content });
  await assert.rejects(unpack(Buffer.from(duplicate.toString("latin1").replaceAll("assets/b", "assets/a"), "latin1")), /hubInvalid/);
});

test("enforce attachment count, individual, aggregate and compressed byte limits", async () => {
  const files = (count, size) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
    ["references/" + i, new Uint8Array(size).fill(65)]));
  await unpack(pack(files(16, 16000)));
  await assert.rejects(unpack(pack(files(17, 1))), /invalidSkill/);
  await assert.rejects(unpack(pack(files(16, 16001))), /invalidSkill/);
  await assert.rejects(unpack(pack(files(1, 64001))), /hubTooLarge/);
  await assert.rejects(unpack(Buffer.alloc(1048577)), /hubTooLarge/);
});

test("reject arbitrary addresses, unpinned versions and invalid requests before download", async () => {
  for (const slug of ["https://localhost", "../test", "a?b", "a/b"]) {
    await assert.rejects(browseHub(null, slug), /invalidSkill/);
  }
  await assert.rejects(browseHub(new URLSearchParams("page=-1")), /invalidSkill/);
  await assert.rejects(hubPackage(null, { slug: "test", version: "latest" }, false), /invalidSkill/);
  await assert.rejects(hubPackage(null, { slug: "test", version: "1.0.0" }, true), /invalidSkill/);
});

test("declared OpenClaw executable requirements prevent marketplace installation", async () => {
  const body = strToU8("---\nname: example\ndescription: Test\nmetadata: {openclaw: {requires: {bins: [abc]}}}\n---\nRun abc");
  await assert.rejects(unpack(pack({ "SKILL.md": body })), /hubDependency/);
});
