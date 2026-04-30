#!/usr/bin/env node

// ============================================================================
//  GEISSELE MOD1-A STOCK RADAR v2.0 — Direct Scraping (No API needed)
// ============================================================================
//
//  SETUP:
//    1. Install Node.js 18+ (https://nodejs.org)
//    2. Save this file as stock-monitor.mjs
//    3. Set your ntfy topic:
//         export NTFY_TOPIC="edgar-stock-alerts"
//    4. Run it:
//         node stock-monitor.mjs
//
//  OPTIONAL ENV VARS:
//    CHECK_INTERVAL_MINUTES  — minutes between sweeps (default: 5)
//    STAGGER_SECONDS         — delay between checks (default: 3)
//    COOLDOWN_MINUTES        — don't re-alert same product within N min (default: 60)
//    LOG_FILE                — path to log file (default: stock-monitor.log)
//
//  COST: $0. No API keys needed. Just Node.js and an internet connection.
//
// ============================================================================

import fs from "fs";

// ─── Configuration ───
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
const CHECK_INTERVAL = (parseInt(process.env.CHECK_INTERVAL_MINUTES) || 5) * 60 * 1000;
const STAGGER = (parseInt(process.env.STAGGER_SECONDS) || 5) * 1000;
const COOLDOWN = (parseInt(process.env.COOLDOWN_MINUTES) || 60) * 60 * 1000;
const LOG_FILE = process.env.LOG_FILE || "stock-monitor.log";

if (!NTFY_TOPIC) {
  console.warn("⚠️  NTFY_TOPIC not set — will log alerts but won't send push notifications.");
  console.warn('   Set with: export NTFY_TOPIC="your-topic-name"');
}

// ─── User-Agent rotation to avoid bot detection ───
const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
];
const randomUA = () => USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

// ─── Stock detection patterns per retailer ───
// IMPORTANT: Out-of-stock is checked FIRST. If ANY out-of-stock pattern matches,
// the product is considered OOS regardless of any in-stock signals elsewhere on page.
// In-stock only triggers if NONE of the OOS patterns matched.
const RETAILER_RULES = {
  geissele: {
    outOfStock: [
      /out\s*of\s*stock/i,
      /sold\s*out/i,
      /currently\s*unavailable/i,
      /availability.*unavailable/i,
      /notify\s*me/i,
      /email\s*when\s*available/i,
    ],
    inStock: [
      // More specific: look for add-to-cart in a button/form context
      /btn.*add.to.cart/i,
      /button.*add.to.cart/i,
      /class=".*add-to-cart/i,
      /id=".*addtocart/i,
      /"addToCart"/i,
      /"add_to_cart"/i,
      /availability.*in\s*stock/i,
    ],
  },
  eurooptic: {
    outOfStock: [
      /out\s*of\s*stock/i,
      /sold\s*out/i,
      /notify\s*me\s*when\s*available/i,
      /currently\s*unavailable/i,
      /backorder/i,
      /pre-?order/i,
      /email\s*when\s*available/i,
    ],
    inStock: [
      /btn.*add.to.cart/i,
      /button.*add.to.cart/i,
      /class=".*add-to-cart/i,
      /"addToCart"/i,
      /availability.*in\s*stock/i,
    ],
  },
  primaryarms: {
    outOfStock: [
      /out\s*of\s*stock/i,
      /sold\s*out/i,
      /notify\s*when\s*in\s*stock/i,
      /notify\s*me\s*when/i,
      /currently\s*unavailable/i,
      /unavailable/i,
      /email\s*when\s*available/i,
      /back\s*in\s*stock\s*alert/i,
      /"outOfStock"/i,
      /"out_of_stock"/i,
      /"availability":\s*"OutOfStock"/i,
      /"sold_out"\s*:\s*true/i,
    ],
    inStock: [
      // PA-specific: look for structured data or button classes, not bare text
      /"availability":\s*"InStock"/i,
      /"availability":\s*"https?:\/\/schema\.org\/InStock"/i,
      /"inStock"\s*:\s*true/i,
      /"in_stock"\s*:\s*true/i,
      /btn.*add.to.cart/i,
      /button[^>]*class="[^"]*add-to-cart/i,
      /data-action="add-to-cart"/i,
    ],
  },
};

