import { useState } from 'react'
import EmbyCategories from './components/EmbyCategories'
import EmbyManager from './components/EmbyManager'
import FileLocation from './components/FileLocation'
import MountManager from './components/MountManager'
import Panel from './components/Panel'
import ResourceManager from './components/ResourceManager'
import StrmManager from './components/StrmManager'
import TaskBar from './components/TaskBar'
import { useGetConfigQuery } from './features/fs/api'
import { PromptProvider } from './ui/PromptDialog'

type View = 'resources' | 'files' | 'file-location' | 'mounts' | 'strm' | 'emby' | 'emby-categories'

/** 底部功能条（类似 Total Commander 的功能键按钮行） */
const FN_KEYS: { key: string; label: string }[] = [
  { key: 'F2', label: '重命名' },
  { key: 'F3', label: '刷新' },
  { key: 'F5', label: '复制' },
  { key: 'F6', label: '移动' },
  { key: 'F7', label: '新建目录' },
  { key: 'F8', label: '删除' },
  { key: 'Tab', label: '切换面板' },
]

/** 点击功能条按钮 → 模拟对应快捷键，复用面板既有的键盘处理逻辑 */
function pressShortcut(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

export default function App() {
  const { data: config } = useGetConfigQuery()
  const [view, setView] = useState<View>('files')

  return (
    <PromptProvider>
      <div className="app">
        <header className="app-header">
          <span className="brand">Web Disk Manager</span>
          <nav className="app-tabs">
            <button
              className={`tab${view === 'resources' ? ' tab-active' : ''}`}
              onClick={() => setView('resources')}
            >
              资源管理
            </button>
            <button
              className={`tab${view === 'files' ? ' tab-active' : ''}`}
              onClick={() => setView('files')}
            >
              文件管理
            </button>
            <button
              className={`tab${view === 'file-location' ? ' tab-active' : ''}`}
              onClick={() => setView('file-location')}
            >
              文件定位
            </button>
            <button
              className={`tab${view === 'mounts' ? ' tab-active' : ''}`}
              onClick={() => setView('mounts')}
            >
              挂载管理
            </button>
            <button
              className={`tab${view === 'strm' ? ' tab-active' : ''}`}
              onClick={() => setView('strm')}
            >
              123盘strm管理系统
            </button>
            <button
              className={`tab${view === 'emby' ? ' tab-active' : ''}`}
              onClick={() => setView('emby')}
            >
              Emby 控制面板
            </button>
            <button
              className={`tab${view === 'emby-categories' ? ' tab-active' : ''}`}
              onClick={() => setView('emby-categories')}
            >
              Emby 分类管理
            </button>
          </nav>
          <span className="app-hint">
            {config ? `OpenList: ${config.openlistUrl}${config.hasToken ? '' : '（未配置令牌）'}` : ''}
          </span>
        </header>
        <main className="panes">
          {view === 'resources' ? (
            <ResourceManager />
          ) : view === 'files' ? (
            <>
              <Panel side="left" />
              <Panel side="right" />
            </>
          ) : view === 'file-location' ? (
            <FileLocation />
          ) : view === 'mounts' ? (
            <MountManager />
          ) : view === 'strm' ? (
            <StrmManager />
          ) : view === 'emby-categories' ? (
            <EmbyCategories />
          ) : (
            <EmbyManager />
          )}
        </main>
        <TaskBar />
        {view === 'files' && (
          <div className="fnbar">
            {FN_KEYS.map((k) => (
              <button key={k.key} className="fnbtn" onClick={() => pressShortcut(k.key)}>
                <span className="fnbtn-key">{k.key}</span>
                <span className="fnbtn-label">{k.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </PromptProvider>
  )
}
