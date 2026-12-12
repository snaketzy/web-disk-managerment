export const STRM_MOUNT = '/Emby-strm'
export const STRM_HOST_DIR = '/home/admin/strm'

export function isStrmTarget(path) {
  if (path === STRM_MOUNT) return true
  return typeof path === 'string' && path.startsWith(`${STRM_MOUNT}/`)
    && path.slice(STRM_MOUNT.length + 1).split('/').every(
      (part) => part && part !== '.' && part !== '..' && !/[\\\x00-\x1f\x7f]/.test(part),
    )
}

export function requireStrmMount(storages, host) {
  const unavailable = () => Object.assign(
    new Error(`未配置可用的 ${STRM_MOUNT} 专用挂载（阿里云 ${STRM_HOST_DIR}）`),
    { status: 503 },
  )
  const mount = storages.find((storage) => storage.mount_path === STRM_MOUNT)
  if (!mount || mount.disabled || mount.status !== 'work'
    || storages.some((storage) => !storage.disabled && storage.mount_path?.startsWith(`${STRM_MOUNT}/`))) {
    throw unavailable()
  }
  let addition
  try { addition = JSON.parse(mount.addition || '{}') }
  catch { throw unavailable() }
  const address = String(addition?.address ?? '').replace(/:\d+$/, '')
  if (String(addition?.root_folder_path ?? '').replace(/\/+$/, '') !== STRM_HOST_DIR
    || mount.driver !== 'SFTP' || !host || address !== host) throw unavailable()
  return STRM_MOUNT
}
