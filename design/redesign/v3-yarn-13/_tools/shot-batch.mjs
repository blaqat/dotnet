#!/usr/bin/env node
/* Batch screenshot runner for shot.sh --batch.
   Reuses a single headless Chromium instance across many screenshots instead of cold-starting a browser per PNG.

   usage:
     node _tools/shot-batch.mjs <manifest.tsv|manifest.json|-> [--concurrency 4] [--timeout-ms 120000] [--root <dir>]
     node _tools/shot-batch.mjs --spec "home/index.html?skip out.png desktop" [--spec "..."]

   Manifest TSV/whitespace lines (comments starting with # and blank lines ignored):
     <page.html[?query]> <out.png> [desktop|mobile|WxH|WxH@DPR] [wait_ms]
   Manifest JSON:
     [{ "page": "home/index.html?skip", "out": "out.png", "size": "desktop", "wait": 0, "fullPage": false }] */
import { mkdirSync, readFileSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  createTimeoutGuard,
  findChromiumExecutable,
  loadPlaywright,
  parseArg,
  parseIntArg,
  waitForSettle,
} from "./_pw.mjs";

const argv = process.argv.slice(2);
const HERE = resolve(parseArg(argv, "--root", join(dirname(fileURLToPath(import.meta.url)), "..")));
const CONCURRENCY = parseIntArg(argv, "--concurrency", 4, { min: 1 });
const TIMEOUT_MS = parseIntArg(argv, "--timeout-ms", 120_000, { min: 0 });

function parseSize(size = "desktop") {
  if (!size || size === "desktop") {
    return { width: 1440, height: 900, dpr: 1, isMobile: false, hasTouch: false };
  }
  if (size === "mobile") {
    return { width: 390, height: 844, dpr: 2, isMobile: true, hasTouch: true };
  }
  const m = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(size);
  if (!m) throw new Error(`Invalid screenshot size "${size}" (expected desktop, mobile, WxH, or WxH@DPR)`);
  const width = Number.parseInt(m[1], 10);
  const height = Number.parseInt(m[2], 10);
  const dpr = m[3] ? Number.parseFloat(m[3]) : 1;
  const phone = width < 500;
  return { width, height, dpr, isMobile: phone, hasTouch: phone };
}

function parseLine(line) {
  const parts = line.includes("\t")
    ? line.split("\t").map((s) => s.trim()).filter(Boolean)
    : line.trim().split(/\s+/);
  if (parts.length < 2) {
    throw new Error(`Invalid batch spec line (need at least "<page> <out>"): ${line}`);
  }
  const [page, out, size = "desktop", waitRaw] = parts;
  const wait = waitRaw !== undefined ? Number.parseInt(waitRaw, 10) : 0;
  return { page, out, size, wait: Number.isFinite(wait) && wait > 0 ? wait : 0, fullPage: false };
}

function loadSpecs(args) {
  const specs = [];
  const positional = [];
  const flagsWithValue = new Set(["--concurrency", "--timeout-ms", "--root"]);

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--spec" && i + 1 < args.length) {
      specs.push(parseLine(args[++i]));
    } else if (token.startsWith("--spec=")) {
      specs.push(parseLine(token.slice("--spec=".length)));
    } else if (flagsWithValue.has(token)) {
      i++;
    } else if (token.startsWith("--")) {
      // flag=value handled by parseArg/parseIntArg
    } else {
      positional.push(token);
    }
  }

  const readManifest = (raw, sourceName) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (sourceName.endsWith(".json") || trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) throw new Error(`Expected JSON array in ${sourceName}`);
      for (const item of parsed) {
        if (!item?.page || !item?.out) {
          throw new Error(`JSON batch item must have "page" and "out": ${JSON.stringify(item)}`);
        }
        specs.push({
          page: String(item.page),
          out: String(item.out),
          size: item.size ? String(item.size) : "desktop",
          wait: Number.isFinite(Number(item.wait)) && Number(item.wait) > 0 ? Number(item.wait) : 0,
          fullPage: Boolean(item.fullPage),
        });
      }
      return;
    }
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#")) continue;
      specs.push(parseLine(clean));
    }
  };

  if (positional.length) {
    for (const src of positional) {
      if (src === "-") {
        readManifest(readFileSync(0, "utf8"), "stdin");
      } else {
        readManifest(readFileSync(src, "utf8"), src);
      }
    }
  } else if (!specs.length && !process.stdin.isTTY) {
    readManifest(readFileSync(0, "utf8"), "stdin");
  }

  return specs;
}

