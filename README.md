# Codex 工作台 for iStoreOS

在 iStoreOS 桌面或 LuCI 的「服务 → Codex 工作台」中配置 Codex、连接 ChatGPT、发送任务、查看回复或停止任务。安装程序沿用 Codex CLI 0.166.0，对 npm 官方发布包校验 SHA-512 后安装到数据盘。

## 安装和首次使用

1. 本版本支持 iStoreOS 24.10.8 和 25.12.6（x86_64、musl）。24.10 使用 IPK，也可以在 iStore 手动安装页面导入 `codex-istore_0.3.6-1_x86_64.run`。25.12 使用 APK，主包内含工作台专用的 Node.js 运行时。
2. 打开 **Codex**，点击 **一键配置**。工作台默认选用可写、可执行且空间充足的挂载盘。也可以手动选择。首次下载建议预留至少 2 GiB。
3. 在 ChatGPT 的安全设置开启设备码授权。工作台显示设备码后，打开登录页并输入该码。授权完成后，工作台自动进入对话页。受管理账号可能需要工作区管理员开启设备码。 [OpenAI 设备码登录文档](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)
4. 登录后即可发送任务。默认以 **只读**方式运行。需要修改项目文件时，在发送前切换到 **允许编辑工作区**。
   输入框按 **Enter** 发送，按 **Shift+Enter** 换行。输入法选字时，Enter 只确认输入。
   可在输入区选择模型和其支持的推理级别。通过「添加图片」选择文件，或在输入框粘贴截图，每条任务最多 3 张 PNG、JPEG 或 WebP 图片，每张最多 3 MiB。
   Codex 的回复和历史记录会渲染 Markdown，包括标题、列表、表格、引用、代码和链接。回复中的外部图片会显示为可打开的链接。
   Codex 在执行中需要确认信息时，当前对话会显示问题和选项。提交答案后它会继续同一轮任务，等待期间也可以停止任务。

## 工作区和升级

页面会显示项目目录的实际路径。点击 **更改目录** 或输入 `/project`，可选择数据盘上 `codex-istore` 服务账号可访问的项目绝对路径，例如 `/mnt/sata2-4/my-project`。清空路径可回到默认目录 `/mnt/<数据盘>/codex-istore-runtime/gui/workspace`。只有目录本身会被挂载进沙箱。服务账号只有读取权限时，工作台会禁用编辑模式。管理员共用目录设置，切换后生效于后续任务。

最近对话每一行的 **⋯** 菜单中都有 **删除**。也可以输入 `/delete` 删除当前对话。确认后由 Codex 永久删除该对话的原生记录和相应的子代理会话。如果另一个分支仍引用这段记录，请先删除该分支。顶部的 **隐藏历史** 和 **显示历史** 可切换会话栏，浏览器会记住该选择。`/archive` 将对话从最近列表移出并保留记录，`/archived` 可以恢复或删除已归档的对话。工作台可打开最近 25 段对话，按界面传输预算载入每段最近 8 轮的内容。展开消息内的 **推理与活动** 可查看模型提供的公开摘要、命令及工具调用、文件变更和子代理活动。

输入 `/` 查看可执行的指令和已启用的技能。`/skills`（也可输入 `/skill`）列出当前目录的原生技能。输入 `$` 可选择技能和已连接应用。项目技能沿用 Codex 的 `.agents/skills` 目录及 `SKILL.md` 格式。`/review` 使用当前 Git 仓库。`/plugins` 显示本地目录和已安装的远端插件，支持添加当前项目的原生插件市场、安装、启用、停用和卸载。插件技能用 Codex 返回的 `$插件名:技能名` 格式。第三方应用授权、账号权益和桌面专用功能仍取决于相应的 Codex 客户端。 [Codex App Server 文档](https://learn.chatgpt.com/docs/app-server) · [Codex 插件文档](https://learn.chatgpt.com/docs/plugins)

GUI 的项目空间、认证和会话数据使用数据盘上的独立目录。已授权使用工作台的 LuCI 管理员共用该 ChatGPT 登录和对话记录。

从 0.1.x 升级时，工作台会检测并复用已验证的 CLI 运行程序。GUI 登录需要单独完成。原有 SSH 用法继续可用。

```sh
codex-istore install /mnt/<数据盘>
codex-istore run login --device-auth
codex-istore run
```

工作台启动时会检查文件访问和网络隔离。运行程序需要 Linux 用户命名空间和随 CLI 打包的 bubblewrap。通过 `codex-istore status` 查看运行程序状态，通过 `logread -e codex-istore` 查看服务启动日志。卸载后数据盘上的运行程序、会话和项目文件会保留。

## 构建与提交

- `luci-app-codex-istore/` 包含 LuCI 页面、工作台服务和 CLI 安装入口。
- `app-meta-codex-istore/` 提供 iStore 元数据。
- `scripts/build-ipk.sh` 在 iStoreOS 本机构建主包、独立简体中文包和元包。
- `scripts/build-run.sh` 将 IPK 组合成适用于 24.10 的 iStore 手动安装文件。
- 使用 OpenWrt 25.12 x86/64 SDK 构建 APK。主包只打包 [Node.js 官方发布](https://nodejs.org/en/blog/release/v22.24.0)中的 x64 musl 可执行文件及许可证，并在构建时校验 SHA-256。使用 `sh scripts/test-sdk-apks.sh <主包.apk> <中文包.apk> <元数据包.apk>` 验证产物。

```sh
node --test scripts/test-workspace.cjs scripts/test-markdown.cjs
sh scripts/build-ipk.sh dist/v0.3.6
sh scripts/build-run.sh dist/v0.3.6
sh dist/v0.3.6/codex-istore_0.3.6-1_x86_64.run --check
sh scripts/test-sdk-packages.sh dist/v0.3.6/luci-app-codex-istore_0.3.6-1_x86_64.ipk dist/v0.3.6/app-meta-codex-istore_0.3.6-1_all.ipk dist/v0.3.6/luci-i18n-codex-istore-zh-cn_0.3.6-1_all.ipk
```

`--check` 只校验包内容。提交到 iStore 软件源时，使用与目标固件匹配的 OpenWrt SDK 构建主包和独立语言包。元数据配方及图标在 iStore 元数据仓库提交。 [iStore 软件包提交说明](https://github.com/istoreos/istore-repo#pr指南) · [iStore 元数据提交说明](https://github.com/istoreos/openwrt-app-meta#在线提交流程)
