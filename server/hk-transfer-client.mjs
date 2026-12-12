const ROOT = '/aliyun-hk';
const JOB_MESSAGES = new Map([
  ['running', '香港端正在处理'],
  ['done', '香港传输已完成'],
  ['error', '香港传输失败'],
  ['canceled', '香港任务已取消'],
]);
const FAILURE_MESSAGES = new Map([
  ['source_unavailable', '香港端无法读取源文件，请检查源挂载接入和授权'],
  ['source_changed', '传输期间源文件发生变化，未删除源文件'],
  ['checksum_failed', '文件大小或哈希校验失败'],
  ['move_unsupported', '该来源不支持按版本安全删除，无法移动，请改用复制'],
  ['destination_exists', '香港目标已有同名文件或目录，未覆盖'],
  ['source_remove_failed', '文件已发布到香港，但部分源文件未确认移除'],
  ['publish_failed', '香港端无法发布文件，请检查目标目录、权限和可用空间'],
  ['deadline_exceeded', '香港任务超过运行时限'],
  ['insufficient_space', '目标磁盘可用空间不足，未开始下载'],
]);

function failure(code, message, status) {
  const error = new Error(message);
  error.code = code;
  if (status !== undefined) error.status = status;
  return error;
}

function validSegment(segment) {
  return segment !== '' && segment !== '.' && segment !== '..' &&
    segment === segment.trim() && !/[\\?#\u0000-\u001f\u007f-\u009f]|%[0-9a-f]{2}/i.test(segment);
}

function validAbsolutePath(path) {
  return typeof path === 'string' && path.startsWith('/') &&
    (path === '/' || path.slice(1).split('/').every(validSegment));
}

export function classifyHkDestination(path, targetMount = ROOT) {
  if (!validAbsolutePath(path)) {
    throw failure('HK_TRANSFER_INPUT', '传输目标路径无效或不规范');
  }
  return path === targetMount || path.startsWith(`${targetMount}/`);
}

function checkedId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw failure('HK_TRANSFER_INPUT', 'Invalid Hong Kong transfer job ID');
  }
  return id;
}

function protocolError() {
  return failure('HK_TRANSFER_PROTOCOL', 'Invalid response from the Hong Kong transfer service');
}

function sanitizeJob(envelope, id, token) {
  const job = envelope?.data;
  if (envelope?.code !== 200 || job?.id !== id || !JOB_MESSAGES.has(job.state) ||
      typeof job.message !== 'string' ||
      ![job.processedBytes, job.totalBytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw protocolError();
  }

  const result = {
    id,
    state: job.state,
    message: JOB_MESSAGES.get(job.state),
    processedBytes: job.processedBytes,
    totalBytes: job.totalBytes,
  };
  for (const key of ['published', 'cancelable']) {
    if (!Object.hasOwn(job, key)) continue;
    if (typeof job[key] !== 'boolean') throw protocolError();
    result[key] = job[key];
  }
  for (const key of ['files', 'undeleted']) {
    if (!Object.hasOwn(job, key)) continue;
    if (!Array.isArray(job[key]) || !job[key].every((path) => typeof path === 'string')) {
      throw protocolError();
    }
    // Preserve file labels, not arbitrary URLs or upstream diagnostic strings.
    result[key] = job[key].filter((path) => path !== '/' && !path.includes(token) &&
      (path.startsWith('/') ? validAbsolutePath(path) : path.split('/').every(validSegment)));
  }
  if (job.state === 'error' && (result.undeleted?.length || result.published)) {
    result.message = result.undeleted?.length
      ? 'Hong Kong files were published; some source removals were not confirmed'
      : 'Hong Kong files were published, but the transfer did not finish successfully';
  }
  if (job.state === 'error' && FAILURE_MESSAGES.has(job.reason)) {
    result.message = FAILURE_MESSAGES.get(job.reason);
    if (result.published && job.reason !== 'source_remove_failed') {
      result.message = `香港目标已写入文件；${result.message}`;
    }
  }
  return result;
}

export function createHkTransferClient({ baseUrl, token, fetchImpl = globalThis.fetch, targetMount = ROOT } = {}) {
  const forTarget = (message) => targetMount === '/dmit'
    ? message.replaceAll('香港', 'DMIT').replaceAll('Hong Kong', 'DMIT')
    : message;
  // Use a literal loopback address so resolving the worker never requires DNS.
  if (![ROOT, '/dmit'].includes(targetMount) || typeof baseUrl !== 'string' ||
      !/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/.test(baseUrl) ||
      typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
      typeof fetchImpl !== 'function') {
    throw failure('HK_TRANSFER_CONFIG', forTarget('香港直拉服务尚未配置'));
  }
  let origin;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    throw failure('HK_TRANSFER_CONFIG', forTarget('香港直拉服务尚未配置'));
  }

  async function request(method, pathname, id, payload) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (payload) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${origin}${pathname}`, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        ...(payload && { body: JSON.stringify(payload) }),
      });
    } catch {
      throw failure('HK_TRANSFER_TRANSPORT', forTarget('无法连接香港直拉服务'));
    }
    if (!response.ok) {
      const { status } = response;
      if (!Number.isInteger(status) || status < 400 || status > 599) throw protocolError();
      const message = status === 404 ? '香港任务不存在或已过期'
        : status === 409 ? '香港任务状态不允许此操作'
          : status === 401 ? '香港直拉服务认证失败'
            : status === 503 ? '香港直拉服务暂不可用或任务已满'
              : '香港直拉服务拒绝了请求';
      throw failure('HK_TRANSFER_HTTP', forTarget(message), status);
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw protocolError();
    }
    const job = sanitizeJob(body, id, token);
    return { ...job, message: forTarget(job.message) };
  }

  return {
    async start(payload) {
      const { mode, src_dir, dst_dir, names } = payload ?? {};
      const id = checkedId(payload?.id);
      if (!classifyHkDestination(dst_dir, targetMount) || !validAbsolutePath(src_dir) ||
          (mode !== 'copy' && mode !== 'move') || (mode === 'move' && src_dir === '/') ||
          !Array.isArray(names) || !names.length ||
          !Array.from(names).every((name) => typeof name === 'string' && !name.includes('/') && validSegment(name))) {
        throw failure('HK_TRANSFER_INPUT', forTarget('Invalid Hong Kong transfer parameters'));
      }
      return request('POST', '/jobs', id, { id, mode, src_dir, dst_dir, names: Array.from(names) });
    },
    async get(id) {
      return request('GET', `/jobs/${checkedId(id)}`, id);
    },
    async cancel(id) {
      return request('POST', `/jobs/${checkedId(id)}/cancel`, id);
    },
  };
}
