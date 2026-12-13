# 小米遥控器语音助手

将第一代小米蓝牙语音遥控器用于 Windows 操作与微信输入法语音输入。此项目是 [VibeCoding Voice](https://github.com/mac20777/vibecoding-voice) 0.5.18 的非官方改造，与小米和腾讯无关联。

> 测试版：功能已在开发者的 Windows 电脑和一只第一代遥控器上测试，其他遥控器批次、蓝牙适配器和全新系统的兼容性尚待验证。欢迎反馈问题。

## 功能

- 按住语音键说话，松开后可由微信输入法识别并输入；也可使用下方的本地 Whisper 链路。
- 方向键、确认、返回和音量操作；长按上下键切换 Codex 对话。
- 长按主页打开应用切换器，方向键选择、确认键切换。
- 长按确认进入或退出鼠标模式：方向键微调或长按移动，确认键单击或双击。空闲时默认 60 秒退出，可在软件中设置。
- 为 Codex、微信、QQ、Obsidian 等应用学习输入框，短按菜单键聚焦；也可在软件设置中重新学习。应用是否暴露可聚焦控件取决于其实现。

## 遥控器按键图（Orca + VB-CABLE 模式）

> 下图为按键功能示意，不代表遥控器外壳和按键的真实比例。当前常驻链路把遥控器按键转换成 Windows 键盘事件，并把语音送入 `CABLE Output`。

```text
                  ┌──────────────────────────┐
                  │ 小米蓝牙语音遥控器（示意）│
                  └──────────────────────────┘

        ┌────────────┐          ┌────────────┐
        │    电源    │          │    语音    │
        │  静音切换  │          │  按住说话  │
        └────────────┘          └────────────┘

                         ┌────────────┐
                         │    Home    │
                         │  Alt-Tab   │
                         └────────────┘

                              ↑
                         ┌────────────┐
                    ←    │     OK     │    →
                         └────────────┘
                              ↓
                  方向键：短按移动，长按连发

        ┌────────────┐          ┌────────────┐
        │    返回    │          │    菜单    │
        │ 删除/连续删│          │ 聚焦并输入@│
        └────────────┘          └────────────┘

        ┌────────────┐          ┌────────────┐
        │   音量－   │          │   音量＋   │
        │  系统音量  │          │  系统音量  │
        └────────────┘          └────────────┘
```

| 按键 | 功能 |
| --- | --- |
| 语音键 | 按住开始采集遥控器麦克风，并临时静音 Windows 默认播放设备；松开或取消后恢复原来的静音状态，再由使用 `CABLE Output` 的输入法识别。当前 Orca 配置使用豆包输入法。 |
| 电源键 | 按一次静音，再按一次取消静音。 |
| 上 / 下 / 左 / 右 | 发送方向键；短按移动一次，长按约 380ms 后连续移动。在 Alt-Tab 窗口切换器中选择窗口时会自动降速。 |
| OK / 确认键 | 发送 Enter，用于确认、提交或提交 Orca 消息；在 Alt-Tab 中确认窗口，在 `@` 机器人/文件列表中选择项目。 |
| 返回键 | 发送 Backspace；短按删除一个字，长按约 320ms 后连续删除。在 Alt-Tab 中取消切换，在 `@` 列表中按返回并回到输入框。 |
| Home 键 | 打开或继续切换 Alt-Tab 窗口；随后可用方向键选择、OK 确认、返回取消，15 秒无操作会自动确认。 |
| 菜单键 | 激活并聚焦 Orca 输入框，然后输入 `@`，打开机器人或文件提及列表。 |
| 音量－ / 音量＋ | 分别降低或提高 Windows 系统音量。 |

补充说明：

- 返回键和方向键在松开后会立即停止连发；抓包重启或程序退出时也会停止，避免按键卡住。
- 说话期间只静音播放端，遥控器麦克风和 `CABLE Output` 输入链路不受影响；松开、取消、抓包重启或程序退出都会恢复原静音状态。
- 语音松开后不会强制提交；需要提交时按 OK，或者让输入法自行完成上屏。
- 下文的桌面版安装包和本地 Whisper 链路仍保留各自原有的按键设置；上表描述的是当前 `scripts/xiaomi-orca/` 常驻桥接模式。

## 安装与首次配置

需要 Windows x64、第一代小米蓝牙语音遥控器和蓝牙适配器。使用安装包时请按向导安装或确认 USBPcap、VB-CABLE，安装并启用[微信输入法](https://z.weixin.qq.com/)，在微信输入法的语音设置中选择 `CABLE Output`。安装 USBPcap 后可能需要手动重启。若蓝牙已被其他设备占用，请先断开，再根据向导配对。

安装后从桌面启动，跟随引导完成设置。USBPcap 安装需要管理员权限；程序日常使用以普通用户启动。完整说明见 [安装与使用](packaging/windows/README-安装与使用.txt)。安装包尚未签名，Windows 可能提示未知发布者。

从 [Releases 下载首个测试安装包](https://github.com/ToStardust/xiaomi-remote-voice/releases/tag/v0.1.0-beta.1)。源码仓库不包含驱动、微信输入法或编译产物；如需自行构建，请参照 [构建说明](docs/BUILD-WINDOWS.md) 获取依赖。

## 本地 Whisper 语音输入（可选）

仓库还提供一条不依赖 VB-CABLE、微信输入法或云端语音 API 的本地链路：

```text
遥控器语音键
→ USBPcap 捕获 HID 通知
→ 57 字节 mSBC 帧解码为 PCM16LE 16 kHz 单声道
→ faster-whisper 识别
→ 自动粘贴到当前输入框
```

音频来自遥控器 HID 通知，不是 Windows 系统麦克风，因此普通录音软件不能直接录制。

前置条件：

- Windows x64、USBPcap，以及已与电脑配对的小米蓝牙语音遥控器。
- Python 3.10+，并安装 `faster-whisper`：`python -m pip install faster-whisper`。
- 默认只使用本机缓存。某个模型尚未缓存时，首次运行加 `--model-download` 下载。

先检查 Python、模型和抓包目标（首次抓包可能需要管理员权限）：

```powershell
node scripts\xiaomi-remote-local-whisper.mjs --python python.exe --doctor
```

常驻监听；按下语音键前先聚焦目标输入框：

```powershell
node scripts\xiaomi-remote-local-whisper.mjs --python python.exe --save-wav
```

常用选项：

- `--dry-run` / `--no-inject`：只打印识别结果，不注入文本。
- `--once`：完成一次语音会话后退出。
- `--save-wav`：把每段音频保存到 `tmp/xiaomi-local-whisper/`。
- `--debug-capture`：打印原始 ATT 通知和抓包字节数。
- `--model tiny|base|small|medium`、`--model-download`、`--enter`：选择模型、允许下载、注入后按回车。
- `--transcribe-wav PATH`：不抓包，直接测试一段 WAV。

## Orca + VB-CABLE 桥接（可选）

`scripts/xiaomi-orca/` 是另一条常驻链路：遥控器 HID 通知解码后送入 VB-CABLE，供豆包等输入法使用，同时把方向键、返回键、菜单键和 Home 键映射为 Orca 的操作。安装和日志说明见 [`scripts/xiaomi-orca/README.md`](scripts/xiaomi-orca/README.md)。

## 隐私

适配版默认仅在本机监听，并关闭转写记录。微信输入法链路的语音识别由微信输入法提供，数据处理以其说明为准；本地 Whisper 链路在电脑本机推理，只有显式使用 `--model-download` 时才联网下载模型。

## 源码与致谢

本项目基于 [mac20777/vibecoding-voice](https://github.com/mac20777/vibecoding-voice)，上游基线为 `02a77999ec9b5a9e8b072d1333eb3dcff1b81932`（0.5.18）。保留上游 [MIT 许可证](LICENSE)和[原 README](docs/UPSTREAM-README.md)。

- `desktop/`、`src/`、`scripts/xiaomi-remote-input.mjs`：桌面程序、USB 数据处理及适配。
- `remote-companion/`：鼠标、输入框聚焦与窗口切换等 Windows 组件。
- `packaging/windows/`：安装包构建、服务安装和说明。
- [USBPcap](https://desowin.org/usbpcap/) 按其官方许可提供；[VB-CABLE](https://vb-audio.com/Cable/) 为 VB-Audio 的 Donationware，请按作者条款使用并考虑支持作者。两者不在源码仓库中。
