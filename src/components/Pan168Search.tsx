import { useEffect, useRef, useState } from 'react'

interface SearchSection {
  type: 'media' | 'resource'
  label: string
  searchUrl: string
  items: { title: string; url: string }[]
  error?: string
}

type SearchResult =
  | { keyword: string; status: 'pending' }
  | { keyword: string; status: 'done'; sections: SearchSection[] }
  | { keyword: string; status: 'error'; error: string }

const MAX_KEYWORDS = 20

async function searchKeyword(keyword: string, signal: AbortSignal): Promise<SearchResult> {
  try {
    const response = await fetch('/api/pan168/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword }),
      signal,
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || !Array.isArray(body?.data)) {
      throw new Error(body?.message || `搜索接口返回异常（HTTP ${response.status}）`)
    }
    return { keyword, status: 'done', sections: body.data }
  } catch (error) {
    return { keyword, status: 'error', error: error instanceof Error ? error.message : '请求失败' }
  }
}

export default function Pan168Search() {
  const [input, setInput] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [validation, setValidation] = useState('')
  const activeSearch = useRef<AbortController | null>(null)
  useEffect(() => () => activeSearch.current?.abort(), [])

  const completed = results.filter((result) => result.status !== 'pending').length
  const searching = completed < results.length

  async function runSearch() {
    if (activeSearch.current) return
    const keywords = [...new Set(input.split(/[,，\n]/).map((keyword) => keyword.trim()).filter(Boolean))]
    if (!keywords.length || keywords.length > MAX_KEYWORDS || keywords.some((keyword) => keyword.length > 100)) {
      setValidation(`请输入 1 至 ${MAX_KEYWORDS} 个关键词，每个最多 100 个字符`)
      return
    }

    const controller = new AbortController()
    activeSearch.current = controller
    setValidation('')
    setResults(keywords.map((keyword) => ({ keyword, status: 'pending' })))
    let next = 0
    async function worker() {
      while (!controller.signal.aborted && next < keywords.length) {
        const index = next++
        const result = await searchKeyword(keywords[index], controller.signal)
        if (!controller.signal.aborted) {
          setResults((previous) => previous.map((item, i) => i === index ? result : item))
        }
      }
    }
    try {
      await Promise.all([worker(), worker()])
    } finally {
      activeSearch.current = null
    }
  }

  return (
    <div className="pansou-body">
      <div className="pansou-section">
        <form className="pansou-form" onSubmit={(event) => { event.preventDefault(); void runSearch() }}>
          <label className="pansou-field">
            <span className="pansou-field-label">Pan168 批量搜索关键词</span>
            <textarea
              className="modal-input"
              rows={3}
              value={input}
              onChange={(event) => { setInput(event.target.value); setValidation('') }}
              placeholder="例如：地球脉动，蓝色星球，宇宙时空之旅"
              disabled={searching}
            />
          </label>
          <div className="pansou-row">
            <button type="submit" className="btn btn-primary" disabled={searching}>
              {searching ? '搜索中…' : '批量搜索'}
            </button>
            <span className="pansou-hint">支持中英文逗号或换行分隔，每次最多 {MAX_KEYWORDS} 个；结果显示首屏，领取请到 Pan168 详情页。</span>
          </div>
        </form>
        {validation && <div className="pansou-msg" role="alert">{validation}</div>}
        {results.length > 0 && (
          <div className="pansou-hint" role="status">已完成 {completed} / {results.length} 个关键词</div>
        )}
        {results.map((result) => (
          <section className="pansou-list" key={result.keyword}>
            <h3 className="pansou-list-head">{result.keyword}</h3>
            {result.status === 'pending' && <div className="pansou-empty">等待或正在搜索…</div>}
            {result.status === 'error' && <div className="pansou-msg">{result.error}</div>}
            {result.status === 'done' && result.sections.map((section) => (
              <div key={section.type}>
                <div className="pansou-list-head">
                  <span>{section.label} · {section.error ? '搜索失败' : `${section.items.length} 条`}</span>
                  <a className="pansou-card-url" href={section.searchUrl} target="_blank" rel="noopener noreferrer">查看原站搜索</a>
                </div>
                {section.error && <div className="pansou-msg">{section.error}</div>}
                {!section.error && !section.items.length && <div className="pansou-empty">未找到匹配结果</div>}
                {section.items.map((item) => (
                  <div className="pansou-card" key={item.url}>
                    <a className="pansou-card-url" href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>
                  </div>
                ))}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  )
}
