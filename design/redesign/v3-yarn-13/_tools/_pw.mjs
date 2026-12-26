// Shared Playwright / Chromium discovery, timeout guard, settle wait, and bounded worker pool
// for design/redesign/v3-yarn-13/_tools/*.mjs
import { createRequire } from "module";
import { existsSync, readdirSync, statSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";
import { pathToFileURL } from "url";

const require = createRequire(import.meta.url);

function tryResolvePlaywright(fromDir) {
  const localReq = fromDir ? createRequire(join(resolve(fromDir), "_noop.js")) : require;
  for (const pkg of ["playwright-core", "playwright"]) {
    try {
      return localReq.resolve(pkg);
    } catch {
      // keep looking
    }
  }
  return null;
}

export function resolvePlaywrightCore() {
  if (process.env.PW_CORE) {
    if (!existsSync(process.env.PW_CORE)) {
      throw new Error(`PW_CORE does not exist: ${process.env.PW_CORE}`);
    }
    return process.env.PW_CORE;
  }

  // 1. Standard Node resolution from this tool's location and CWD
  for (const dir of [null, process.cwd()]) {
    const hit = tryResolvePlaywright(dir);
    if (hit) return hit;
  }

  const home = process.env.HOME || homedir();

  // 2. npm _npx cache (prefer newest install)
  const npxDir = join(home, ".npm", "_npx");
  if (existsSync(npxDir)) {
    const candidates = [];
    for (const entry of readdirSync(npxDir)) {
      const candidate = join(npxDir, entry, "node_modules", "playwright-core");
      if (existsSync(join(candidate, "package.json"))) {
        let mtime = 0;
        try {
          mtime = statSync(join(candidate, "package.json")).mtimeMs;
        } catch {
          // ignore
        }
        candidates.push({ path: candidate, mtime });
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    if (candidates.length) return candidates[0].path;
  }

  // 3. Common global node_modules locations
  const globalRoots = [
    join(home, "Library", "pnpm", "global"),
    join(home, ".local", "share", "pnpm", "global"),
    "/opt/homebrew/lib/node_modules",
    "/usr/local/lib/node_modules",
  ];
  for (const root of globalRoots) {
    if (!existsSync(root)) continue;
    const direct = join(root, "playwright-core");
    if (existsSync(join(direct, "package.json"))) return direct;
    try {
      for (const sub of readdirSync(root)) {
        const nested = join(root, sub, "node_modules", "playwright-core");
        if (existsSync(join(nested, "package.json"))) return nested;
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  throw new Error(
    "Could not locate playwright-core. Install playwright-core or set PW_CORE=/path/to/playwright-core.",
  );
}

export function loadPlaywright() {
  const pwPath = resolvePlaywrightCore();
  return require(pwPath);
}

function parseRevision(dirName, prefix) {
  const num = Number.parseInt(dirName.slice(prefix.length), 10);
  return Number.isFinite(num) ? num : -1;
}

const HEADLESS_SHELL_CANDIDATES = [
  "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  "chrome-headless-shell-mac-x64/chrome-headless-shell",
  "chrome-mac-arm64/headless_shell",
  "chrome-mac/headless_shell",
  "chrome-headless-shell-linux64/chrome-headless-shell",
  "chrome-linux/headless_shell",
  "chrome-win/headless_shell.exe",
];

const CHROMIUM_CANDIDATES = [
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  "chrome-linux/chrome",
  "chrome-win/chrome.exe",
];

export function findChromiumExecutable(chromium) {
  for (const envKey of ["CHROME", "CHROME_SHELL"]) {
    const val = process.env[envKey];
    if (val) {
      if (!existsSync(val)) {
        throw new Error(`${envKey} does not exist: ${val}`);
      }
      return val;
    }
  }

  const home = process.env.HOME || homedir();
  const cacheDirs = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") {
    cacheDirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  cacheDirs.push(join(home, "Library", "Caches", "ms-playwright"));
  cacheDirs.push(join(home, ".cache", "ms-playwright"));

  // Prefer latest installed chromium_headless_shell-* (numeric revision sort)
  for (const cache of cacheDirs) {
    if (!existsSync(cache)) continue;
    const prefix = "chromium_headless_shell-";
    const shells = readdirSync(cache)
      .filter((d) => d.startsWith(prefix))
      .sort((a, b) => parseRevision(b, prefix) - parseRevision(a, prefix));
    for (const dir of shells) {
      for (const rel of HEADLESS_SHELL_CANDIDATES) {
        const bin = join(cache, dir, rel);
        if (existsSync(bin)) return bin;
      }
    }
  }

  // Fallback to Playwright's own resolved executable if present
  try {
    const pwExe = chromium?.executablePath?.();
    if (pwExe && existsSync(pwExe)) return pwExe;
  } catch {
    // ignore
  }

  // Fallback to latest full chromium-* in ms-playwright cache
  for (const cache of cacheDirs) {
    if (!existsSync(cache)) continue;
    const prefix = "chromium-";
    const browsers = readdirSync(cache)
      .filter((d) => d.startsWith(prefix))
      .sort((a, b) => parseRevision(b, prefix) - parseRevision(a, prefix));
    for (const dir of browsers) {
      for (const rel of CHROMIUM_CANDIDATES) {
        const bin = join(cache, dir, rel);
        if (existsSync(bin)) return bin;
      }
    }
  }

  return undefined;
}

export function parseArg(argv, flag, fallback = undefined) {
  const eqPrefix = `${flag}=`;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === flag && i + 1 < argv.length) return argv[i + 1];
    if (token.startsWith(eqPrefix)) return token.slice(eqPrefix.length);
  }
  return fallback;
}

export function parseIntArg(argv, flag, fallback, { min = 0 } = {}) {
  const raw = parseArg(argv, flag, null);
  if (raw === null || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`Invalid value for ${flag}: ${raw}`);
  }
  return n;
}

export function dirToBaseUrl(dirPath) {
  const href = pathToFileURL(resolve(dirPath)).href;
  return href.endsWith("/") ? href : `${href}/`;
}

/**
 * Built-in timeout + signal guard using AbortSignal.timeout so callers never need
 * FD-leaking `(sleep N; kill $pid) &` shell watchdogs.
 */
export function createTimeoutGuard({ timeoutMs = 120_000, getBrowser, label = "audit" } = {}) {
  const controller = new AbortController();
  let shuttingDown = false;
  let timeoutSignal = null;

  const shutdown = async (reason, exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    controller.abort(new Error(reason));
    console.error(`[${label}] ${reason}`);

    // Hard exit fallback in case browser.close() stalls on a wedged Chromium process
    const forceExit = setTimeout(() => process.exit(exitCode), 3000);
    forceExit.unref();

    try {
      const browser = getBrowser?.();
      if (browser) await browser.close();
    } catch {
      // ignore close errors during timeout/signal shutdown
    }
    clearTimeout(forceExit);
    process.exit(exitCode);
  };

  const onTimeout = () => {
    void shutdown(`timed out after ${timeoutMs}ms (--timeout-ms)`, 124);
  };
  const onSigInt = () => {
    void shutdown("interrupted (SIGINT)", 130);
  };
  const onSigTerm = () => {
    void shutdown("terminated (SIGTERM)", 143);
  };

  if (timeoutMs > 0) {
    timeoutSignal = AbortSignal.timeout(timeoutMs);
    timeoutSignal.addEventListener("abort", onTimeout, { once: true });
  }
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  return {
    signal: controller.signal,
    dispose() {
      if (timeoutSignal) {
        timeoutSignal.removeEventListener("abort", onTimeout);
        timeoutSignal = null;
      }
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    },
  };
}

/**
 * Wait cleanly for web fonts and layout/ResizeObserver paint settle (2× rAF)
 * instead of hardcoded sleep calls.
 */
export async function waitForSettle(page, { waitFonts = true, fontTimeoutMs = 1500, frames = 2 } = {}) {
  await page.evaluate(
    async ({ waitFonts, fontTimeoutMs, frames }) => {
      if (waitFonts && document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise((r) => setTimeout(r, fontTimeoutMs)),
        ]);
      }
      for (let i = 0; i < frames; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    },
    { waitFonts, fontTimeoutMs, frames },
  );
}

/**
 * Bounded worker pool preserving input order in the returned array.
 */
export async function runPool(items, concurrency, workerFn, signal) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (signal?.aborted) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await workerFn(items[idx], idx);
    }
  });

  await Promise.all(workers);
  return results;
}
