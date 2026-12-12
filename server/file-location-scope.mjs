import { createHash } from 'node:crypto'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const nonEmpty = (value) => typeof value === 'string' && Boolean(value.trim())

export function fileLocationScopeId(openListUrl, storage) {
  const { id, mount_path: mount, addition, driver } = storage
  let fingerprint = addition ? sha256(addition) : ''
  if (driver === '123 Open' && addition) {
    let config
    try { config = JSON.parse(addition) } catch { /* Keep the legacy fingerprint. */ }
    if (config?.use_online_api === true && Object.hasOwn(config, 'root_folder_id') &&
        typeof config.root_folder_id === 'string' && /^\d+$/.test(config.root_folder_id) &&
        nonEmpty(config.ClientID) && nonEmpty(config.ClientSecret)) {
      const stable = Object.keys(config).sort()
        .filter((key) => key !== 'AccessToken')
        .map((key) => [key, config[key]])
      fingerprint = `v2:${sha256(JSON.stringify(stable))}`
    }
  }
  return JSON.stringify([openListUrl, id, mount, fingerprint])
}
