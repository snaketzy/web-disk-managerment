import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { fileLocationScopeId } from './file-location-scope.mjs'

const url = 'http://127.0.0.1:5244'
const mount = { id: 11, mount_path: '/123pan', driver: '123 Open' }
const config = {
  use_online_api: true, root_folder_id: '0', ClientID: 'app', ClientSecret: 'secret',
  AccessToken: 'first', RefreshToken: 'refresh', DirectLink: false,
}
const scope = (addition, override = {}, origin = url) =>
  fileLocationScopeId(origin, { ...mount, ...override, addition: JSON.stringify(addition) })

test('access token rotation and config key ordering preserve a verified app scope', () => {
  const original = scope(config)
  assert.match(JSON.parse(original)[3], /^v2:[a-f0-9]{64}$/)
  assert.equal(scope({ ...config, AccessToken: 'second' }), original)
  assert.equal(scope(Object.fromEntries(Object.entries(config).reverse())), original)
})

test('account, root, other settings, mount and OpenList identity remain isolated', () => {
  const original = scope(config)
  for (const patch of [
    { root_folder_id: '123' }, { ClientID: 'other' }, { ClientSecret: 'new-secret' },
    { RefreshToken: 'new-refresh' }, { DirectLink: true }, { use_online_api: false },
  ]) assert.notEqual(scope({ ...config, ...patch }), original)
  assert.notEqual(scope(config, { id: 12 }), original)
  assert.notEqual(scope(config, { mount_path: '/another' }), original)
  assert.notEqual(scope(config, {}, 'https://openlist.example'), original)
})

test('unverified identity uses the exact legacy key', () => {
  for (const [driver, addition] of [
    ['123 Open', '{invalid'],
    ['123 Open', JSON.stringify({ ...config, ClientID: '' })],
    ['123 Open', JSON.stringify({ ...config, root_folder_id: undefined })],
    ['123 Open', JSON.stringify({ ...config, use_online_api: false })],
    ['123 Cloud', JSON.stringify(config)],
    ['123 Open', ''],
  ]) {
    const digest = addition ? createHash('sha256').update(addition).digest('hex') : ''
    assert.equal(fileLocationScopeId(url, { ...mount, driver, addition }),
      JSON.stringify([url, mount.id, mount.mount_path, digest]))
  }
})
