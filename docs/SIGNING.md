# 代码签名（数字签名）

OmniFetch 的开源代码仓库**不包含任何签名证书或私钥**。正式发布时由发布者 cookiesky（https://cookiesky.cn）在本地注入证书完成签名。

## 使用 electron-builder 签名

准备一个代码签名证书（`.pfx` / `.p12`），在发布机器上设置环境变量后再构建：

```powershell
$env:CSC_LINK = "C:\path\to\cookiesky-codesign.pfx"
$env:CSC_KEY_PASSWORD = "********"
npm run dist
```

electron-builder 会自动对 `OmniFetch.exe` 与安装包进行签名。未设置这两个变量时构建会跳过签名（仅用于本地开发/测试）。

## 发布者信息

- 发布者：cookiesky
- 主页：https://cookiesky.cn
- 版权：Copyright © 2026 cookiesky

> 请勿把证书、私钥、密码或含个人信息的配置提交到 Git 仓库；`.gitignore` 已忽略常见的证书与密钥文件。
