import assert from 'node:assert/strict'
import test from 'node:test'
import { isStrmTarget, requireStrmMount, STRM_HOST_DIR, STRM_MOUNT } from './strm-storage.mjs'

const host = '192.0.2.10'
const addition = (overrides = {}) => JSON.stringify({
  address: `${host}:22`, root_folder_path: STRM_HOST_DIR, ...overrides,
})
const mount = { mount_path: STRM_MOUNT, driver: 'SFTP', status: 'work', addition: addition() }

test('STRM 目标只能是专用挂载及其规范子路径', () => {
  for (const path of [STRM_MOUNT, `${STRM_MOUNT}/电影/A.strm`]) assert.ok(isStrmTarget(path))
  for (const path of [
    undefined, ['/Emby-strm'], '/cos/Emby', '/Emby-strm-copy', '/Emby-strm/',
    '/Emby-strm/../cos', '/Emby-strm/./电影', '/Emby-strm//电影', '/Emby-strm/a\\b', '/Emby-strm/a\nb',
  ]) assert.equal(isStrmTarget(path), false, String(path))
})

test('只接受指向阿里云指定目录的健康 SFTP 挂载', () => {
  assert.equal(requireStrmMount([mount], host), STRM_MOUNT)
  for (const storages of [
    [], [{ ...mount, driver: 'S3' }], [{ ...mount, disabled: true }],
    [{ ...mount, status: 'not ready' }], [{ ...mount, addition: '{' }], [{ ...mount, addition: 'null' }],
    [{ ...mount, addition: addition({ root_folder_path: '/srv/emby-cos' }) }],
    [{ ...mount, addition: addition({ address: '192.0.2.11:22' }) }],
    [mount, { ...mount, mount_path: `${STRM_MOUNT}/电影`, driver: 'S3' }],
  ]) assert.throws(() => requireStrmMount(storages, host), { status: 503 })
  assert.throws(() => requireStrmMount([mount], ''), { status: 503 })
})
