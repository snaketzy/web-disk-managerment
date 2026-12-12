import { createHash, randomInt } from 'node:crypto'
import { BlockList, isIPv4 } from 'node:net'

export const sample = 'T9-R2-01'
export const account = 't9-r2-default-123pan'
export const officialOrigin = 'https://open-api.123pan.com'
export const sha256 = value => createHash('sha256').update(value).digest('hex')
const fail = () => { throw new Error('T9_R2_POLICY_REJECTED') }
const expectedPath = '/123pan/tv/\u7e41\u82b1.Blossoms.2023.S01.2160p.WEB-DL.H265.AAC-PTerWEB/' +
  'Blossoms.2023.S01E13.2160p.WEB-DL.H265.AAC-PTerWEB.mp4'

export function approvedRecord(record, snapshot, approval) {
  const row = snapshot?.records?.[0]
  if (record?.sample !== sample || record.source !== '123-openapi-v2-list' || record.accountMount !== '/123pan' ||
      !/^[a-f0-9]{64}$/.test(record.sourceKey || '') || typeof record.fileId !== 'string' ||
      !/^[1-9][0-9]{7}$/.test(record.fileId) || record.path !== expectedPath ||
      !Number.isSafeInteger(record.byteSize) || record.byteSize < 2 ||
      snapshot.sample !== sample || snapshot.snapshotVersion !== '1' || !Array.isArray(snapshot.records) ||
      snapshot.records.length !== 1 || snapshot.targetKey !== 'tv-strm-test' ||
      snapshot.relativePath !== 'series-25/ep-1043.strm' ||
      row?.accountKey !== account || row.fileId !== record.fileId ||
      row.path !== record.path || row.byteSize !== record.byteSize ||
      approval?.sample !== sample || approval.snapshotVersion !== '1' || approval.accountKey !== account ||
      approval.fileId !== record.fileId || approval.targetKey !== 'tv-strm-test' ||
      approval.seriesId !== 25 || approval.episodeId !== 1043) fail()
  const digest = sha256(JSON.stringify(['1', account, record.fileId, record.path, record.byteSize]))
  if (snapshot.digest !== digest || approval.expectedDigest !== digest) fail()
  return Object.freeze({ ...record })
}

export function mountCredentials(mounts, record) {
  if (mounts?.code !== 200 || !Array.isArray(mounts.data?.content)) fail()
  const rows = mounts.data.content.map(item => {
    if (typeof item?.mount_path !== 'string') fail()
    return { ...item, path: item.mount_path.replace(/\/+$/, '') || '/' }
  })
  const selected = rows.filter(item => item.path === '/123pan')
  if (selected.length !== 1 || selected[0].driver !== '123 Open' || selected[0].disabled !== false ||
      rows.some(item => item.path.startsWith('/123pan/') &&
        (record.path === item.path || record.path.startsWith(`${item.path}/`)))) fail()
  const { ClientID, ClientSecret, root_folder_id: folder } = JSON.parse(selected[0].addition)
  const rootId = String(folder)
  if (![ClientID, ClientSecret].every(s => typeof s === 'string' && s.trim()) ||
      !/^(0|[1-9][0-9]{0,31})$/.test(rootId) ||
      (typeof folder !== 'string' && !Number.isSafeInteger(folder)) ||
      sha256(JSON.stringify([ClientID, rootId])) !== record.sourceKey) fail()
  return { clientId: ClientID, clientSecret: ClientSecret }
}

const nonPublic = new BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) nonPublic.addSubnet(address, bits)
export const publicIPv4 = address => isIPv4(address) && !nonPublic.check(address)

export function cdnUrl(raw, authKey) {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) fail()
  const url = new URL(raw)
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+cdn\.123clouddisk\.com$/.test(url.hostname) ||
      url.hostname.length > 253 || url.username || url.password || url.port || url.hash) fail()
  if (authKey) {
    const uid = url.pathname.split('/').filter(Boolean)[0]
    if (!uid) fail()
    const expiry = Math.floor(Date.now() / 1000) + 300
    const nonce = randomInt(1000000)
    const signature = createHash('md5')
      .update(`${decodeURIComponent(url.pathname)}-${expiry}-${nonce}-${uid}-${authKey}`).digest('hex')
    url.searchParams.set('auth_key', `${expiry}-${nonce}-${uid}-${signature}`)
  }
  return url
}

export async function exactBody(response, limit) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += chunk.length
      if (size > limit) fail()
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    response.destroy()
    throw error
  }
}

export function singleRange(url, byteSize, request, { length = 1, report = () => {} } = {}) {
  if (![1, 1048576].includes(length) || byteSize < length) fail()
  let state = 'pending'
  return {
    approve(host) {
      if (state !== 'pending' || host !== url.hostname) {
        state = 'revoked'
        fail()
      }
      state = 'approved'
    },
    revoke() { state = 'revoked' },
    async read() {
      if (state !== 'approved') fail()
      state = 'spent'
      const end = length - 1
      report('http', 'attempt=1')
      const res = await request(url, { headers: { Range: `bytes=0-${end}`, 'Accept-Encoding': 'identity' } })
      try {
        const rangeMatch = res.headers['content-range'] === `bytes 0-${end}/${byteSize}`
        const identity = !res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity'
        report('http', `status=${res.statusCode} range-match=${Number(rangeMatch)} identity=${Number(identity)}`)
        if (res.statusCode !== 206 || !rangeMatch || !identity) fail()
        const body = await exactBody(res, length).catch(error => {
          report('body', 'result=over-limit-or-incomplete')
          throw error
        })
        report('body', `bytes=${body.length}`)
        if (body.length !== length) fail()
      } finally {
        res.destroy()
      }
    },
  }
}