function getRetailer(url) {
  if (url.includes("geissele.com")) return "geissele";
  if (url.includes("eurooptic.com")) return "eurooptic";
  if (url.includes("primaryarms.com")) return "primaryarms";
  return "unknown";
}

// ─── Price extraction ───
function extractPrice(html) {
  const match = html.match(/\$[\d,]+\.\d{2}/);
  return match ? match[0] : null;
}

// ─── Products to monitor ───
const PRODUCTS = [
  // Geissele direct
  { name: 'Geissele 14.5" Rifle', url: "https://geissele.com/superduty-mod1-rifle-14-5-556mm-black.html" },
  { name: 'Geissele 13.9" Rifle', url: "https://geissele.com/super-dutyr-mod1-a-rifle-13-9-5-56mm-black.html" },
  { name: 'Geissele 11.5" SBR', url: "https://geissele.com/super-dutyr-mod1-a-sbr-11-5-5-56mm-black.html" },
  { name: 'Geissele 11.5" Pistol', url: "https://geissele.com/super-dutyr-mod1-a-pistol-11-5-5-56mm-black.html" },
  { name: 'Geissele 12.5" Pistol', url: "https://geissele.com/super-dutyr-mod1-a-pistol-12-5-5-56mm-black.html" },
  // EuroOptic
  { name: 'EuroOptic 11.5" SBR', url: "https://www.eurooptic.com/geissele-super-duty-mod1-a-556mm-115-bbl-ambidextrous-black-sbr-nfa-08-691b" },
  { name: 'EuroOptic 12.5" Pistol', url: "https://www.eurooptic.com/geissele-super-duty-mod1-a-556mm-125-bbl-ambidextrous-black-pistol-08-673b" },
  { name: 'EuroOptic 12.5" SBR', url: "https://www.eurooptic.com/geissele-super-duty-mod1-a-556mm-ambidextrous-125-bbl-black-sbr-nfa-08-694b" },
  // Primary Arms
  { name: 'PA 16" Rifle', url: "https://www.primaryarms.com/geissele-super-duty-mod1-a-556-nato-rifle-16-black-no-mags" },
  { name: 'PA 14.5" Rifle', url: "https://www.primaryarms.com/geissele-super-duty-mod1-a-556-nato-rifle-145-pw-black-no-mags" },
  { name: 'PA 13.9" Rifle', url: "https://www.primaryarms.com/geissele-super-duty-mod1-a-556-nato-rifle-139-pw-black-no-mags" },
  { name: 'PA 11.5" Pistol', url: "https://www.primaryarms.com/geissele-super-duty-mod1-a-556-nato-ar-pistol-115-black-no-mags" },
  { name: 'PA 12.5" Pistol', url: "https://www.primaryarms.com/geissele-super-duty-mod1-a-556-nato-ar-pistol-125-black-no-mags" },
  { name: 'PA 11.5" SBR', url: "https://www.primaryarms.com/08-691B" },
];

// ─── State ───
const alertCooldowns = new Map();

// ─── Logging ───
function log(msg, level = "INFO") {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

// ─── Fetch a page with retries ───
async function fetchPage(url, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);

      const ua = randomUA();
      const resp = await fetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Accept-Encoding": "gzip, deflate, br",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          "Upgrade-Insecure-Requests": "1",
          DNT: "1",
          Connection: "keep-alive",
        },
        redirect: "follow",
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    } catch (err) {
      if (attempt < retries) {
        // Exponential backoff with jitter
        const delay = (2000 * Math.pow(2, attempt)) + Math.random() * 1000;
        await sleep(delay);
        continue;
      }
      throw err;
    }
  }
}

