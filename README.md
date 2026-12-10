# zPDF

zPDF 是一个 Windows 本地图书阅读器，支持 PDF、EPUB、TXT、MOBI 和 AZW3。在中文扫描书里可以跨行选字、复制，在需要翻译的外文书里可以单独开启划词翻译。

## 安装与打开

在 [GitHub Releases](https://github.com/Killuazyt/zPDF/releases/latest) 下载 Windows x64 安装包和配套公钥证书。

使用 Windows 10 2004 或更高版本的 x64 系统，安装 [.NET 8 桌面运行时（x64）](https://dotnet.microsoft.com/download/dotnet/8.0) 和 [Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。应用随附阅读界面与 PDF.js，在无网络时也可打开本地图书。

双击已受信任的 `.msix` 安装，在开始菜单打开 zPDF。开发构建使用本地自签名，首次安装前请核对构建输出中的证书指纹与随包 `.cer`，在管理员 PowerShell 中将这份公钥证书导入本机的“受信任人”。随后用日常用户账户安装。

```powershell
# 在安装包所在目录运行，第一次信任开发证书时需要管理员权限
Import-Certificate -FilePath .\zPDF-signing.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople
# 日常用户账户
Add-AppxPackage -Path .\zPDF-0.5.1.0-x64.msix
```

## 阅读与划词

- 把图书拖到窗口，或点击“打开文件”。也可以在 Windows 的“打开方式”中选择 zPDF。
- 首页顶部可继续上一本书，下方的近期书架按最近打开时间排列。点击封面即可续读。PDF 取第一页，EPUB 和 Kindle 图书优先用内嵌封面，其他图书按书名生成封面。阅读时点击左上角“书架”即可切换。文件搬家后可重新定位，“移除”和“清空近期”会移除相应记录和封面缓存，原书与续读位置保留。升级后首次成功打开的图书会加入书架。
- 在正文上按住 Ctrl 并滚动滚轮，可围绕鼠标位置缩放。再次打开同一份 PDF 时，会恢复缩放、旋转和页内阅读位置。
- 有可用文字层的页面支持直接选择、双击选词和复制。纯扫描页在停留后自动识别，完成后可用同样的手势选取正文。原文字层错位时，可以重新识别当前页或框选一个区域识别。
- OCR 在本机运行，所需语言可在 Windows 的“设置 → 时间和语言 → 语言”中添加。默认自动识别，也可手选简中或英语。整页结果缓存在当前用户的应用数据目录，下次阅读时复用。
- 每本书首次打开时翻译默认关闭。勾选工具栏上的“启用翻译”后，配置好的服务会在划选结束时翻译。想逐次决定，可在设置里选择“手动翻译”。下次打开同一本书会记住开关。关闭翻译时仍可以选字、复制或在 PDF 上框选识别。

## 导航、搜索和批注

- 点击左上角的应用图标可查看本机版本和本版更新。点击「检查更新」会查询 GitHub 的最新正式版本，「GitHub 发布页」在默认浏览器中打开。
- 阅读时点「导航与搜索」查看目录。PDF 可以浏览页面缩略图，电子书可以跳到章节。按 Ctrl+F 搜索整本书，点击结果定位原文，按 F3 或 Shift+F3 前后切换。扫描 PDF 会显示待识别页数，可点击「识别待搜索页」并随时取消后续页的处理。
- 点击「书签与批注」或按 Ctrl+D 给当前位置加书签。划选正文后点「高亮选区」，或按 Ctrl+Shift+H。列表内可以重命名、编辑笔记、跳回原文或移除记录。五种格式的书签和批注均按图书指纹保存在本机的 WebView2 用户数据中。
- 扫描 PDF 里只想读一行时，点「框选识别」，沿文字拖动或画框。预览框就是送去识别的区域。「复制原文」复制框内结果，开启翻译后也只发送该选区。要为整页建立可划选的文字层，可切回「划词」后点「识别本页」。

在密排扫描页上，从目标短语的第一个字拖到最后一个字，横向轻划时预览框会贴合印刷行。要选两行，上下拉开选框，包住两行的首尾。在有清晰栏间空白的双栏页上，也可以在「划词」模式里沿一栏跨行选择。

## 扫描 PDF 纠错与翻译复用

在识别过的文字上划选，或用「框选识别」圈出有误的一行，点击「纠正识别」。对照扫描原图逐行修改，点「保存纠正」。也可先点「重新识别选区」，核对机器给出的新文字再保存。纠正保存在本机，按图书内容和书页位置匹配；重开同一本书、改名或移动文件后仍可使用。划词、复制、翻译和全文搜索都会读取纠正后的文字。整页重新识别时会保留已保存的纠正。

如果选框切进了已有的单词，应用会提示扩大选区。把完整的词圈进来再纠正，即可保留相邻文字。首次在没有整页识别缓存的页面保存纠正时，应用会在本机识别一次整页，让选区外的文字也能被搜索到。框选翻译仍只发送所选文字。

同一个阅读窗口里，在相同翻译服务、账号、模型和目标语言下重复划选相同原文，会复用近期成功译文。相同请求正在进行时会共用结果，失败后可以重试。「测试连接」每次都会访问所选服务。关闭窗口会清除内存中的译文缓存。

## 电子书格式

| 格式 | 阅读支持 |
| --- | --- |
| EPUB | 支持无 DRM、可重排的 EPUB 2/3，包括章节目录、插图和书内链接。可通过工具栏切章和调整字号，重开时恢复到上次阅读的段落。 |
| TXT | 识别 UTF-8、UTF-16 和 GB18030（含常见 GBK 中文文本）。根据“第一章”“Chapter 1”等章标题建立目录。 |
| MOBI / AZW3 | 支持无 DRM 的可重排 Mobipocket 和 Kindle KF8 图书，提取正文、可识别的书内插图与目录，使用阅读器的字体和版式。 |

这些格式均可离线阅读、复制和按书开启翻译。TXT 与 Kindle 文件在内存中转换为阅读器可排版的章节，原文件保持原样。带 DRM 或固定版式的电子书会显示相应提示。

## 翻译配置

在阅读器的设置里选择供应商并保存。“测试连接”使用固定的短句。翻译请求只包含所选文字和目标语言等接口必需字段。账号密钥保存到当前用户的 Windows 凭据管理器。

| 服务 | 需要填写 | 接口 |
| --- | --- | --- |
| OpenAI 兼容 | Base URL、模型名、API Key。本机回环服务可以省略 Key | Chat Completions，支持形如 `https://example.com/v1` 的基址 |
| 阿里云通用翻译 | 已授权机器翻译的 AccessKey ID 和 AccessKey Secret | [TranslateGeneral](https://help.aliyun.com/zh/machine-translation/developer-reference/api-alimt-2018-10-12-translategeneral) |
| 腾讯云混元翻译 | TokenHub API Key，默认轻量翻译模型 `hy-mt2-lite` | [TokenHub 翻译模型](https://cloud.tencent.com/document/product/1823/132252) |

阿里云通用翻译的免费试用额度由账户共享，超额后可能产生费用。腾讯旧文本翻译的资源包已调整，腾讯预设连接 TokenHub。具体额度以账户控制台为准。[阿里云计费说明](https://help.aliyun.com/zh/machine-translation/product-overview/billing-overview) · [腾讯云调整公告](https://cloud.tencent.com/announce/detail/2448)

## 构建与测试

开发环境使用 .NET 8 SDK、Node.js 22.13+ 或 24+、Windows 10/11 SDK x64 打包与签名工具。仓库使用 WPF／WebView2、本地 PDF.js 和 Windows.Media.Ocr。图书和参考仓库放在项目的上一级目录。

```powershell
cd web
npm.cmd ci
npm.cmd test
npm.cmd run test:epub
cd ..
dotnet build src/ZPdf/ZPdf.csproj -c Release
dotnet run --project tests/TranslationChecks
dotnet run --project tests/OcrChecks
./packaging/Build.ps1 -DevelopmentCertificate
```

构建脚本默认把签名的 x64 MSIX 和公钥证书放入仓库同级的 `dist` 目录，签名私钥保存在 Windows 证书存储中。正式发布可传 `-CertificateThumbprint` 使用自己的代码签名证书。安装包依赖系统共享的 .NET 桌面运行时和 WebView2。

前端测试先构建阅读器，再生成一份 PDF 验证按需读取、截短响应和换书取消。翻译测试用本地模拟 HTTP 响应验证三种协议、签名、凭据隔离、错误和超时。Windows OCR 的最终验收应在安装后的应用中进行，可用一份有文字层的 PDF 和一份扫描 PDF 检查跨行拖选、旋转后框选和重开后的缓存。
