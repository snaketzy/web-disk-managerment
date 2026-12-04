import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const url = 'https://yun.123pan.cn/member?tabKey=1&productKey=vip&source_page=vip_center';
const sender = 'notify@jvecloud.com';
const recipient = 'jerry.z.g.tang@outlook.com';
const capacityHeading = '\u81ea\u7528\u7a7a\u95f4\u5bb9\u91cf';

// Snapshot the visible product cards as stable, human-readable strings so that
// any catalog change (added/removed card, price or wording) can be detected by
// diffing one run against the previous one.
export function snapshot(cards) {
  if (!cards.some(card => card.kind === 'package') ||
      !cards.some(card => card.heading === capacityHeading)) {
    throw new Error('Public package or storage cards did not load');
  }

  const lines = cards.filter(card => card.text.trim()).map(card => {
    const heading = card.heading.normalize('NFKC').replace(/\s+/g, ' ').trim();
    const text = card.text.normalize('NFKC')
      .replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    return `${card.disabled ? '[\u4e0d\u53ef\u7528] ' : ''}${heading ? `${heading}\uff1a` : ''}${text}`;
  });
  return [...new Set(lines)].sort();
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
    return snapshot(await page.evaluate(() =>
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
  let current;
  let error;
  try {
    current = await inspect();
  } catch (e) {
    error = e instanceof Error ? e.message.split('\n')[0] : 'Unknown catalog failure';
  }
  if (checkOnly) {
    console.log(JSON.stringify(error ? { error } : { snapshot: current }));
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
  // instead of reporting the whole catalog as new.
  const previousSnapshot = Array.isArray(previous.snapshot) ? previous.snapshot : null;
  if (error) {
    console.error(`Catalog check failed: ${error}`);
    if (!previous.error) {
      await send('123 Pan catalog monitor: check failed',
        `The public catalog could not be verified. This does not establish availability.\n${error}\n${now} (Beijing)\n${url}`);
    }
    process.exitCode = 1;
  } else if (previousSnapshot === null) {
    console.log(`Public catalog checked: baseline recorded with ${current.length} product card(s).`);
  } else {
    const added = current.filter(item => !previousSnapshot.includes(item));
    const removed = previousSnapshot.filter(item => !current.includes(item));
    console.log(`Public catalog checked: ${current.length} product card(s), ${added.length} added, ${removed.length} removed.`);
    if (added.length || removed.length) {
      await send('123 Pan catalog changed',
        'The public catalog content changed:\n\n' +
        (added.length ? `Added:\n${added.join('\n\n')}\n\n` : '') +
        (removed.length ? `Removed:\n${removed.join('\n\n')}\n\n` : '') +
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
