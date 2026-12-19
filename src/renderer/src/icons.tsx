import React from 'react'

export type IconName =
  | 'download'
  | 'globe'
  | 'list'
  | 'settings'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'film'
  | 'music'
  | 'image'
  | 'file'
  | 'archive'
  | 'subtitle'
  | 'box'
  | 'check'
  | 'close'
  | 'play'
  | 'pause'
  | 'trash'
  | 'refresh'
  | 'copy'
  | 'link'
  | 'search'
  | 'chevron'
  | 'sparkles'
  | 'folder'
  | 'external'
  | 'plus'
  | 'shield'
  | 'cpu'
  | 'layers'
  | 'arrowDown'
  | 'arrowUp'
  | 'clock'
  | 'stop'
  | 'eye'
  | 'cloud'
  | 'code'
  | 'scissors'

const PATHS: Record<IconName, string> = {
  download: 'M12 3v12m0 0 4.5-4.5M12 15 7.5 10.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.5-2.4 4-5.4 4-9s-1.5-6.6-4-9c-2.5 2.4-4 5.4-4 9s1.5 6.6 4 9ZM3.5 9h17M3.5 15h17',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  settings:
    'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Zm7.4-3.2c0 .5 0 .9-.1 1.3l2 1.6-2 3.4-2.4-1a7.6 7.6 0 0 1-2.2 1.3l-.4 2.5H9.7l-.4-2.5a7.6 7.6 0 0 1-2.2-1.3l-2.4 1-2-3.4 2-1.6a8 8 0 0 1 0-2.6l-2-1.6 2-3.4 2.4 1a7.6 7.6 0 0 1 2.2-1.3l.4-2.5h4.6l.4 2.5a7.6 7.6 0 0 1 2.2 1.3l2.4-1 2 3.4-2 1.6c.1.4.1.8.1 1.3Z',
  sun: 'M12 4V2m0 20v-2m8-8h2M2 12h2m13.7-5.7 1.4-1.4M4.9 19.1l1.4-1.4m11.4 0 1.4 1.4M4.9 4.9l1.4 1.4M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z',
  monitor: 'M3 4h18v12H3V4Zm5 16h8m-4-4v4',
  film: 'M4 4h16v16H4V4Zm0 5h16M4 15h16M9 4v16m6-16v16',
  music: 'M9 18V6l10-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm10-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  image: 'M4 5h16v14H4V5Zm3 4a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm-3 9 5-5 4 4 3-3 4 4',
  file: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Zm0 0v6h6M8 13h8M8 17h5',
  archive: 'M4 4h16v4H4V4Zm1 4h14v12H5V8Zm5 4h4',
  subtitle: 'M4 5h16v14H4V5Zm3 9h4m2 0h4M7 10h2m2 0h6',
  box: 'm12 3 9 5v8l-9 5-9-5V8l9-5Zm0 0v18M3 8l9 5 9-5',
  check: 'm20 6-11 11-5-5',
  close: 'M6 6l12 12M18 6 6 18',
  play: 'M8 5v14l11-7-11-7Z',
  pause: 'M9 5v14M15 5v14',
  trash: 'M4 7h16M9 7V5h6v2m-8 0 1 13h8l1-13M10 11v6m4-6v6',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5',
  copy: 'M9 9h10v10H9V9Zm-4 6H4V5h10v1',
  link: 'M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1m-1 8a5 5 0 0 1-7 0 5 5 0 0 1 0-7l2-2a5 5 0 0 1 7 0',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5.5-1.5L21 21',
  chevron: 'm6 9 6 6 6-6',
  sparkles: 'M12 3l1.8 4.7L18.5 9.5 13.8 11.3 12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Zm7 10 1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1 1-2.6Z',
  folder: 'M3 6h6l2 2h10v10H3V6Z',
  external: 'M14 4h6v6M20 4l-8 8M18 14v5H5V6h5',
  plus: 'M12 5v14M5 12h14',
  shield: 'M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6l8-3Z',
  cpu: 'M8 8h8v8H8V8Zm-3 2h3m-3 4h3m-3 0h.01M6 10h.01M18 10h3m-3 4h3M10 6V3m4 3V3m-4 18v-3m4 3v-3M6 5h12v14H6V5Z',
  layers: 'm12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5',
  arrowDown: 'M12 4v14m0 0 5-5m-5 5-5-5',
  arrowUp: 'M12 20V6m0 0 5 5m-5-5-5 5',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v4l3 2',
  stop: 'M7 7h10v10H7z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Zm9.5 3.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z',
  cloud: 'M7 18h10a4 4 0 0 0 .7-7.9A6 6 0 0 0 6 8.6 4.2 4.2 0 0 0 7 18Z',
  code: 'M8 6 3 12l5 6M16 6l5 6-5 6',
  scissors: 'M6 7a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm2-4 12-14M8 15 20 5'
}

export function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
