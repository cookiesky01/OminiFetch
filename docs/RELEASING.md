# 发布与更新流程（维护者）

本文档说明如何发布 OmniFetch 新版本，以及客户端「检查更新 / 应用内下载 / 强制更新」的数据从哪里来。

## 一、版本号规则

- 开发/测试版：`1.2.2-alpha.1`、`1.2.2-beta.1`、`1.2.2-rc.1`
- 正式版：`1.2.2`（不带后缀）
- 预发布版低于同号正式版：客户端比较时 `1.2.2-alpha.3 < 1.2.2`

修改 `package.json` 的 `version` 即可，构建产物文件名会自动带版本号。

## 二、一次完整发布

### 0. 自动发布（推荐，GitHub Actions）

仓库内置 `.github/workflows/release.yml`。确认 `package.json` 与 `docs/CHANGELOG.md`、`update.json` 的版本/说明已更新后，只需推送版本 tag：

```powershell
git tag v1.7.2
git push origin v1.7.2
```

工作流在 `windows-latest` 上依次执行：

1. 按固定版本与 SHA-256 下载 `ffmpeg.exe`、`yt-dlp.exe`（仓库不提交这两个二进制，来源见 `release.yml` 的「准备内置引擎」步骤）；
2. `npm ci` → `npm run typecheck` → `npm test` → `npm run dist`；
3. 校验 tag 与 `package.json` 版本一致，用 CI 实际构建出的安装包计算 SHA-256，写入 `update.json` 与 `docs/update.json`，自动提交并推送到 `main`（提交者为 `github-actions[bot]`）；
4. 用 GitHub Actions 自动签发的 `GITHUB_TOKEN`（无需配置 PAT）创建/更新 Release，上传 `Setup.exe`、`.blockmap`、`latest.yml`；同一 tag 重跑会覆盖上传，不会重复创建 Release；
5. 同时把发布产物上传为 Actions artifact。

前置设置：仓库 Settings → Actions → General → Workflow permissions 选择 **Read and write permissions**。工作流内已声明 `permissions: contents: write`，任何 token 都不写进仓库；`workflow_dispatch` 只构建并上传 artifact，只有从 tag 触发才会发布 Release。注意：CI 重新构建的安装包哈希通常与本地构建不同，启用自动发布后不要手工把本地 `sha256` 写回 `update.json`，工作流会自动同步。

### 1. 手动构建安装包（备用）

```powershell
# 在项目根目录
npm install
npx electron-vite build

$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
npx electron-builder --win nsis --x64 --publish never
```

产物：`release/OmniFetch-<version>-Setup.exe`。

### 2. 创建 GitHub Release 并上传安装包

需要具备 `repo` 权限的 token（不要写进仓库）：

```powershell
$token = Read-Host "GitHub token"
$version = "1.2.2-alpha.4"
$tag = "v$version"
$file = "release/OmniFetch-$version-Setup.exe"
$repo = "cookiesky01/OminiFetch"

$headers = @{ Authorization = "token $token"; Accept = "application/vnd.github+json" }
$body = @{
  tag_name = $tag
  target_commitish = "main"
  name = "OmniFetch $version"
  body = "更新说明……"
  prerelease = $version -match "-"
} | ConvertTo-Json

$release = Invoke-RestMethod -Method Post -Uri "https://api.github.com/repos/$repo/releases" -Headers $headers -Body $body -ContentType "application/json"
$uploadUrl = $release.upload_url -replace '\{.*\}$',''

curl.exe -sS -X POST -H "Authorization: token $token" -H "Content-Type: application/octet-stream" `
  --data-binary "@$file" "$uploadUrl?name=OmniFetch-$version-Setup.exe"
