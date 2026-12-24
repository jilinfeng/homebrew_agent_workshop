import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { database } from "../database/client.js";
import { cleanupPlan } from "../resources/cleanup.js";
import { retentionKinds } from "../resources/retention.js";
import { RequestError, uuid } from "../workbench/request.js";
import { checkedReason } from "./configuration.js";
import { checkedId } from "./operations.js";

const invalid = () => new RequestError("invalidRetention",400);
const stale = () => new RequestError("staleCleanup",409);

export async function retentionSettings({token},workspace,update) {
  if (update !== undefined) {
    const keys = Object.keys(retentionKinds);
    if (!uuid.test(update?.version) || !update.days || Object.keys(update.days).length !== keys.length ||
      keys.some(k => !Number.isInteger(update.days[k]) || update.days[k]<1 || update.days[k]>3650)) throw invalid();
  }
  const { rows:[{settings}] } = await database().query(
    "SELECT workbench_admin.retention_settings($1,$2,$3,$4,$5) AS settings",
    [token,workspace,update?.version,update?.days,update ? checkedReason(update.reason) : null]);
  if (!settings) throw stale();
  return settings;
}

function signature(token,{workspace,kind,id,version,stamp,digest}) {
  return createHmac("sha256",process.env.BETTER_AUTH_SECRET)
    .update(JSON.stringify(["storage-cleanup",token,workspace,kind,id,version,stamp,digest])).digest("hex");
}

export async function previewCleanup({token},input) {
  const workspace = checkedId(input?.workspace).toLowerCase();
  const kind = input.kind;
  if (typeof kind !== "string" || !Object.hasOwn(retentionKinds,kind)) throw invalid();
  const stamp = new Date().toISOString();
  const { rows:[{snapshot}] } = await database().query(
    "SELECT workbench_admin.cleanup_preview($1,$2,$3,$4) AS snapshot",[token,workspace,kind,stamp]);
  if (snapshot.busy) throw new RequestError("workspaceBusy",409);
  const { selected,digest,bytes,more } = await cleanupPlan(workspace,kind,snapshot);
  const preview = { workspace,kind,id:randomUUID(),version:snapshot.version,stamp,digest };
  return { ...preview, cutoff:snapshot.cutoff, bytes, more,
    items:selected.map(({id,bytes})=>({id:id.slice(0,12),bytes})),
    signature:selected.length ? signature(token,preview) : null };
}

export async function queueCleanup({token},input) {
  if (input?.confirm !== true || typeof input.signature !== "string" || !/^[a-f0-9]{64}$/.test(input.signature) ||
    !timingSafeEqual(Buffer.from(input.signature,"hex"),Buffer.from(signature(token,input),"hex"))) throw invalid();
  const {rows:[{id}]} = await database().query(
    "SELECT workbench_admin.queue_cleanup($1,$2,$3,$4,$5,$6,$7,$8) AS id",
    [token,input.workspace,input.id,input.version,input.kind,input.stamp,input.digest,checkedReason(input.reason)]);
  if (!id) throw stale();
  return {id};
}
