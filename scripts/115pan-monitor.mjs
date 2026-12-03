import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const url = 'https://115.com/life/mine/vip';
const sender = 'notify@jvecloud.com';
const recipient = 'jerry.z.g.tang@outlook.com';

// Notify when a plan offering more than this much storage appears.
const thresholdTb = 50;

// Keep only storage capacities above the threshold, keyed by their
// human-readable label so that a repeated capacity is not reported twice.
// `titles` are the "VIP 服务" plan-card titles (e.g. "1年VIP+50TB"); the
// marketing copy elsewhere on the page is deliberately not inspected.
export function findLargePlans(titles) {
  if (!Array.isArray(titles)) throw new Error('No plan list to inspect');

  const seen = new Set();
  for (const title of titles) {
    if (typeof title !== 'string') continue;
    const re = /(\d+(?:\.\d+)?)\s*(PB|TB)/gi;
    let match;
    while ((match = re.exec(title)) !== null) {
      const value = Number(match[1]);
      if (!Number.isFinite(value)) continue;
      const unit = match[2].toUpperCase();
      const tb = unit === 'PB' ? value * 1024 : value;
      if (tb <= thresholdTb) continue;
      seen.add(`${match[1]}${unit}`);
    }
  }
  return [...seen].sort();
}

async function inspect() {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    chromiumSandbox: true,
    timeout: 12000,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'CREDENTIALS_DIRECTORY')),
  });
  try {
    const page = await browser.newPage({ locale: 'zh-CN' });
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    if (!response?.ok() || new URL(page.url()).hostname !== '115.com' ||
        new URL(page.url()).pathname !== '/life/mine/vip') {
      throw new Error('Public VIP catalog did not open');
    }
    // The catalog is a client-rendered app behind a short access check. Inspect
    // only the "VIP 服务" purchase cards (each card's plan title, e.g.
    // "1年VIP+50TB"), not the marketing copy elsewhere on the page; wait until
    // the cards have rendered.
    await page.waitForFunction(() =>
      document.querySelectorAll('.vip-product-card').length > 0,
    undefined, { timeout: 30000 });
    const titles = await page.evaluate(() =>
      [...document.querySelectorAll('.vip-product-card')]
        .filter(el => el.getClientRects().length)
        .map(el => el.querySelector(':scope > .relative')?.firstElementChild?.innerText.trim() ?? ''));
    return findLargePlans(titles);
  } finally {
    await browser.close();
  }
}

async function send(subject, body) {
  const { default: nodemailer } = await import('nodemailer');
  const password = await readFile(join(process.env.CREDENTIALS_DIRECTORY, 'smtp-password'), 'utf8');
  const smtp = nodemailer.createTransport({
    host: 'smtpdm.aliyun.com', port: 465, secure: true,
    auth: { user: sender, pass: password },
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
  });
  const result = await smtp.sendMail({ from: sender, to: recipient, subject, text: body });
  if (result.accepted.length !== 1) throw new Error('SMTP recipient not accepted');
}

async function main() {
  const checkOnly = process.argv[2] === '--check';
  let current;
  let error;
  try {
    current = await inspect();
  } catch (e) {
    error = e instanceof Error ? e.message.split('\n')[0] : 'Unknown catalog failure';
  }
  if (checkOnly) {
    console.log(JSON.stringify(error ? { error } : { offers: current }));
    if (error) process.exitCode = 1;
    return;
  }

  const path = join(process.env.STATE_DIRECTORY, 'status.json');
  const previous = await readFile(path, 'utf8').then(JSON.parse).catch(e => {
    if (e.code === 'ENOENT') return {};
    throw e;
  });
  const now = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
  }).format(new Date());

  // A missing offer list means this is the very first run: record a baseline
  // instead of reporting every currently-listed large plan as newly appeared.
  const previousOffers = Array.isArray(previous.offers) ? previous.offers : null;
  if (error) {
    console.error(`Catalog check failed: ${error}`);
    if (!previous.error) {
      await send('115 Pan catalog monitor: check failed',
        `The public 115 VIP catalog could not be verified. This does not establish availability.\n${error}\n${now} (Beijing)\n${url}`);
    }
    process.exitCode = 1;
  } else if (previousOffers === null) {
    console.log(`Public catalog checked: baseline recorded, ${current.length} plan(s) above ${thresholdTb} TB.`);
  } else {
    const added = current.filter(item => !previousOffers.includes(item));
    console.log(`Public catalog checked: ${current.length} plan(s) above ${thresholdTb} TB, ${added.length} new.`);
    if (added.length) {
      await send(`115 Pan: a plan above ${thresholdTb} TB appeared`,
        `A 115 VIP plan larger than ${thresholdTb} TB is now available:\n\n` +
        `New plan(s):\n${added.join('\n')}\n\n` +
        `All matching plan(s): ${current.join(', ') || '(none)'}\n\n` +
        `${now} (Beijing)\n${url}`);
    }
  }

  // Keep the last successful offer list through transient catalog failures.
  await writeFile(`${path}.tmp`, JSON.stringify({
    offers: error ? previousOffers : current, error: Boolean(error),
  }), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    const status = e.responseCode ?? e.code;
    console.error(`Monitor could not complete${status ? ` (${status})` : ''}.`);
    process.exitCode = 1;
  });
}
