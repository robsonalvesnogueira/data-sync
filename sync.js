import "dotenv/config";
import { writeSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const kinds = ["ms", "lf", "qn", "lm", "tm", "dds", "ds", "mm", "fd", "ss"];
const sources = {
  ms: process.env.MS_URL,
  lf: process.env.LF_URL,
  qn: process.env.QN_URL,
  lm: process.env.LM_URL,
  tm: process.env.TM_URL,
  dds: process.env.DDS_URL,
  ds: process.env.DS_URL,
  mm: process.env.MM_URL,
  fd: process.env.FD_URL,
  ss: process.env.SS_URL,
};

const OUT = "./files";
const SYNC_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PROGRESS_INTERVAL_MS = 30_000;

const hdr = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 Chrome/131",
};

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function compact(v) {
  if (Array.isArray(v)) {
    return v.map(compact);
  }

  if (v && typeof v === "object") {
    const skip = new Set([8, 13, 14, 21, 23]);

    return Object.values(v).reduce((acc, curr, idx) => {
      const n = idx + 1;

      if (skip.has(n)) {
        return acc;
      }

      acc[`f${n}`] = compact(curr);

      return acc;
    }, {});
  }

  if (typeof v === "string") {
    const cleaned = v
      .replace(/\u0000+/g, "")
      .replace(/\s+[0-9a-z]{7}$/i, "")
      .trim();

    return cleaned || null;
  }

  return v;
}

async function getState(dir) {
  const files = await fs.readdir(dir);

  const zeroPath = path.join(dir, "0.jsonl");

  const hasZero = files.includes("0.jsonl");

  if (hasZero) {
    const raw = await fs.readFile(zeroPath, "utf8");

    const lines = raw.split("\n").filter(Boolean);

    return {
      hasZero: true,
      next: lines.length + 1,
    };
  }

  const ids = files
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => Number.parseInt(f, 10))
    .filter(Number.isFinite);

  return {
    hasZero: false,
    next: ids.length ? Math.max(...ids) + 1 : 1,
  };
}

const started = performance.now();
let activity = "checking configuration";
let activityStarted = started;

function setActivity(label) {
  activity = label;
  activityStarted = performance.now();
}

function elapsed(since) {
  return `${Math.round(performance.now() - since)}ms`;
}

function errorCode(error) {
  // Exception messages can contain source URLs or parts of the response.
  const code = error.cause?.code ?? error.code;
  return typeof code === "string" ? code : error.name;
}

class SourceAccessError extends Error {}

async function syncKind(kind) {
  const kindStarted = performance.now();
  const dir = path.join(OUT, kind);

  setActivity(`[${kind}] preparing output directory`);
  await fs.mkdir(dir, {
    recursive: true,
  });

  setActivity(`[${kind}] reading local state`);
  const state = await getState(dir);
  let idx = state.next;
  let saved = 0;
  let skipped = 0;
  let retries = 0;
  console.log(`[${kind}] starting at index ${idx} (${state.hasZero ? "individual files" : "0.jsonl"})`);

  while (true) {
    const attemptStarted = performance.now();
    try {
      setActivity(`[${kind}] index ${idx} waiting for HTTP response`);
      const endpoint = `${sources[kind]}/${idx}`;

      const res = await fetch(endpoint, {
        headers: hdr,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!res.ok) {
        setActivity(`[${kind}] index ${idx} closing HTTP ${res.status} response`);
        await res.body?.cancel().catch(() => {});

        if (res.status === 401 || res.status === 403) {
          const variable = `${kind.toUpperCase()}_URL`;
          throw new SourceAccessError(
            `[${kind}] access denied at index ${idx} (HTTP ${res.status}, ${elapsed(attemptStarted)}). Check ${variable} and whether the source allows access from the runner.`,
          );
        }

        if (res.status === 500) {
          console.log(
            `[${kind}] HTTP 500 at index ${idx}, end of source. Saved ${saved}, skipped ${skipped}, retries ${retries} (${elapsed(kindStarted)})`,
          );
          break;
        }

        console.warn(`[${kind}] index ${idx} skipped after HTTP ${res.status} (${elapsed(attemptStarted)})`);
        skipped++;
        idx++;

        setActivity(`[${kind}] waiting 1500ms before index ${idx}`);
        await pause(1500);

        continue;
      }

      setActivity(`[${kind}] index ${idx} reading and parsing response`);
      const payload = await res.json();

      setActivity(`[${kind}] index ${idx} compacting record`);
      const mapped = compact(payload);

      setActivity(`[${kind}] index ${idx} writing JSONL`);
      if (!state.hasZero) {
        const zeroFile = path.join(dir, "0.jsonl");

        await fs.appendFile(zeroFile, JSON.stringify(mapped) + "\n", "utf8");
      } else {
        const file = path.join(dir, `${idx}.jsonl`);

        await fs.writeFile(file, JSON.stringify(mapped), "utf8");
      }

      console.log(`[${kind}] saved ${idx} (HTTP ${res.status}, ${elapsed(attemptStarted)})`);
      saved++;
      idx++;

      setActivity(`[${kind}] waiting 250ms before index ${idx}`);
      await pause(250);
    } catch (error) {
      if (error instanceof SourceAccessError) {
        throw error;
      }

      console.error(`${activity} failed (${errorCode(error)}, ${elapsed(attemptStarted)}), retrying in 2000ms`);
      retries++;
      setActivity(`[${kind}] waiting 2000ms to retry index ${idx}`);
      await pause(2000);
    }
  }
}

const deadline = setTimeout(() => {
  // Flush the last diagnostic before terminating even if a request is still open.
  writeSync(2, `[sync] timeout after ${elapsed(started)} while ${activity} (step elapsed ${elapsed(activityStarted)})\n`);
  process.exit(1);
}, SYNC_TIMEOUT_MS);
const progress = setInterval(() => {
  console.log(`[sync] ${activity} (step elapsed ${elapsed(activityStarted)}, total ${elapsed(started)})`);
}, PROGRESS_INTERVAL_MS);

try {
  const missing = kinds.filter((kind) => !sources[kind]?.trim());
  if (missing.length) {
    throw new Error(`Missing source variables: ${missing.map((kind) => `${kind.toUpperCase()}_URL`).join(", ")}`);
  }

  console.log(`[sync] starting ${kinds.length} sources (sync timeout ${SYNC_TIMEOUT_MS / 1000}s, request timeout ${REQUEST_TIMEOUT_MS / 1000}s)`);
  for (const kind of kinds) {
    await syncKind(kind);
  }
  console.log(`[sync] done (${elapsed(started)})`);
} catch (error) {
  if (!(error instanceof SourceAccessError)) {
    throw error;
  }
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearInterval(progress);
  clearTimeout(deadline);
}
