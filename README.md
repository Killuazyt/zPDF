# zPDF

zPDF 是一个 Windows 桌面 PDF 阅读器。可以在英文书里双击选词、拖选几个字母，也可以在中文扫描书里跨行选段，直接查看译文。

## 安装与打开

使用 Windows 10 2004 或更高版本的 x64 系统，安装 [.NET 8 桌面运行时（x64）](https://dotnet.microsoft.com/download/dotnet/8.0) 和 [Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。应用随附阅读界面与 PDF.js，在无网络时也可打开本地图书。

双击已受信任的 `.msix` 安装，在开始菜单打开 zPDF。开发构建使用本地自签名，首次安装前请核对构建输出中的证书指纹与随包 `.cer`，在管理员 PowerShell 中将这份公钥证书导入本机的“受信任人”。随后用日常用户账户安装。

```powershell
# 在安装包所在目录运行，第一次信任开发证书时需要管理员权限
Import-Certificate -FilePath .\zPDF-signing.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople
# 日常用户账户
Add-AppxPackage -Path .\zPDF-0.2.0.0-x64.msix
```

## 阅读与划词

- 从 Windows 资源管理器把 PDF 拖到 zPDF 窗口，即可打开或切换图书。也可点击“打开文件”。
- 在正文上按住 Ctrl 并滚动滚轮，可围绕鼠标位置缩放。再次打开同一份 PDF 时，会恢复缩放、旋转和页内阅读位置。
- 有可用文字层的页面支持直接选择、双击选词和复制。纯扫描页在停留后自动识别，完成后可用同样的手势选取正文。原文字层错位时，可以重新识别当前页或框选一个区域识别。
- OCR 在本机运行，所需语言可在 Windows 的“设置 → 时间和语言 → 语言”中添加。默认自动识别，也可手选简中或英语。整页结果缓存在当前用户的应用数据目录，下次阅读时复用。
- 配置好翻译服务后，默认在划词结束时自动翻译。想自己控制每次调用，可在设置里开启手动翻译并保存。升级自 0.1.3 时沿用供应商和密钥，翻译模式切换为新的默认值。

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
cd ..
dotnet build src/ZPdf/ZPdf.csproj -c Release
dotnet run --project tests/TranslationChecks
./packaging/Build.ps1 -DevelopmentCertificate
```

构建脚本默认把签名的 x64 MSIX 和公钥证书放入仓库同级的 `dist` 目录，签名私钥保存在 Windows 证书存储中。正式发布可传 `-CertificateThumbprint` 使用自己的代码签名证书。安装包依赖系统共享的 .NET 桌面运行时和 WebView2。

前端测试先构建阅读器，再生成一份 PDF 验证按需读取、截短响应和换书取消。翻译测试用本地模拟 HTTP 响应验证三种协议、签名、凭据隔离、错误和超时。Windows OCR 的最终验收应在安装后的应用中进行，可用一份有文字层的 PDF 和一份扫描 PDF 检查跨行拖选、旋转后框选和重开后的缓存。
