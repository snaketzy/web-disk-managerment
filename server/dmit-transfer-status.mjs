import { readFile } from 'node:fs/promises'

const tasks = {
  badDay: { id: 'dmit-115-bad-day', name: 'Bad Day', totalBytes: 14_972_033_306 },
  proxies: { id: 'dmit-115-proxies-resume', name: 'Proxies', totalBytes: 19_311_607_254, resuming: true },
}
const liveWindowMs = 10_000
const retentionMs = 86_400_000

export function parseDmitTransferStatus(raw, now = Date.now(), task = 'badDay') {
  if (raw.length > 1024 || !Object.hasOwn(tasks, task)) return null
  const profile = tasks[task]
  const { totalBytes } = profile
  let sample
  try {
    sample = JSON.parse(raw)
  } catch {
    return null
  }
  if (!sample || typeof sample !== 'object') return null
  const { state, processedBytes, sampledAt, retrying } = sample
  if (!['running', 'done', 'error'].includes(state) ||
      !Number.isSafeInteger(sampledAt) || sampledAt > now || now - sampledAt >= retentionMs ||
      !Number.isSafeInteger(processedBytes) || processedBytes < 0 || processedBytes > totalBytes ||
      (state === 'done' && processedBytes !== totalBytes)) return null
  return {
    ...profile,
    source: 'dmit',
    state,
    processedBytes,
    totalBytes,
    sampledAt,
    retrying: state === 'running' && processedBytes < totalBytes && retrying === true,
    statusUnavailable: state === 'running' && now - sampledAt > liveWindowMs,
    message: state === 'done' ? 'SHA-1 校验通过'
      : state === 'error' && profile.resuming ? '续传已停止，未完成的残片仍保留' : '',
  }
}

export async function readDmitTransferStatus(file, task) {
  try {
    return parseDmitTransferStatus(await readFile(file, 'utf8'), Date.now(), task)
  } catch {
    return null
  }
}
