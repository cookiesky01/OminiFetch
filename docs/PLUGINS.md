# OmniFetch 技能开发

技能用来给 OmniFetch 增加新的站点解析能力：当内置解析和 yt-dlp 都拿不到资源时，可以自己写一个小技能把链接转换成可下载地址。技能也可以把一个页面拆成多条清晰度、图集或音轨。

## 安装

1. 打开「设置 → 技能」；
2. 点「安装技能文件夹」，选择包含 `manifest.json` 的目录；
3. 技能会复制到用户数据目录 `plugins/<id>`，默认启用；可在列表中搜索、启用/禁用、打开目录或卸载。

「恢复官方技能」可以重新部署被删除的官方技能，不影响你自己安装的技能。

## 目录结构

```text
my-plugin/
  manifest.json
  index.js
```

`manifest.json`：

```json
{
  "id": "my-site",
  "name": "My Site 解析",
  "version": "1.0.0",
  "description": "解析 example.com 的视频",
  "author": "your-name",
  "match": "example\\.com",
  "entry": "index.js",
  "timeoutMs": 60000,
  "capabilities": ["video", "gallery"]
}
```

| 字段 | 说明 |
| --- | --- |
| `match` | 正则字符串，URL 命中才会执行 |
| `entry` | 入口文件，默认 `index.js` |
| `timeoutMs` | 执行超时，默认 120000，范围 5000–180000 |
| `capabilities` | 能力声明（`video` / `audio` / `gallery` / `document`），仅用于说明 |

## index.js

```js
module.exports = {
  /**
   * @param {string} url 当前解析的页面 URL
   * @param {object} api 见下方「api 能力」
   * @returns {Promise<Array<Item>>}
   */
  async analyze(url, api) {
    const html = await api.fetchText(url, { headers: { Referer: url } })
    const list = JSON.parse(/window.__DATA__\s*=\s*(\{[\s\S]*?\});/.exec(html)?.[1] || '{}')
    return [
      {
        url: list.streams[0].url,
        title: list.title,
        kind: 'video',
        ext: 'mp4',
        duration: list.duration,
        thumbnail: list.cover,
        headers: { Referer: url },
        variants: list.streams.map((item) => ({
          id: item.id,
          label: item.height ? item.height + 'P' : item.name,
          url: item.url,
          height: item.height,
          bandwidth: item.bandwidth
        }))
      }
    ]
  }
}
```

## 返回的 Item 字段

只有 `url` 必填，其余可选：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `url` | string | 媒体直链（http / m3u8 / mpd） |
| `title` | string | 标题，缺省取 URL 文件名 |
| `filename` | string | 同 `title`，二选一 |
| `kind` | string | `video` / `audio` / `image` / `document` / `code` / `archive` / `subtitle` / `other` |
| `ext` | string | 扩展名，缺省按 URL 推断 |
| `size` | number | 字节数 |
| `duration` | number | 秒 |
| `width` / `height` | number | 分辨率 |
| `thumbnail` | string | 封面图 URL |
| `headers` | object | 下载时附带的请求头，通常是 `Referer` |
| `engine` | string | `http` / `hls` / `dash`，缺省自动判断 |
| `variants` | array | 多清晰度/线路，见下 |
| `format` | string | 默认输出格式（mp4 / mkv / mp3 …） |
| `note` | string | 卡片上的说明 |
| `downloadable` | boolean | 设为 `false` 时只展示不可下载 |
| `pageUrl` | string | 来源页面 |

`variants` 每项：

```json
{ "id": "1080", "label": "1080P", "url": "https://…", "height": 1080, "bandwidth": 4500000, "size": 12345678, "codec": "avc1", "ext": "mp4" }
```

第一个会作为默认清晰度，用户也可以在资源卡片上切换。

## api 能力

| 方法 | 说明 |
| --- | --- |
| `api.fetchText(url, { headers })` | 获取文本（HTML / JSON / m3u8） |
| `api.fetchJson(url, { headers })` | 获取并解析 JSON |
| `api.fetchBuffer(url, { headers })` | 获取二进制（Buffer），适合图片/分片 |
| `api.head(url, { headers })` | 返回 `{ size, contentType, acceptRanges }` |
| `api.parseM3u8(url, { headers })` | master 返回 `{ type:'master', variants }`；media 返回 `{ type:'media', segments, endList }` |
| `api.sniff(url, { waitMs, visible })` | 用内置浏览器加载页面并抓取媒体请求 |
| `api.ytdlp(url, { browser })` | 调用 yt-dlp 探测，返回 info |
| `api.ytdlpDetailed(url, { browser, timeoutMs })` | 返回 `{ info, error }`，可拿到失败原因 |
| `api.settings()` | 只读设置，当前提供 `downloadDir` |
| `api.log(...)` | 写入主进程日志，便于调试 |

## 安全说明

技能是本地 JavaScript，会以主进程权限执行，**不是安全沙箱**。只安装你信任的技能；技能可以访问网络。OmniFetch 会对每次执行加超时限制，并用 `vm` 隔离全局对象，但这不能防御恶意代码。

## 示例

仓库内示例：`docs/examples/demo-plugin/`，可在设置里直接安装该文件夹。
