import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const url = 'https://yun.123pan.cn/member?tabKey=1&productKey=vip&source_page=vip_center';
const sender = 'notify@jvecloud.com';
const recipient = 'jerry.z.g.tang@outlook.com';
const capacityHeading = '\u81ea\u7528\u7a7a\u95f4\u5bb9\u91cf';
const price = /\u00a5\s*\d/;
const flow = /\u6d41\u91cf|\u5e26\u5bbd/;
const unavailable = /\u5df2\u4e0b\u67b6|\u5df2\u552e\u7f44|\u6682\u672a\u5f00\u552e|\u5373\u5c06\u4e0a\u67b6|\u656c\u8bf7\u671f\u5f85|\u9884\u544a/;
const capacity = /(\d+(?:\.\d+)?)\s*(PB|TB)(?![a-z0-9])/gi;

// A capacity is "large" when it is any PB size or 100 TB and above.
function largeCapacity(text) {
  for (const match of text.matchAll(capacity)) {
    const tb = match[2].toUpperCase() === 'PB' ? Number(match[1]) * 1024 : Number(match[1]);
    if (tb >= 100) return true;
  }
  return false;
}

export function findOffers(cards) {
  const normalized = cards.map(card => ({ ...card, text: card.text.normalize('NFKC').trim() }))
    .filter(card => price.test(card.text));
  if (!normalized.some(card => card.kind === 'package') ||
      !normalized.some(card => card.heading === capacityHeading)) {
    throw new Error('Public package or storage cards did not load');
  }

  return [...new Set(normalized.filter(({ heading, text, disabled }) => {
    if (disabled || unavailable.test(text) || flow.test(heading)) return false;
    return text.split('\n').some(line => !flow.test(line) && largeCapacity(line));
  }).map(card => card.text))];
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
    if (!response?.ok() || new URL(page.url()).hostname !== 'yun.123pan.cn' ||
        new URL(page.url()).pathname !== '/member') {
      throw new Error('Public catalog did not open');
    }
    await page.waitForFunction(heading => {
      const section = [...document.querySelectorAll('h3')]
        .find(el => el.innerText.trim() === heading)?.closest('section');
      return !!section?.querySelector('[class*="timeItem___"]') &&
        !!document.querySelector('button[class*="packageCard___"]');
    }, capacityHeading, { timeout: 20000 });
    return findOffers(await page.evaluate(() =>
      [...document.querySelectorAll('button[class*="packageCard___"], [class*="timeItem___"]')]
        .filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
        .map(el => ({
          kind: el.matches('button[class*="packageCard___"]') ? 'package' : 'other',
          heading: el.closest('section')?.querySelector('h3')?.innerText.trim() ?? '',
          text: el.innerText,
          disabled: el.matches(':disabled, [aria-disabled="true"]'),
        }))));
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
  let offers;
  let error;
  try {
    offers = await inspect();
  } catch (e) {
    error = e instanceof Error ? e.message.split('\n')[0] : 'Unknown catalog failure';
  }
  if (checkOnly) {
    console.log(JSON.stringify(error ? { error } : { offers }));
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

  const previousOffers = Array.isArray(previous.offers) ? previous.offers : [];
  if (error) {
    console.error(`Catalog check failed: ${error}`);
    if (!previous.error) {
      await send('123 Pan storage monitor: check failed',
        `The public catalog could not be verified. This does not establish availability.\n${error}\n${now} (Beijing)\n${url}`);
    }
    process.exitCode = 1;
  } else {
    const fresh = offers.filter(offer => !previousOffers.includes(offer));
    console.log(`Public catalog checked: ${offers.length} matching large-storage offer(s), ${fresh.length} new.`);
    if (fresh.length) {
      await send('123 Pan: large storage offer found',
        `The public catalog lists a large storage offer (any PB size, or 100 TB and above):\n\n${fresh.join('\n\n')}\n\n${now} (Beijing)\n${url}`);
    }
  }

  // Keep the last successful offer list through transient catalog failures.
  await writeFile(`${path}.tmp`, JSON.stringify({
    offers: error ? previousOffers : offers, error: Boolean(error),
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