function pageToUrl(specPage) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(specPage)) return specPage;
  const qIdx = specPage.indexOf("?");
  const rawPath = qIdx >= 0 ? specPage.slice(0, qIdx) : specPage;
  const query = qIdx >= 0 ? specPage.slice(qIdx) : "";
  const absPath = isAbsolute(rawPath) ? rawPath : join(HERE, rawPath);
  return pathToFileURL(absPath).href + query;
}

const specs = loadSpecs(argv);
if (!specs.length) {
  console.error("shot-batch.mjs: no screenshots specified. Pass a manifest file, stdin, or --spec \"<page> <out> [size] [wait_ms]\".");
  process.exit(2);
}

const { chromium } = loadPlaywright();
const exe = findChromiumExecutable(chromium);

let browser = null;
const guard = createTimeoutGuard({
  timeoutMs: TIMEOUT_MS,
  getBrowser: () => browser,
  label: "shot-batch.mjs",
});

try {
  browser = await chromium.launch({
    ...(exe ? { executablePath: exe } : {}),
    args: ["--allow-file-access-from-files", "--hide-scrollbars", "--disable-gpu"],
  });

  const outputs = new Array(specs.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(CONCURRENCY, specs.length));

  const workers = Array.from({ length: workerCount }, async () => {
    // Reuse browser contexts per (dpr, isMobile, hasTouch) profile within each worker
    const pool = new Map();
    const getPageForProfile = async (dims) => {
      const key = `${dims.dpr}:${dims.isMobile ? 1 : 0}:${dims.hasTouch ? 1 : 0}`;
      let entry = pool.get(key);
      if (!entry) {
        const ctx = await browser.newContext({
          viewport: { width: dims.width, height: dims.height },
          deviceScaleFactor: dims.dpr,
          isMobile: dims.isMobile,
          hasTouch: dims.hasTouch,
        });
        const page = await ctx.newPage();
        entry = { ctx, page, width: dims.width, height: dims.height };
        pool.set(key, entry);
      } else if (entry.width !== dims.width || entry.height !== dims.height) {
        await entry.page.setViewportSize({ width: dims.width, height: dims.height });
        entry.width = dims.width;
        entry.height = dims.height;
      }
      return entry.page;
    };

    try {
      while (true) {
        if (guard.signal.aborted) return;
        const idx = nextIndex++;
        if (idx >= specs.length) return;

        const spec = specs[idx];
        const dims = parseSize(spec.size);
        const page = await getPageForProfile(dims);
        const url = pageToUrl(spec.page);

        await page.goto(url, { waitUntil: "load", timeout: 20000 });
        await waitForSettle(page, { waitFonts: true, frames: 2 });
        if (spec.wait > 0) {
          await page.waitForTimeout(spec.wait);
        }

        mkdirSync(dirname(resolve(spec.out)), { recursive: true });
        await page.screenshot({ path: spec.out, fullPage: spec.fullPage });
        outputs[idx] = spec.out;
      }
    } finally {
      for (const { ctx } of pool.values()) {
        await ctx.close().catch(() => {});
      }
    }
  });

  await Promise.all(workers);

  if (!guard.signal.aborted) {
    for (const out of outputs) {
      if (out) console.log(out);
    }
  }
} finally {
  guard.dispose();
  if (browser) {
    await browser.close().catch(() => {});
  }
}
