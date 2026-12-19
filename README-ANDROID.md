# Android 手机 / 电视客户端

## 电视端播放和遥控

电视、盒子和哈趣投影版共用以下按键。按返回先关闭选项或控制栏，再退出全屏。

| 位置 | 操作 |
| --- | --- |
| 画面 | 确定播放或暂停，左右快退快进 10 秒，下键进入控制栏 |
| 控制栏 | 左右切换功能，上键进入进度条。静音键上方可调音量。在小窗最右端再按右键可进入旁边的选集或频道面板 |
| 画质、倍速、频道分组、筛选等选项 | 确定展开，上下移动，左右翻页，确定应用，返回取消 |
| 搜索与资源设置 | 在输入框开头或末尾继续按左或右能离开输入框。数字框按确定后，上下微调，左右快速调整，确定应用 |
| 我的收藏、观看记录 | 左右浏览影片，按上键选中当前海报的移除按钮，再按确定才会移除 |

进入「资源设置 → 播放偏好」，选择家庭默认或观看记录、收藏中的影片。设置跳片头和片尾的秒数、自动下一集、弹幕和默认倍速，按「保存播放偏好」。单片设置优先，可选「恢复家庭默认」取消单片覆盖。手机和电脑还保留播放器下方的快捷设置。本集广告时段依赖当前进度，仍在播放器下方设置。

## 电视端夸克影院选集

从 1.1.11 起，电视、盒子和哈趣投影版可直接用遥控器选择集数、分享资源和视频文件。打开影视详情，选中「当前集数」并按确定。列表中按上下键移动、左右键翻页、确定应用，按返回取消。没有分集资料的影片可在「视频文件」中选择对应文件。

按下键可进入分享区域。已有转存时，可直接选择「播放此文件」，也可展开「搜索其他版本」。选择分享和文件后，按现有的自动转存设置处理。关闭自动转存时，选中「转存所选单集」并按确定。

新版电视安装包内置了适配 1.1.11 和 1.1.10 页面入口的脚本和样式。电脑和手机网页继续使用系统下拉框。

## 哈趣 K2 Pro 高亮版

