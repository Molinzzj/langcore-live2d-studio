import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.QA_PORT || 4173);
const BASE_URL = `http://127.0.0.1:${PORT}/`;
// Default to a machine-neutral temp dir; override with QA_OUT_DIR.
const OUT_DIR = process.env.QA_OUT_DIR || path.join(os.tmpdir(), 'live2d-qa');

const EDGE_PATH =
  process.env.QA_BROWSER_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

// Upstream v1.1.0 added first-visit modals (BGM consent, QQ support, studio tour).
// Seed their localStorage flags before app boot so no modal intercepts QA clicks.
const FIRST_VISIT_FLAGS = {
  'live2d-studio-bgm-consent': 'off',
  'live2d-studio-qq-support-seen': '1',
  'live2d-studio-tour-done': '1',
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for preview server at ${url}`);
}

function isLocalOrInlineUrl(rawUrl) {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return true;
  try {
    const u = new URL(rawUrl);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

async function attachDiagnostics(page, report) {
  // On static vite preview, dev-only /api/pet/status is absent; stub it cleanly so consoleErrors === 0
  await page.route('**/api/pet/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ available: false, open: false, connected: false }),
    }),
  );
  // The live online-count endpoint is served by the Cloudflare Worker, not vite preview.
  await page.route('**/api/presence', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0 }),
    }),
  );
  page.on('pageerror', (err) => {
    report.pageErrors.push(String(err?.message || err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      report.consoleErrors.push(msg.text());
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      report.failedRequests.push(`${res.status()} ${res.url()}`);
    }
  });
  page.on('requestfailed', (req) => {
    report.failedRequests.push(`FAILED ${req.url()} (${req.failure()?.errorText || 'unknown'})`);
  });
  page.on('request', (req) => {
    const url = req.url();
    if (!isLocalOrInlineUrl(url)) {
      report.externalRequests.push(url);
    }
  });
}

async function dismissGuidePopover(page) {
  const closeBtn = page.locator('button[aria-label="关闭"], button[aria-label="Close"], button:has-text("×")').first();
  if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
    await closeBtn.click().catch(() => {});
    await delay(150);
  }
}

async function clickByText(page, candidates) {
  for (const label of candidates) {
    const loc = page.getByRole('button', { name: label }).first();
    if ((await loc.count()) > 0 && (await loc.isVisible())) {
      await loc.click();
      return true;
    }
  }
  for (const label of candidates) {
    const loc = page.getByText(label, { exact: false }).first();
    if ((await loc.count()) > 0 && (await loc.isVisible())) {
      await loc.click();
      return true;
    }
  }
  return false;
}

async function main() {
  if (!fs.existsSync(EDGE_PATH)) {
    throw new Error(`Browser binary not found at ${EDGE_PATH}`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const server = spawn(
    process.execPath,
    [viteBin, 'preview', '--config', 'config/vite.config.ts', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let browser;
  const report = {
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    externalRequests: [],
    screenshots: [],
  };

  try {
    await waitForServer(BASE_URL);

    browser = await chromium.launch({
      executablePath: EDGE_PATH,
      headless: true,
      args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
    });

    // 1. Desktop 1440x900
    const desktopCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    // Upstream v1.1.0 asks for consent before playing background music / shows the QQ
    // support dialog and studio tour on first visit. Seed the flags before app boot so
    // no modal intercepts QA clicks.
    await desktopCtx.addInitScript((flags) => {
      for (const [key, value] of Object.entries(flags)) {
        window.localStorage.setItem(key, value);
      }
    }, FIRST_VISIT_FLAGS);
    const page = await desktopCtx.newPage();
    await attachDiagnostics(page, report);

    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('canvas', { timeout: 15000 });
    await dismissGuidePopover(page);
    await delay(800);

    // Check WebGL2 context health
    const hasCanvasPixels = await page.evaluate(() => {
      const c = document.querySelector('canvas');
      return Boolean(c && c.width > 0 && c.height > 0);
    });
    if (!hasCanvasPixels) {
      throw new Error('WebGL canvas has zero dimensions on desktop');
    }

    const shot = async (name) => {
      const p = path.join(OUT_DIR, name);
      await page.screenshot({ path: p });
      report.screenshots.push(p);
    };

    await shot('desktop_neutral.png');

    await clickByText(page, ['狡黠坏笑', 'Mischievous']);
    await delay(500);
    await shot('desktop_mischievous.png');

    await clickByText(page, ['灵感爆发', 'Idea!']);
    await delay(500);
    await shot('desktop_starry_idea.png');

    await page.evaluate(() => {
      const demo = window.__studioDemo;
      if (!demo) throw new Error('__studioDemo bridge missing');
      demo.setMockTracking({
        enabled: true,
        params: {
          ParamAngleX: 28,
          ParamAngleY: 12,
          ParamAngleZ: 10,
          ParamBodyAngleZ: 10,
          ParamMouthOpenY: 0.9,
          ParamMouthForm: 0.45,
          ParamEyeLOpen: 1,
          ParamEyeROpen: 1,
        },
      });
    });
    await delay(600);
    await shot('desktop_extreme_right.png');

    await page.evaluate(() => {
      window.__studioDemo.setMockTracking({
        enabled: true,
        params: {
          ParamAngleX: -28,
          ParamAngleY: -10,
          ParamAngleZ: -10,
          ParamBodyAngleZ: -10,
          ParamMouthOpenY: 0.72,
          ParamMouthFunnel: 0.92,
          ParamMouthPucker: 0.65,
          ParamEyeLOpen: 1,
          ParamEyeROpen: 1,
        },
      });
    });
    await delay(600);
    await shot('desktop_extreme_left_pout.png');

    await desktopCtx.close();

    // 2. Mobile 390x844
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await mobileCtx.addInitScript((flags) => {
      for (const [key, value] of Object.entries(flags)) {
        window.localStorage.setItem(key, value);
      }
    }, FIRST_VISIT_FLAGS);
    const mPage = await mobileCtx.newPage();
    await attachDiagnostics(mPage, report);

    await mPage.goto(BASE_URL, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('canvas', { timeout: 15000 });
    await dismissGuidePopover(mPage);
    await delay(800);

    const mShot = async (name) => {
      const p = path.join(OUT_DIR, name);
      await mPage.screenshot({ path: p });
      report.screenshots.push(p);
    };

    await mShot('mobile_home.png');

    await clickByText(mPage, ['表情', 'Expressions']);
    await delay(500);
    await mShot('mobile_expr_sheet.png');

    await mobileCtx.close();

    console.log(
      JSON.stringify(
        {
          pageErrors: report.pageErrors.length,
          consoleErrors: report.consoleErrors.length,
          failedRequests: report.failedRequests.length,
          externalRequests: report.externalRequests.length,
          details: report,
        },
        null,
        2,
      ),
    );

    if (
      report.pageErrors.length > 0 ||
      report.consoleErrors.length > 0 ||
      report.failedRequests.length > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (!server.killed) server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