```

> 安装包约 175 MB；Release 单文件上限 2 GB，够用。

### 3. 更新 update.json（可选，建议同步）

客户端检查更新的**主来源是 GitHub Releases API 的 latest 正式版**：tag 为 `v<version>`，资产名必须为 `OmniFetch-<version>-Setup.exe`，资产版本必须与 tag 一致且不小于 1 MB；GitHub 返回的 `digest` 自动作为 SHA-256。

`update.json` 用于 GitHub 不可达时兜底，以及同版本补充强制更新、镜像与说明。根目录 `update.json` 与 `docs/update.json` 保持一致：

```json
{
  "version": "1.2.2-alpha.4",
  "releaseDate": "2026-10-28",
  "notes": "本次更新内容",
  "url": "https://pan.baidu.com/s/你的分享?pwd=提取码",
  "extractCode": "2026",
  "installer": "OmniFetch-1.2.2-alpha.4-Setup.exe",
  "force": false,
  "mirror": "https://ghproxy.net/https://github.com/cookiesky01/OminiFetch/releases/download/v1.2.2-alpha.4/OmniFetch-1.2.2-alpha.4-Setup.exe",
  "mirrors": [
    "https://gh-proxy.com/https://github.com/cookiesky01/OminiFetch/releases/download/v1.2.2-alpha.4/OmniFetch-1.2.2-alpha.4-Setup.exe",
    "https://ghfast.top/https://github.com/cookiesky01/OminiFetch/releases/download/v1.2.2-alpha.4/OmniFetch-1.2.2-alpha.4-Setup.exe",
    "https://github.com/cookiesky01/OminiFetch/releases/download/v1.2.2-alpha.4/OmniFetch-1.2.2-alpha.4-Setup.exe"
  ]
}
```

- `force: true`：强制更新（客户端弹不可关闭的更新窗口，必须安装或退出；即使关闭“启动时检查软件新版本”也会检查）；`false`：可选更新。
- `mirror` / `mirrors`：应用内下载按顺序尝试这些直链，再尝试 Release 直链；全部失败才回退百度网盘解析。
- `sha256` 可选：仅当 Release 资产没有 `digest` 时才用它补充校验；已有 Release digest 时以 Release 为准。
- 国内加速代理可能变化，失效时换成自己的直链即可。

提交并推送：

```powershell
git add update.json docs/update.json docs/index.html README.md
git commit -m "release: $version"
git push origin main
```

### 4. 删除旧版本 release

GitHub 只保留最新版本，避免用户下载到旧包：

```powershell
$rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases?per_page=50" -Headers $headers
$keep = "v$version"
foreach ($r in $rel) {
  if ($r.tag_name -ne $keep) {
    Invoke-RestMethod -Method Delete -Uri "https://api.github.com/repos/$repo/releases/$($r.id)" -Headers $headers
    try { Invoke-RestMethod -Method Delete -Uri "https://api.github.com/repos/$repo/git/refs/tags/$($r.tag_name)" -Headers $headers } catch {}
    Write-Host "deleted $($r.tag_name)"
  }
}
```

每次发布后执行一次即可。

### 5. 百度网盘（可选）

把新安装包上传到网盘根目录（旧版本放到 `old/` 文件夹，客户端解析时会跳过 `old`）。百度现在要求登录后才能下载，所以网盘只作为手动备用入口；应用内自动更新优先走 GitHub Release 镜像。

### 6. 官网

官网静态文件在 `docs/`，推到 `main` 后 GitHub Pages（`main` / `docs`）会自动更新。首次启用：仓库 Settings → Pages → Deploy from a branch → `main` + `/docs`。

## 三、客户端行为说明

- 启动 3 秒后总会检查更新；先读取 GitHub Releases API latest（实时），同时最多等 1.5 秒读取 `update.json` 作为补充；GitHub 失败时依次尝试 jsDelivr、raw、Pages、cookiesky.cn 等清单源。远程全部失败才回退本地安装包（必须带可信 SHA-256 才复用）、2 小时缓存或网盘入口。
- 有更新：顶部横幅；`force:true` 时改为不可关闭遮罩。关闭“启动时检查软件新版本”只会隐藏普通版本提示，不会跳过强制更新检查。
- 「应用内下载」：先走 `mirror`/`mirrors` 直链，下载到设置里的下载目录。普通更新下载完成后需手动点击「安装并重启」；强制更新下载成功后自动启动安装程序并退出应用，交给 NSIS 接管。
- 下载 / 安装失败：错误留在应用内，区分“下载失败”与“安装失败”，可重试对应步骤 / 登录百度 / 手动打开下载页，不会自动弹浏览器；更新下载或安装进行中不能关闭更新横幅。
