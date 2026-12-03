import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const url = 'https://b.quark.cn/apps/qkvip/routes/index';
const sender = 'notify@jvecloud.com';
const recipient = 'jerry.z.g.tang@outlook.com';

// The membership page is a client-rendered mini-app, so curl only yields an
// empty shell; render it in headless Chromium and snapshot the visible prices.
//
// The "¥" glyph and its number sit in separate text nodes (e.g. "¥" then
// "5.8"), so a per-text-node match would miss them. Instead we collect the
// innermost element whose text carries a "¥<number>", which reassembles each
// price like "¥ 5.8". This deliberately skips volatile copy such as the
// "N天HH:MM:SS后失效" coupon countdown and the "超级会员有效时间：…" expiry
// line (neither contains a ¥), so a snapshot diff reports real price/catalog
// changes rather than an ever-changing timer.
export function snapshot(tokens) {
  const prices = tokens
    .filter(token => typeof token === 'string')
    .map(token => token.normalize('NFKC')
      .replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/\n+/g, ' ').trim())
    .filter(token => /\u00a5\s?\d/.test(token))
    .map(token => token.replace(/\s*\u00a5\s*/g, '\u00a5'));

  if (prices.length === 0) {
    throw new Error('Public pricing did not load');
  }
  return [...new Set(prices)].sort();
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
    if (!response?.ok() || new URL(page.url()).hostname !== 'b.quark.cn') {
      throw new Error('Public pricing page did not open');
    }
    await page.waitForFunction(() => /\u00a5\s?\d/.test(document.body.innerText),
      undefined, { timeout: 30000 });
    return snapshot(await page.evaluate(() => {
      const out = new Set();
      for (const el of document.querySelectorAll('body *')) {
        const text = el.textContent || '';
        if (!/\u00a5\s?\d/.test(text)) continue;
        // Keep only the innermost element: skip any that has a child carrying a price.
        let childHasPrice = false;
        for (const child of el.children) {
          if (/\u00a5\s?\d/.test(child.textContent || '')) { childHasPrice = true; break; }
        }
        if (childHasPrice) continue;
        if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
        const normalized = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
        if (normalized.length <= 60) out.add(normalized);
      }
      return [...out];
    }));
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
  const dumpOnly = process.argv[2] === '--dump';
  let current;
  let error;
  try {
    current = await inspect();
  } catch (e) {
    error = e instanceof Error ? e.message.split('\n')[0] : 'Unknown catalog failure';
  }
  if (checkOnly || dumpOnly) {
    console.log(JSON.stringify(error ? { error } : { snapshot: current }, null, dumpOnly ? 2 : 0));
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

  // A missing snapshot means this is the very first run: record a baseline
  // instead of reporting the whole price list as new.
  const previousSnapshot = Array.isArray(previous.snapshot) ? previous.snapshot : null;
  if (error) {
    console.error(`Pricing check failed: ${error}`);
    if (!previous.error) {
      await send('Quark Pan pricing monitor: check failed',
        `The public Quark membership pricing could not be verified. This does not establish availability.\n${error}\n${now} (Beijing)\n${url}`);
    }
    process.exitCode = 1;
  } else if (previousSnapshot === null) {
    console.log(`Public pricing checked: baseline recorded with ${current.length} price node(s).`);
  } else {
    const added = current.filter(item => !previousSnapshot.includes(item));
    const removed = previousSnapshot.filter(item => !current.includes(item));
    console.log(`Public pricing checked: ${current.length} price node(s), ${added.length} added, ${removed.length} removed.`);
    if (added.length || removed.length) {
      await send('Quark Pan pricing changed',
        'The public Quark membership pricing changed:\n\n' +
        (added.length ? `Added:\n${added.join('\n')}\n\n` : '') +
        (removed.length ? `Removed:\n${removed.join('\n')}\n\n` : '') +
        `Current prices: ${current.join(', ')}\n\n` +
        `${now} (Beijing)\n${url}`);
    }
  }

  // Keep the last successful snapshot through transient catalog failures.
  await writeFile(`${path}.tmp`, JSON.stringify({
    snapshot: error ? previousSnapshot : current, error: Boolean(error),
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
