# 哔哩哔哩 听！（Bilibili-Listen）

`听！` 是一个适用于B站网页版的听视频插件。装好后，播放器底栏会多一个 `听！` 开关。点一下进入听视频模式：画面不再加载，声音正常播放，可以减少资源占用以及流量消耗。适合听ASMR、电台、有声书，或者单纯把视频当背景音的情况。

![听！效果](https://raw.githubusercontent.com/AmanoRenard/Pictures/refs/heads/main/Bilibili-Listen/01.jpg)

当前版本：1.0.1

## 安装

先装好 [Tampermonkey (篡改猴)](https://www.tampermonkey.net/)，然后打开 [bilibili-listen.user.js](https://raw.githubusercontent.com/AmanoRenard/Bilibili-Listen/main/bilibili-listen.user.js)，按照提示安装。

## 用法

视频页里，听视频模式在开启后，底栏显示类似 `114Kbps(720P)` 的当前音频码率。

听视频模式下也能通过切换清晰度来调整音质，切换时会显示 `正在切换…`。

`记忆听！` 在播放器的设置面板里，也可以在 `听！` 上右键切换。它决定换视频或直播间后是否保持听模式。

直播的音视频是混在一起的，无法实现只加载音频，所以插件会隐藏画面并降到不低于 720P 的最低档位，音质不变。

## 注意

- 支持视频和直播页面，不支持番剧、影视剧。
- 直播无法实现纯音频，只能降低画质并隐藏画面，但音质不会被压低。
- 如遇官方播放器样式更新，插件可能失效，可在控制台查看输出日志。

## 链接

- 仓库：<https://github.com/AmanoRenard/Bilibili-Listen>
- 问题反馈：<https://github.com/AmanoRenard/Bilibili-Listen/issues>
- 直接安装：<https://raw.githubusercontent.com/AmanoRenard/Bilibili-Listen/main/bilibili-listen.user.js>
