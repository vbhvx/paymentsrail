/**
 * `npm run screenshots`: Playwright screenshots of the landing page and every console screen against a
 * running, seeded `npm run dev` stack. Playwright is not a dependency of this repo; point PLAYWRIGHT_DIR at
 * an installed copy (default: ../39_Shipshape/node_modules/playwright). Writes docs/screenshots/*.png and
 * fails if any page logs a console error or fails a request.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./stack.js";

const base = process.env.RAIL_API ?? "http://127.0.0.1:8601";
const token = process.env.ADMIN_TOKEN ?? "dev-admin";
const pwDir = resolve(process.env.PLAYWRIGHT_DIR ?? join(ROOT, "../39_Shipshape/node_modules/playwright"));
const { chromium } = (await import(pathToFileURL(join(pwDir, "index.mjs")).href)) as { chromium: any };
const out = join(ROOT, "docs", "screenshots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const problems: string[] = [];
const watch = (page: any, label: string) => {
  page.on("console", (m: any) => m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text()) && problems.push(`${label}: console error ${m.text()}`));
  page.on("pageerror", (e: Error) => problems.push(`${label}: page error ${e.message}`));
  page.on("response", (r: any) => r.status() >= 400 && problems.push(`${label}: ${r.status()} ${r.url()}`));
};

// Landing, desktop and phone.
for (const [name, vp] of [["landing-desktop", { width: 1440, height: 900 }], ["landing-mobile", { width: 390, height: 844 }]] as const) {
  const ctx = await browser.newContext({ viewport: vp });
  const page = await ctx.newPage();
  watch(page, name);
  await page.goto(`${base}/`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(out, `${name}-top.png`) });
  // Scroll through so scroll-driven reveals run, then take the whole page.
  const h = (await page.evaluate(() => (globalThis as any).document.documentElement.scrollHeight)) as number;
  for (let y = 0; y < h; y += 500) {
    await page.evaluate((yy: number) => (globalThis as any).scrollTo(0, yy), y);
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(600);
  // One viewport per section, so pinned and scroll-driven sections are seen as a visitor sees them.
  for (const id of ["guarantees", "drills", "numbers", "design", "limits"]) {
    await page.evaluate((i: string) => (globalThis as any).document.getElementById(i).scrollIntoView(), id);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(out, `${name}-${id}.png`) });
  }
  await page.evaluate(() => (globalThis as any).scrollTo(0, 0));
  await page.screenshot({ path: join(out, `${name}-full.png`), fullPage: true });
  await ctx.close();
}

// Console: sign in through the form, then every screen.
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
watch(page, "console");
await page.goto(`${base}/console/`, { waitUntil: "networkidle" });
await page.screenshot({ path: join(out, "console-signin.png") });
await page.fill('input[type="password"]', token);
await page.click('button[type="submit"]');
await page.waitForSelector("text=Invariant checker");
await page.waitForTimeout(500);
await page.screenshot({ path: join(out, "console-overview.png") });
const shots: Array<[string, string, string]> = [
  ["payments", "#/payments", "table"],
  ["deliveries", "#/deliveries", "table"],
  ["reconciliation", "#/reconciliation", "h2:has-text(\"Mismatches\")"],
  ["merchants", "#/merchants", "table"],
];
for (const [name, hash, wait] of shots) {
  await page.evaluate((h: string) => ((globalThis as any).location.hash = h), hash);
  await page.waitForSelector(wait);
  await page.waitForTimeout(400);
  if (name === "merchants") {
    await page.click('button:has-text("New key")'); // issues a key; the secret appears once in the status note
    await page.waitForSelector('[role="status"] .mono');
    const shown = await page.textContent('[role="status"] .mono');
    if (!/^prk_[a-z0-9]{12}_/.test(shown ?? "")) problems.push(`merchants: unexpected key text ${shown}`);
    await page.waitForTimeout(400);
  }
  await page.screenshot({ path: join(out, `console-${name}.png`), fullPage: true });
}
// A payment with a refund, its ledger entries and its deliveries.
await page.evaluate(() => ((globalThis as any).location.hash = "#/payments"));
await page.waitForSelector("table a");
const detail = (await page.evaluate(async (t: string) => {
  const r = await fetch("/admin/payments?status=succeeded&limit=100", { headers: { authorization: `Bearer ${t}` } });
  const rows = ((await r.json()) as { data: Array<{ id: string; refunded_minor: number }> }).data as Array<{ id: string; refunded_minor: number }>;
  return (rows.find((p) => p.refunded_minor > 0) ?? rows[0]!).id;
}, token)) as string;
await page.evaluate((id: string) => ((globalThis as any).location.hash = `#/payments/${id}`), detail);
await page.waitForSelector("text=Ledger entries");
await page.waitForTimeout(400);
await page.screenshot({ path: join(out, "console-payment-detail.png"), fullPage: true });
await ctx.close();

// Console on a phone.
const m = await browser.newContext({ viewport: { width: 390, height: 844 } });
const mp = await m.newPage();
watch(mp, "console-mobile");
await mp.goto(`${base}/console/`);
await mp.evaluate((t: string) => (globalThis as any).sessionStorage.setItem("rail.operatorToken", t), token);
await mp.goto(`${base}/console/#/payments`);
await mp.reload({ waitUntil: "networkidle" });
await mp.waitForSelector("table");
await mp.screenshot({ path: join(out, "console-payments-mobile.png") });
await m.close();

await browser.close();
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`screenshots in ${out}`);