// ─── Check a single product ───
async function checkProduct(product) {
  try {
    const html = await fetchPage(product.url);
    const retailer = getRetailer(product.url);
    const rules = RETAILER_RULES[retailer];

    if (!rules) {
      return { inStock: false, statusText: "Unknown retailer", price: null, error: null };
    }

    // Check for out-of-stock indicators FIRST — these always win
    for (const pattern of rules.outOfStock) {
      if (pattern.test(html)) {
        return { inStock: false, statusText: "Out of Stock", price: extractPrice(html), error: null, matchedPattern: pattern.toString() };
      }
    }

    // Only check for in-stock if NO out-of-stock signals were found
    for (const pattern of rules.inStock) {
      if (pattern.test(html)) {
        return { inStock: true, statusText: "IN STOCK", price: extractPrice(html), error: null, matchedPattern: pattern.toString() };
      }
    }

    // No signals at all — don't assume in stock
    return { inStock: false, statusText: "No clear signal (assuming OOS)", price: null, error: null };
  } catch (err) {
    return { inStock: false, statusText: "Fetch failed", price: null, error: err.message };
  }
}

// ─── Send push notification via ntfy ───
async function sendNotification(product, result) {
  if (!NTFY_TOPIC) return;
  try {
    await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, {
      method: "POST",
      headers: {
        Title: `🚨 IN STOCK: ${product.name}`,
        Priority: "urgent",
        Tags: "rotating_light",
        Click: product.url,
      },
      body: `${result.price ? `Price: ${result.price}\n` : ""}${product.url}`,
    });
    log(`📱 Notification sent for ${product.name}`);
  } catch (err) {
    log(`Failed to send notification: ${err.message}`, "ERROR");
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Run one full sweep ───
async function runSweep() {
  const start = Date.now();
  log(`━━━ Sweep: ${PRODUCTS.length} products ━━━`);

  let inStockCount = 0;
  let errorCount = 0;

  for (let i = 0; i < PRODUCTS.length; i++) {
    const product = PRODUCTS[i];
    const result = await checkProduct(product);

    if (result.error) {
      log(`  ⚠ [${i + 1}/${PRODUCTS.length}] ${product.name} — ${result.error}`, "WARN");
      errorCount++;
    } else if (result.inStock) {
      inStockCount++;
      log(`  🚨 [${i + 1}/${PRODUCTS.length}] ${product.name} — IN STOCK! ${result.price || ""}`, "ALERT");

      const lastAlert = alertCooldowns.get(product.url) || 0;
      if (Date.now() - lastAlert > COOLDOWN) {
        await sendNotification(product, result);
        alertCooldowns.set(product.url, Date.now());
      } else {
        const mins = Math.ceil((COOLDOWN - (Date.now() - lastAlert)) / 60000);
        log(`    ⏳ Cooldown (${mins}m left), skipping notification`);
      }
    } else {
      log(`  ✗ [${i + 1}/${PRODUCTS.length}] ${product.name} — ${result.statusText}`);
    }

    if (i < PRODUCTS.length - 1) await sleep(STAGGER);
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  log(`━━━ Done: ${inStockCount} in stock, ${errorCount} errors, ${elapsed}s ━━━`);
}

// ─── Main ───
async function main() {
  console.log("");
  console.log("╔══════════════════════════════════════════════════╗");
  console.log("║   GEISSELE MOD1-A STOCK RADAR v2.0              ║");
  console.log("║   Direct scraping · No API key required          ║");
  console.log("║   15 products · 3 retailers · $0 cost            ║");
  console.log("╚══════════════════════════════════════════════════╝");
  console.log("");
  log(`Check every ${CHECK_INTERVAL / 60000}m | Stagger ${STAGGER / 1000}s | Cooldown ${COOLDOWN / 60000}m`);
  log(`Notifications: ${NTFY_TOPIC ? `ntfy.sh/${NTFY_TOPIC}` : "DISABLED"}`);
  log(`Log: ${LOG_FILE}`);
  console.log("");

  await runSweep();

  log(`Next sweep in ${CHECK_INTERVAL / 60000} minutes...`);
  setInterval(async () => {
    await runSweep();
    log(`Next sweep in ${CHECK_INTERVAL / 60000} minutes...`);
  }, CHECK_INTERVAL);
}

process.on("SIGINT", () => { log("Shutting down..."); process.exit(0); });
process.on("SIGTERM", () => { log("Shutting down..."); process.exit(0); });

main().catch((err) => { log(`Fatal: ${err.message}`, "ERROR"); process.exit(1); });
