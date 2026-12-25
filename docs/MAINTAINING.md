# 在另一台电脑维护 zPDF

## 先判断哪些东西要保留

| 内容 | 换机方式 |
| --- | --- |
| 源码、打包素材、依赖锁、回归测试和工作流 | 从 [GitHub](https://github.com/Killuazyt/zPDF) 克隆。开发和自动验证都不依赖旧工作区、个人样书或其他 Git 仓库。 |
| 可直接使用的应用 | 从[正式发行页](https://github.com/Killuazyt/zPDF/releases/latest)下载免安装 ZIP 或 MSIX。源码压缩包不含编译好的应用。 |
| 近期阅读、位置、批注、纠错、可选问答 | 在旧电脑原来使用的应用里先导出 `.zpdfbackup`，另存原书并在新机抽查。详见 [README](../README.md#换电脑重装或清理文件前)。 |
| 翻译和问答服务 | 在新机重新填写。备份不读取 Windows 凭据管理器。请通过自己的密码管理工具保管凭据。 |
| 代码签名 | 历史开发私钥保存在签名用户的 Windows 证书存储，创建时已设为不可导出。Git、MSIX 和 `.cer` 都无法恢复它。在新电脑可直接构建 ZIP，也可以用新证书签发 MSIX。 |

删除工作副本前先用 `git status --short`、`git log origin/main..HEAD --oneline` 确认没有遗漏本地修改和未推送的提交。需要发布权限的维护者应另外确保能登录 GitHub 并通过双因素验证。构建依赖需要联网获取，仓库不充当离线镜像。

## 从干净目录启动

使用 Windows x64 和 64 位 PowerShell。选择较短、可写的父目录，安装 Git、Microsoft Edge 和 [WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/)。完整 OCR 测试还需 Windows 英语文字识别。阅读中文扫描件时再安装中文 OCR。

```powershell
git clone https://github.com/Killuazyt/zPDF.git
Set-Location zPDF
.\scripts\Use-BuildTools.ps1
.\scripts\Verify.ps1
.\packaging\Build.ps1
```

- `Use-BuildTools.ps1` 用 Windows 自带的 `curl.exe` 下载官方 x64 ZIP，校验固定摘要，解压到仓库外的 `../.tools/zPDF`。只影响当前 PowerShell 进程。打开新窗口可重跑，会复用已准备好的工具。也可以自行安装 [.NET 10 x64 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) 和 [Node.js 24](https://nodejs.org/dist/latest-v24.x/)，跳过该脚本。
- `Verify.ps1` 用 `npm ci` 还原锁定的依赖，测试前端和浏览器，按 `packages.lock.json` 还原并编译宿主，运行模拟翻译、选段问答、书架、备份、OCR 和 WebView2 桌面迁移测试。测试生成样书，外部 API 由模拟服务替代。可设置 `BROWSER_PATH` 指向 Edge 或 Chrome 的可执行文件。
- Windows Server 镜像可能没有英语 OCR。仅在该场景可传 `-AllowMissingEnglishOcr`，这会明确报告跳过实际 OCR，仍执行备份校验。无桌面环境可传 `-SkipDesktop`。发布前在 Windows 桌面运行一次不带这两个选项的检查。
- 需要查看迁移界面时，可在前端构建后运行 `dotnet run --project tests/DesktopChecks -c Release -- --screenshots ../.scratch/check-070`。使用尚不存在的输出目录。截图仅显示生成的测试图书。测试在独立 WebView2 配置下运行，文件选择由临时路径代替。
- `Build.ps1` 重新构建前端，在同级 `.scratch` 中创建独立发布目录。默认向同级 `dist` 输出自带 .NET 运行时的 ZIP 和 `SHA256SUMS.txt`，可通过 `-OutputDirectory` 指定新输出目录。卸载应用或清理数据前先导出阅读备份。

日常改动后，可以在仓库根运行 `npm.cmd --prefix web test`、`npm.cmd --prefix web run test:epub`、`dotnet run --project src/ZPdf -c Release`。修改前端后需先生成 `web/dist`。运行主程序可能使用本机常用阅读配置，隔离验证请用 DesktopChecks。

## 代码入口与依赖

| 位置 | 作用 |
| --- | --- |
| `src/ZPdf/ReaderWindow.cs` 与 `web/src/bridge.mjs` | WPF、WebView2 消息、图书身份、分块读取和文件选择。浏览器不接收可任意读写的文件路径。 |
| `web/src/app.mjs`、`epub.mjs`、`other-books.mjs` | PDF.js、EPUB 及其他电子书阅读、排版与选区。 |
| `web/src/navigation.mjs`、`annotations.mjs`、`qa-panel.mjs` | 搜索与跳转、书签和摘录、选段问答。 |
| `src/ZPdf/Ocr*.cs`、`TranslationService.cs`、`Qa*.cs` | 本机 OCR、翻译和问答服务。不要提交真实凭据、调用日志或个人样书。 |
| `ReadingBackup.cs`、`OcrBackup.cs`、`ReadingLibrary.cs` 与 `web/src/backup-*.mjs` | 归档、校验、冲突处理、批量定位和预览。 |
| `web/package-lock.json`、`src/ZPdf/packages.lock.json`、`global.json` | npm 依赖、WebView2 NuGet 依赖及 SDK 主版本。升级后检查锁文件和许可声明。 |
| `web/src/vendor` | 随仓库维护的 epub.js CFI 与 foliate-js MOBI 子集。来源和变更记录在同目录声明或文件头。 |
| `packaging` 与 `.github/workflows/windows.yml` | 发行版本、图标、文件关联、构建校验及独立 Windows 运行器。 |

更新工具链需同时核对 `Use-BuildTools.ps1` 和 Windows 工作流中的版本。固定摘要取自 [Microsoft .NET 发行元数据](https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json) 与 [Node.js 24 的校验清单](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)。更新 WebView2 包后运行 `dotnet restore src/ZPdf/ZPdf.csproj --force-evaluate`，审阅锁文件差异，再运行完整检查。

## 在新电脑签发 MSIX

仅生成 ZIP 无需 Windows SDK、证书或管理员权限。要生成 MSIX，请安装 [Windows SDK](https://developer.microsoft.com/windows/downloads/windows-sdk/) 的 x64 MakeAppx 和 SignTool。

```powershell
# 开发者本机可用已有同名证书，找不到时创建不可导出的新开发证书
.\packaging\Build.ps1 -DevelopmentCertificate
# 或者指定当前用户证书存储中有私钥的代码签名证书，二选一
.\packaging\Build.ps1 -CertificateThumbprint <证书指纹>
```

签名构建会同时生成 ZIP、MSIX、公开证书和校验文件。脚本核对同一批次两种包的公共文件，并检查签名证书。请再执行 `Get-AuthenticodeSignature` 核对签名信任状态。只从核验过的发行源获取证书。更换自签名证书后，使用安装包的机器需要重新信任新的公钥。发布者身份变化可能影响覆盖升级，请保留旧安装包和阅读备份，验证后再迁移。可以改用 ZIP。不要在仓库、日志或发行页保存签名私钥、PFX、API Key 或访问令牌。参见 [Microsoft 签名说明](https://learn.microsoft.com/windows/msix/package/signing-package-overview) 与[证书创建说明](https://learn.microsoft.com/windows/msix/package/create-certificate-package-signing)。

## 发布一个新版本

1. 同步 `web/package.json` 和 `web/package-lock.json` 的版本、`src/ZPdf/ZPdf.csproj` 的 Version、`packaging/AppxManifest.xml` 的四段版本。例子为 `0.7.0` 和 `0.7.0.0`。更新关于窗口、README 和 AGENTS。
2. 完整运行 `Verify.ps1`，检查 `git diff --check` 及 `git status --short`。推送到 main 后确认 [Windows 工作流](https://github.com/Killuazyt/zPDF/actions/workflows/windows.yml) 成功。该工作流只读仓库，在干净的 Windows 上验证和打包 ZIP，不持有签名证书或用户密钥。CI 文件会过期，正式包要另发 Release。
3. 从待发布提交做一次全新克隆，使用空输出目录构建。确认 `packaging/Test-Release.ps1 -Directory ../dist -RequireSignature` 通过。实际启动解压版和安装版，核对关于页、文件关联、样书、OCR 和迁移。签名时需要 Windows SDK。不要将 `.scratch`、`.tools`、`dist` 提交到 Git。
4. 在 GitHub Releases 针对验证过的提交发布正式标签，如 `v0.7.0`。只附本次的 ZIP、MSIX、`zPDF-signing.cer` 与 `SHA256SUMS.txt`，在发布说明写出公钥指纹。先草稿检查，发布后重新下载，核对每个文件的 SHA-256。应用仅在点击「检查更新」时读取该仓库最新正式版标签，不会自动安装。

## 备份格式 v1

`.zpdfbackup` 是未加密 ZIP。清单 `manifest.json` 包含版本、创建时间、书架、定位、批注、可选对话与纠错页索引，另存 `manifest.sha256` 和编号的 `ocr/*.json`。摘要用于发现误损，不代表文件可信。导入不按归档路径解压文件。校验层限制清单 24 MiB、单页 4 MiB、纠错 8192 页和全部未压缩内容 160 MiB。更改格式时继续兼容旧版，或明确拒绝不支持的版本。分存储区写入，若磁盘空间不足等导致中断，已有数据仍保留，可重试。若某页已有纠错，不会逐行拼接同页的另一份修改。
