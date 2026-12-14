// Test-only counters in verify-workbench's disposable Node process. Include
// work finishing after the caller times out. No prompts, paths or SQL logged.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import pg from "pg";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { probes } from "./cases.mjs";
import { evaluate } from "./metrics.mjs";

function counters() {
  const counts = { files: 0, stats: 0, sql: 0, sqlMs: 0, vectors: 0, vectorMs: 0 };
  const original = {
    open: fs.open,
    lstat: fs.lstat,
    connect: net.createConnection,
    query: pg.Client.prototype.query,
  };
  fs.open = function (path, ...args) {
    if (String(path).endsWith(".md")) counts.files++;
    return original.open.call(this, path, ...args);
  };
  fs.lstat = function (path, ...args) {
    if (String(path).endsWith(".md")) counts.stats++;
    return original.lstat.call(this, path, ...args);
  };
  net.createConnection = function (options, ...args) {
    const start = performance.now();
    const socket = original.connect.call(this, options, ...args);
    if (options?.path && options.path === process.env.MEMORY_VECTOR_SOCKET) {
      counts.vectors++;
      socket.once("close", () => {
        counts.vectorMs += performance.now() - start;
      });
    }
    return socket;
  };
  pg.Client.prototype.query = function (...args) {
    const result = original.query.apply(this, args);
    if (typeof result?.then !== "function" || this.user !== "workbench_worker") return result;
    counts.sql++;
    const start = performance.now();
    return result.finally(() => {
      counts.sqlMs += performance.now() - start;
    });
  };
  syncBuiltinESMExports();
  return {
    counts,
    restore() {
      fs.open = original.open;
      fs.lstat = original.lstat;
      net.createConnection = original.connect;
      pg.Client.prototype.query = original.query;
      syncBuiltinESMExports();
    },
  };
}

export async function loadTest(ask, sessions) {
  const batches = [];
  const levels = process.env.W6_RELEVANCE_COLD === "1" ? [16] : [1, 4, 8, 16];
  for (const concurrency of levels) {
    const ids = await sessions(probes.length);
    const { counts, restore } = counters();
    try {
      const rows = [];
      for (let i = 0; i < probes.length; i += concurrency) {
        const wave = probes.slice(i, i + concurrency);
        rows.push(
          ...(await Promise.all(
            wave.map(async ({ id, query }, j) => ({ id, ...(await ask(query, ids[i + j])).row }))
          ))
        );
      }
      // The public timeout can fire before the last filesystem operation.
      await wait(250);
      const { summary } = evaluate(rows);
      const times = rows.map((r) => r.ms).sort((a, b) => a - b);
      const stats = {
        ...summary,
        p50: times[Math.ceil(times.length * 0.5) - 1],
        p99: times[Math.ceil(times.length * 0.99) - 1],
        ...counts,
        contextMs: rows.reduce((sum, r) => sum + r.contextMs, 0),
      };
      assert.ok(stats.sql > 0);
      batches.push({ concurrency, stats, rows });
      console.log("recall", concurrency, JSON.stringify(stats));
    } finally {
      restore();
    }
  }
  return batches;
}
