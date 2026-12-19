import { useEffect, useRef } from 'react'
import { Icon, type IconName } from '../icons'

export interface MenuItem {
  label: string
  icon?: IconName
  onClick: () => void
  danger?: boolean
  disabled?: boolean
  separator?: boolean
}

interface Props {
  x: number
  y: number
  items: MenuItem[]
  onClose: () => void
}

/** 轻量右键菜单：点击外部 / Esc / 再次右键关闭，自动避开窗口边缘 */
export function ContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  // 先渲染再按实际尺寸把菜单收进可视区域
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 8
    let left = x
    let top = y
    if (left + rect.width + margin > window.innerWidth) left = window.innerWidth - rect.width - margin
    if (top + rect.height + margin > window.innerHeight) top = window.innerHeight - rect.height - margin
    el.style.left = Math.max(margin, left) + 'px'
    el.style.top = Math.max(margin, top) + 'px'
  }, [x, y])

  return (
    <div
      className="context-menu"
      ref={ref}
      style={{ left: x, top: y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item, index) =>
        item.separator ? (
          <div className="context-menu-sep" key={'sep-' + index} />
        ) : (
          <button
            key={item.label + '-' + index}
            className={'context-menu-item' + (item.danger ? ' danger' : '')}
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return
              onClose()
              item.onClick()
            }}
          >
            {item.icon ? <Icon name={item.icon} size={14} /> : <span className="context-menu-gap" />}
            <span>{item.label}</span>
          </button>
        )
      )}
    </div>
  )
}
