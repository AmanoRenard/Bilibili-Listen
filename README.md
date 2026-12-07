# 哔哩哔哩 听！（Bilibili-Listen）

`听！` 是一款适用于 bilibili 网页 PC 端的听视频插件。安装后，播放器底栏会出现 `听！` 开关。点击即可进入听视频模式：画面停止加载，声音正常播放，可以减少资源占用与流量消耗。适合听ASMR、电台、有声书，或是单纯把视频当作背景音。

![听！效果](https://raw.githubusercontent.com/AmanoRenard/Pictures/refs/heads/main/Bilibili-Listen/01.jpg)

当前版本：1.0.2

## 安装

先在浏览器上安装拓展 [Tampermonkey (篡改猴)](https://www.tampermonkey.net/)，然后打开 [bilibili-listen.user.js](https://raw.githubusercontent.com/AmanoRenard/Bilibili-Listen/main/bilibili-listen.user.js)，按照提示安装。

## 用法

点击播放器底栏的 `听！`，即可切换听视频模式。

开启后仍然支持切换清晰度调整音质，切换时会显示 `正在切换…`。

“记忆听！”可以在播放器设置里找到，也能右键 `听！` 快速切换，开启后切视频、直播间会自动维持听模式。

直播音视频是混流的，无法单独加载音频，只能降低画质隐藏画面，但音质不会被压低。

## 注意

- 仅支持视频和直播页面，暂不支持番剧、影视剧。
- 如果官方播放器更新，插件可能失效，可在控制台查看输出日志排查。

## 链接

- 仓库：<https://github.com/AmanoRenard/Bilibili-Listen>
- 问题反馈：<https://github.com/AmanoRenard/Bilibili-Listen/issues>
- 直接安装：<https://raw.githubusercontent.com/AmanoRenard/Bilibili-Listen/main/bilibili-listen.user.js>
