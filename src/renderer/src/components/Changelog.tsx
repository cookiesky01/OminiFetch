import { useMemo, useState, type ReactNode } from 'react'
import raw from '../../../../docs/CHANGELOG.md?raw'
import { Icon } from '../icons'

type Block = { kind: 'li' | 'p'; text: string }
interface Section {
  title: string
  blocks: Block[]
}
interface Release {
  version: string
  date: string
  sections: Section[]
  count: number
}

/**
 * 解析 docs/CHANGELOG.md：
 * - 以 `# ` 切分版本，标题形如 `v1.5.1 (2026-12-11)`
 * - 每个版本只展示 `## 下载` 之前的内容
 * - `### 小标题` 或 `## 分类标题` 作为分组（`## 更新内容` 为容器标题，忽略），组内是 `- 列表项` 与普通段落
 * - 行内支持 `**粗体**`、`` `代码` ``、`[文字](链接)`
 */
function parseChangelog(md: string): Release[] {
  return md
    .split(/^#\s+/m)
    .slice(1)
    .map((part) => {
      const lines = part.split('\n')
      const head = (lines.shift() || '').trim()
      const headMatch = /^(.+?)\s*[（(]([^）)]+)[）)]\s*$/.exec(head)
      const version = (headMatch ? headMatch[1] : head).trim()
      const date = headMatch ? headMatch[2].trim() : ''
      const visible = lines.join('\n').split(/^##\s+下载.*$/m)[0]
      const sections: Section[] = []
      let current: Section | null = null
      for (const line of visible.split('\n')) {
        const text = line.trim()
        if (!text || /^[-=]{3,}$/.test(text)) continue
        const h3 = /^###\s+/.exec(text)
        const h2 = /^##\s+/.exec(text)
        if (h3 || (h2 && !/^##\s+更新内容\s*$/.test(text))) {
          current = { title: text.replace(/^#{2,3}\s+/, ''), blocks: [] }
          sections.push(current)
          continue
        }
        if (h2) continue
        if (!current) {
          current = { title: '', blocks: [] }
          sections.push(current)
        }
        if (/^[-*]\s+/.test(text)) current.blocks.push({ kind: 'li', text: text.replace(/^[-*]\s+/, '') })
        else current.blocks.push({ kind: 'p', text })
      }
      const count = sections.reduce((sum, s) => sum + s.blocks.length, 0)
      return { version, date, sections, count }
    })
    .filter((release) => release.sections.length > 0)
}

function renderInline(text: string, onOpen: (url: string) => void): ReactNode[] {
  const nodes: ReactNode[] = []
  let rest = text
  let key = 0
  const badge = /^\[(电脑版|安卓版|通用)\]\s*/.exec(rest)
  if (badge) {
    nodes.push(
      <span className="cl-badge" key={`badge-${key++}`}>
        {badge[1]}
      </span>
    )
    rest = rest.slice(badge[0].length)
  }
  const token = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = token.exec(rest)) !== null) {
    if (match.index > last) nodes.push(rest.slice(last, match.index))
    const part = match[0]
    if (part.startsWith('**')) {
      nodes.push(<strong key={`n-${key++}`}>{part.slice(2, -2)}</strong>)
    } else if (part.startsWith('`')) {
      nodes.push(
        <code className="cl-code" key={`n-${key++}`}>
          {part.slice(1, -1)}
        </code>
      )
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
      if (link) {
        const url = link[2]
        nodes.push(
          <a
            href="#"
            key={`n-${key++}`}
            onClick={(e) => {
              e.preventDefault()
              onOpen(url)
            }}
          >
            {link[1]}
          </a>
        )
      } else nodes.push(part)
    }
    last = token.lastIndex
  }
  if (last < rest.length) nodes.push(rest.slice(last))
  return nodes
}

interface Props {
  onOpen: (url: string) => void
}

export function Changelog({ onOpen }: Props) {
  const releases = useMemo(() => parseChangelog(raw), [])
  // 默认只展开最新版本，其余收起
  const [open, setOpen] = useState<Record<number, boolean>>({ 0: true })

  const allOpen = releases.every((_, i) => open[i])
  const toggleAll = () => {
    if (allOpen) setOpen({})
    else setOpen(Object.fromEntries(releases.map((_, i) => [i, true])))
  }

  return (
    <div className="changelog">
      <div className="cl-toolbar">
        <span className="cl-total">共 {releases.length} 个版本</span>
        <button className="cl-link" onClick={toggleAll}>
          {allOpen ? '全部收起' : '全部展开'}
        </button>
      </div>

      {releases.map((release, index) => {
        const isOpen = !!open[index]
        return (
          <section className={'cl-release' + (isOpen ? ' open' : '')} key={release.version + index}>
            <button
              className="cl-head"
              onClick={() => setOpen((prev) => ({ ...prev, [index]: !prev[index] }))}
              aria-expanded={isOpen}
            >
              <span className="cl-ver">{release.version}</span>
              {index === 0 ? <span className="cl-tag">最新</span> : null}
              {release.date ? <span className="cl-date">{release.date}</span> : null}
              <span className="cl-count">{release.count} 项</span>
              <Icon name="chevron" size={15} className="cl-chevron" />
            </button>

            {isOpen ? (
              <div className="cl-body">
                {release.sections.map((section, si) => (
                  <div className="cl-section" key={si}>
                    {section.title ? (
                      <div className="cl-h3">
                        <span>{section.title}</span>
                        <span className="cl-h3-count">{section.blocks.length}</span>
                      </div>
                    ) : null}
                    {section.blocks.map((block, bi) => (
                      <div className={block.kind === 'li' ? 'cl-li' : 'cl-p'} key={bi}>
                        {renderInline(block.text, onOpen)}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ) : (
              <div className="cl-summary">
                {release.sections
                  .map((s) => s.title)
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
