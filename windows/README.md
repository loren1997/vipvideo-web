# 映家 Windows 客户端

[下载每用户安装包](https://github.com/loren1997/vipvideo-web/releases/download/windows-latest/VipVideo-Windows.msi) · [核对 SHA256](https://github.com/loren1997/vipvideo-web/releases/download/windows-latest/VipVideo-Windows.msi.sha256)

使用 Windows 10 或 11、.NET Framework 4.8 和已安装的 Edge 或 Chrome。MSI 没有代码签名证书，下载后可在文件所在目录运行 `Get-FileHash .\VipVideo-Windows.msi -Algorithm SHA256` 核对摘要。仅为当前 Windows 用户安装。

1. 运行 MSI，通过桌面或开始菜单的「映家」启动。
2. 填写家庭局域网地址，例如 `http://192.168.1.20:3000`。可再填写外网 HTTPS 地址，例如 `https://video.example.com`。只填根地址，地址栏里不要填密码。
3. 点击「连接并保存」。客户端依次检查两个地址的 `/health`，连接可用时优先通过 Edge 打开独立应用窗口，没有 Edge 时使用 Chrome。登录和媒体播放使用浏览器当前的用户配置。连接失败时可以直接修改地址并重试。
4. 以后启动自动重连。要主动更换服务器，打开开始菜单的「映家连接设置」。收藏和观看记录由对应的 NAS 保存。

「设置 → 应用」中可卸载客户端。卸载后仍保留 `%LOCALAPPDATA%\VipVideo\addresses.txt` 中的服务器地址和浏览器中的登录信息。共用电脑上请先在映家退出登录。如需清除地址，可在卸载后单独删除该文件。

## 从源码构建

使用 Windows 上的 PowerShell 7、.NET Framework 4.8 和 [WiX 3.14.1 的 wix314-binaries.zip](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)。构建使用的工具压缩包 SHA256 为 `6ac824e1642d6f7277d0ed7ea09411a508f6116ba6fae0aa5f2c7daa2ff43d31`。解压后在项目根目录执行以下命令，把路径换为包含 candle.exe 和 light.exe 的目录。

```powershell
pwsh -NoProfile -NonInteractive -File windows/build.ps1 -WixBin C:\BuildTools\wix314
```

构建脚本会先测试地址解析、局域网优先、连接失败回退和本地 HTTP 健康检查。安装包与校验文件位于 `windows/build/`。版本号由 Client.cs 中的 AssemblyVersion 决定。升级时应保留 UpgradeCode，提升前三段版本号。