下载 [VIPVideo-HaQu-K2-Pro.apk](https://github.com/loren1997/vipvideo-web/releases/download/android-latest/VIPVideo-HaQu-K2-Pro.apk) 或 [校验文件](https://github.com/loren1997/vipvideo-web/releases/download/android-latest/VIPVideo-HaQu-K2-Pro.apk.sha256)。投影版与通用版共用包名和证书，可覆盖安装。投影版固定横屏并开启遥控操作，首次登录会显示遥控密码键盘。系统桌面中的应用名为 VIPVideo Web。

1. 投影仪与 NAS 连接到同一局域网。用 U 盘将 APK 复制到投影仪，按系统提示安装。
2. 打开应用，选择「用遥控器输入 IP」。用方向键选数字和小数点，按确定输入。默认端口为 3000，其他端口可用冒号指定。选择「保存并连接」。需要完整 HTTPS 地址时可在原地址框中输入。
3. 用方向键和确定键输入家庭密码，选「登录」。按返回收起键盘。公开包不包含家庭地址，任何版本均不预置密码。

维护者可在正式签名前运行 `python android/tools/haqu_apk.py app-release-unsigned.apk haqu-unsigned.apk`，对同次构建的未签名包追加投影配置。使用同一证书分别签名并验签。通用版保持原有设备识别，后续升级投影仪请继续选择投影版。

## 通用版

1.1.9 起，无触屏且不支持 Leanback 的电视盒子会在登录时默认显示遥控键盘。用方向键选字符，按确定输入。最后一行可切换大小写、符号，输入空格、删除或登录。按返回收起，选中密码框再按确定可重新打开。需要系统输入法时，在第一列按左键选择切换。其他电视保留系统输入法，也可在登录按钮下选择「使用遥控键盘」。

这是 VIPVideo Web 的轻量原生 Java WebView 客户端。它连接你已经部署的 NAS 服务器，网页功能和家庭数据仍由服务器提供。没有广告 SDK、原生 JavaScript 桥或内置影视库。

1.1 系列支持从系统文件选择器添加本机字幕和导入资源配置。首次设置页、手机的“地址”菜单和电视的连接菜单都会显示当前 APK 版本。手机与电视仍使用同一个应用 ID 和安装包。

## 下载和安装

- 正式 APK：[VIPVideo-Web.apk](https://github.com/loren1997/vipvideo-web/releases/download/android-latest/VIPVideo-Web.apk)。首次下载前查看 [Android 构建](https://github.com/loren1997/vipvideo-web/actions/workflows/android-build.yml) 是否已成功发布。
- 校验文件：[VIPVideo-Web.apk.sha256](https://github.com/loren1997/vipvideo-web/releases/download/android-latest/VIPVideo-Web.apk.sha256)。手机与电视共用同一 APK，无需按 CPU 架构选择。
- 要求 Android 6.0 / API23 及以上，建议使用仍可更新系统 WebView 的设备。APK 不包含服务器，NAS 部署步骤见 [README-WEB.md](README-WEB.md)。

手机：下载 APK，按系统提示允许当前浏览器或文件管理器安装未知应用，再打开 APK 安装。电视：通过你使用的电视文件管理器或局域网传输工具拷入 APK，允许该工具安装未知应用后安装；应用会出现在支持 Leanback 的电视启动器中。部分厂商系统可能需要从“全部应用”进入。

同一签名的正式 APK 可以覆盖升级，地址和登录 Cookie 会保留。debug 仅供开发测试；debug 与正式包签名不同，切换时可能需要卸载旧测试包，再安装正式包。地址设置会随卸载清除，NAS 收藏和观看记录仍在服务器上。

## 首次连接和地址切换

公开版首次启动先填写家庭地址。电视和盒子也能使用遥控数字键盘，外网地址按需展开。自用包可在签名前加入 `assets/vipvideo-home.txt`，仅写一行家庭局域网 IPv4 地址，默认端口为 3000。应用仅在尚未保存地址时读取该文件。请勿公开上传带有家庭地址的自用包。

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| 家庭局域网地址（必填） | `http://192.168.1.20:3000` | 手机 / 电视与 NAS 在同一家庭网络时使用 |
| 外网地址（可选） | `https://video.example.com` | 离家后通过你已有的 HTTPS 反向代理、VPN 或穿透服务连接 |

填写服务器根地址，不附带密码、查询参数或 `#` 页面片段。外网优先使用 HTTPS，并使用有效证书；应用不会忽略证书错误。默认允许 HTTP 是为了访问家庭局域网服务器。

点击“保存并连接”后，应用在后台检查局域网 `/health`，最多等待约 1.8 秒；失败后再检查外网。两个地址都不可用时显示“重试连接”和“修改地址”。网页打开后输入你在 NAS 配置的 `APP_PASSWORD`。客户端不单独保存该密码，登录由网页的会话 Cookie 维持。

手机顶部点“重连”会优先检查局域网。点“地址”可以选择优先局域网、只使用外网或修改地址。两个地址相同时只检查一次。从已加载的页面进入“修改地址”，点“取消修改”或按返回键会回到原页面并放弃未保存的改动。局域网和外网通常是不同网页域名，首次切换可能需要各登录一次，收藏与进度仍来自同一服务器。网络变化后可手动重连。

外网地址由你已有的访问服务提供；此项目不创建或部署穿透服务。NAS 服务端应保留 `Host`，通过 HTTPS 访问时可设置 `COOKIE_SECURE=true`，见 Web 部署文档。仅通过家庭 HTTP 地址使用时保持默认 `false`。

## 手机与遥控器操作

小米电视和部分电视盒子的系统 WebView 较旧。新版服务会自动选择兼容脚本。如果 NAS 仍使用直接加载 `/app.js` 的旧页面，新版 APK 会在旧内核上提供随包附带的脚本和电视样式。登录、影片库与播放数据仍来自你填写的 NAS。启动失败时可重试连接或修改地址。

开发时修改 `web/public/app.js` 或 `legacy-runtime.js` 后，在 `web` 目录执行 `npm ci` 和 `npm run build:legacy`，一并提交生成的 `public/app-legacy.js`。网页和 Android 构建共用该文件。

手机使用触屏操作。电视自动横屏，遥控器可直接完成连接与切换。

1. **首次连接**时可直接输入家庭内网 IPv4。例如 `192.168.1.20` 会补全为 `http://192.168.1.20:3000`。自定义端口可填 `192.168.1.20:8080`。HTTPS、域名和 IPv6 请填写完整地址。点“保存并连接”即可进入网页。
2. **移动与确认**使用方向键和确认键。选中的按钮会高亮。输入框内的左右键可移动光标，上下键可离开输入框。
3. **修改地址、重连或退出**时，按菜单键打开连接菜单。无菜单键的遥控器可回到首页再按一次返回键。菜单中按返回键即可收起。电视浏览时隐藏顶部连接栏，给影片列表留出空间。

升级 NAS 网页服务后，可以用下面的按键操作电视界面。

| 场景 | 遥控器操作 |
| --- | --- |
| 首页、夸克影院 | 左右切换分类，确定后按 ↓ 进入海报。第一列按 ← 回到侧栏，按 → 回到刚才的海报。 |
| 筛选 | 选中「筛选」并按确定。用方向键移动，按确定选择，再选「查看影片」。返回键可收起面板，保留已选条件。 |
| 播放 | 画面上按确定暂停或继续，左右快退或快进 10 秒。按 ↓ 打开控制栏，左右选择画质、字幕、全屏等功能。 |
| 字幕 | 上下选择，按确定应用，按返回回到控制栏。再按返回收起控制栏。 |

返回键按层级关闭当前菜单、退出全屏、回到上一页。手机在最后一页按返回键会退出应用。电视在首页按返回键会打开连接菜单，可选“退出映家”。切到后台会暂停内置音视频。如果系统 WebView 拦截首次播放，点击网页“开始播放”即可。第三方播放页仍受其嵌入政策和设备 WebView 兼容性影响，可用“外部打开”交给系统浏览器。

### 本机字幕与配置

- 在播放器打开“字幕” → “本机文件”，选择一个 SRT、VTT 或 ASS 文件，最大 2 MiB。返回播放器后如已暂停，点播放继续。
- 在“资源设置” → “导入资源配置”中选择一个 JSON 文件，最大 1 MiB。确认内容后再点“校验并导入”。
- 仅接受系统文件选择器授予读取权限、能提供文件名和大小的单个文档。应用不申请整个存储空间的读取权限。若电视缺少系统文件选择器或云端文件无法识别大小，请尝试先保存到本地或改用夸克目录字幕。

## 更新 WebView 与兼容性

内置播放器依赖设备的 Android System WebView / Chrome。黑屏、M3U8 无法播放或全屏异常时，先通过设备应用商店更新 WebView 与 Chrome，再重新启动应用。播放器会先尝试直连、受限媒体转发和换源，仍失败时可自动或手动使用“兼容播放”，由 NAS 转为 H.264/AAC HLS，默认最高 720p，可手选最高 1080p 或 4K；APK 本身不执行转码。服务端每次只允许一个兼容任务，自动选择可用的 Intel VAAPI，失败后使用 CPU；核显部署见 [Web 部署说明](README-WEB.md#兼容播放与-intel-核显)。

兼容播放的跳转或倍速变更会重建视频流并继续保存原影片进度，直播固定 1 倍。长时间暂停后可能需要重新启动兼容播放。厂商停止更新的老电视、缺少 WebView 的系统和第三方源限制仍可能影响播放；兼容模式不绕过网站证书或 DRM。真实手机、电视和 NAS 硬件组合仍需在你的设备上验证。

## 构建与签名

构建固定使用 AGP8.13.2、Gradle8.13、JDK17、Android SDK35 / Build Tools35.0.0，兼容关系见 [Android 官方说明](https://developer.android.com/build/releases/agp-8-13-0-release-notes)。运行时没有第三方 SDK，仅使用 Android 系统 API。应用 ID 为 `io.github.loren1997.vipvideoweb`。

本地开发安装 JDK17、Gradle8.13 和 Android SDK35 后，在 `android/` 执行：

```sh
gradle --no-daemon --max-workers=2 :app:assembleDebug :app:lintDebug
```

配置 SDK 时使用本机 `ANDROID_HOME` 或被忽略的 `android/local.properties`。项目未提交二进制 Gradle Wrapper，CI 通过 [官方 Gradle Action](https://github.com/gradle/actions/tree/main/setup-gradle) 获取固定版本。

CI 使用构建序号作为 versionCode，对应版本名为 `1.1.<构建序号>`。每次会构建 debug APK、执行地址与文档校验测试及 Android Lint。安装 Web 开发依赖和 Chromium 后，也可在仓库根目录执行 `node android/test/ClientControls.mjs` 验证字幕菜单返回键和文件请求隔离。正式 APK 默认由维护者本地签名，长期私钥和口令保留在维护者控制的位置。

没有远端签名 Secrets 时，Actions 提供 `android-debug` 测试包、`vipvideo-android-unsigned` 未签名正式包，以及来自官方 SDK35 Build Tools 的 `vipvideo-android-signing-tool`。未签名包通过 `zipalign` 检查，由维护者下载到本机后使用同一发布密钥签名、验签并发布。未签名包和 debug 包不会覆盖公开的正式 APK。

如果维护者自行选择配置下列四个签名 Secrets，CI 也支持远端签名：密钥仅在临时目录解码，构建后使用 `apksigner` 验签、生成 SHA256，成功才更新固定 `android-latest` Release；签名构建或验签失败不会替换已发布 APK。密钥配置属于维护者的选择，默认本地签名不需要这些 Secrets。

仓库维护者在 **Settings → Secrets and variables → Actions** 配置以下四个 Secrets：

| Secret | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | 发布密钥库文件的 Base64 内容 |
| `ANDROID_KEYSTORE_PASSWORD` | 密钥库密码 |
| `ANDROID_KEY_ALIAS` | 发布密钥别名，例如 `vipvideo-web` |
| `ANDROID_KEY_PASSWORD` | 密钥密码 |

密钥由仓库维护者保管，不得提交密钥库、密码或私钥到 Git。保持同一发布密钥才能让用户覆盖升级，备份密钥库和密码至你控制的安全位置。

Android TV 声明及 WebView 行为依据 [Android TV 官方文档](https://developer.android.com/training/tv/get-started/create)、[WebSettings](https://developer.android.com/reference/android/webkit/WebSettings)、[WebChromeClient](https://developer.android.com/reference/android/webkit/WebChromeClient)。原项目许可及来源声明继续见根目录 `LICENSE` 和 [web/NOTICE.md](web/NOTICE.md)。

APK 编译、Lint 和未签名包对齐检查以 Actions 日志为准。默认发布策略的签名与验签在维护者本机完成，正式发布提供 SHA256 校验文件。手机与电视的真机遥控、系统文件选择器、硬件解码和外网切换仍需在设备上验证。
