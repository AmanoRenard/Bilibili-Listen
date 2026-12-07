// ==UserScript==
// @name         Bilibili Listen（哔哩哔哩听视频插件）
// @namespace    bilibili-listen
// @version      1.0.2
// @description  在播放器底栏加入听视频开关，点击后只播声音、不加载画面，支持听直播（仅隐藏画面）；默认不记忆开关状态，可在设置菜单开启「记忆听！」。
// @author       PASS来自母星吖（UID:319120780）
// @homepage     https://github.com/AmanoRenard/Bilibili-Listen
// @homepageURL  https://github.com/AmanoRenard/Bilibili-Listen
// @website      https://github.com/AmanoRenard/Bilibili-Listen
// @source       https://github.com/AmanoRenard/Bilibili-Listen
// @supportURL   https://github.com/AmanoRenard/Bilibili-Listen/issues
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://live.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico?v=1
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @noframes
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    /* ============================================================
     * 0. 基础环境
     * ============================================================ */

    const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
    const TAG = '[听！]';
    const log = (...a) => { try { console.log(TAG, ...a); } catch (e) { /* ignore */ } };
    const warn = (...a) => { try { console.warn(TAG, ...a); } catch (e) { /* ignore */ } };

    const KEY_MEMORY = 'biliListen.memory';
    const KEY_STATE = 'biliListen.state';

    const BTN_ATTR = 'data-bili-listen-btn';
    const MEM_ATTR = 'data-bili-listen-memory';

    /* ============================================================
     * 1. 存储层（GM_* 优先，localStorage 回退）
     * ============================================================ */

    const store = {
        get(k, dflt) {
            try {
                if (typeof GM_getValue === 'function') {
                    const v = GM_getValue(k, null);
                    if (v !== null && v !== undefined) return v;
                }
            } catch (e) { /* ignore */ }
            try {
                const v = localStorage.getItem(k);
                if (v !== null) return v;
            } catch (e) { /* ignore */ }
            return dflt;
        },
        set(k, v) {
            try { if (typeof GM_setValue === 'function') GM_setValue(k, v); } catch (e) { /* ignore */ }
            try { localStorage.setItem(k, v); } catch (e) { /* ignore */ }
        },
    };

    const asBool = (v) => v === '1' || v === 1 || v === true || v === 'true';

    /* ============================================================
     * 2. 状态机（memory = 是否记忆，on = 当前是否听模式）
     * ============================================================ */

    const state = {
        memory: asBool(store.get(KEY_MEMORY, '0')),
        // 关键：默认不记忆。只有开了「记忆听！」才恢复上次的状态。
        on: false,
    };
    state.on = state.memory ? asBool(store.get(KEY_STATE, '0')) : false;

    const isOn = () => state.on;

    /**
     * 听模式下用户手动切清晰度时，需要临时放行视频轨：
     * B 站切换清晰度依赖视频轨重建，一直剥掉 dash.video 会让切换卡住。
     * 放行窗口内不裁剪 playurl、不阻断视频分片；切完后重新进入仅音频。
     */
    const videoQ = {
        allowUntil: 0,
        busySwitch: false,
        pauseRaf: 0,
        playPatched: false,
        playWrapper: null,
        originalPlay: null,
        onPlayCapture: null,
    };

    function shouldStripNow() {
        return isOn() && !page.isLive && Date.now() >= videoQ.allowUntil;
    }

    /* ============================================================
     * 3. 页面类型与内容 key
     * ============================================================ */

    const page = {
        get isLive() {
            return /(^|\.)live\.bilibili\.com$/i.test(location.hostname);
        },
    };

    const LIVE_ROOM_RE = /^\/(?:blanc\/)?(\d+)/;

    /** 当前 pathname 对应的直播间号；首页、分区页等返回空串 */
    function liveRoomId() {
        if (!page.isLive) return '';
        const m = location.pathname.match(LIVE_ROOM_RE);
        return m ? m[1] : '';
    }

    /**
     * 是否是「真正的直播间页面」。
     * live.bilibili.com 首页也有大量预览播放器，但它没有清晰度菜单、也不该出现「听！」，
     * 不能只按域名判断。
     */
    function isLiveRoomPage() {
        return page.isLive && !!liveRoomId();
    }

    function contentKey() {
        if (page.isLive) {
            const id = liveRoomId();
            return 'live:' + (id || ('other:' + location.pathname));
        }
        const sp = new URLSearchParams(location.search);
        const bv = (location.pathname.match(/\/(BV[0-9A-Za-z]+)/) || [])[1]
            || sp.get('bvid')
            || sp.get('oid')
            || location.pathname;
        return 'video:' + bv + ':' + (sp.get('p') || '1');
    }

    /* ============================================================
     * 4. 网络层：playurl 裁剪 + 视频分片阻断
     * ============================================================ */

    const PLAYURL_RE = /\/(x\/player\/(wbi\/)?playurl|pgc\/player\/web\/(v2\/)?playurl)/i;
    const isPlayurlUrl = (u) => !!u && PLAYURL_RE.test(u);

    /** 最近一次 playurl 里出现过的视频分片路径（pathname，不含域名，CDN 切换也能命中） */
    const videoPaths = new Set();
    /** 音频分片路径：永不阻断，防止误伤导致没声音 */
    const audioPaths = new Set();

    /** playurl 响应计数，用于判断「重建是否真的重新拉取了 playurl」 */
    let playurlCount = 0;
    /** 最近一次 playurl 的清晰度信息 */
    const lastMeta = { quality: 0, accept: [], hasDash: false, hasVideo: false, audio: [], audioKbps: 0, activeAudioId: 0 };

    /** 码率只由「实际在播轨」决定；集中写入，方便从日志确认数值来源 */
    let lastAudioKbpsLogAt = 0;
    let lastAudioCandidatesLogAt = 0;
    let lastAudioMissLogAt = 0;
    /** 切换/重进后的短暂保护期：丢弃在飞的旧分片，避免锁上旧清晰度码率 */
    let audioKbpsHoldUntil = 0;

    /** bandwidth 是标称值；官方统计按向下取整显示，避免 324.x 被我们显示成 325 */
    function kbpsFromBandwidth(bw) {
        const n = Number(bw) || 0;
        return n > 0 ? Math.max(1, Math.floor(n / 1000)) : 0;
    }

    function setAudioKbps(kbps, source) {
        const v = Number(kbps) > 0 ? Math.round(Number(kbps)) : 0;
        if (v === lastMeta.audioKbps) return;
        lastMeta.audioKbps = v;
        const now = Date.now();
        if (now - lastAudioKbpsLogAt > 300) {
            lastAudioKbpsLogAt = now;
            log('音频码率 ' + (v || '?') + 'Kbps（来源：' + source + '）');
        }
    }

    function logAudioCandidates() {
        const now = Date.now();
        if (now - lastAudioCandidatesLogAt < 1000) return;
        lastAudioCandidatesLogAt = now;
        const list = (lastMeta.audio || []).map((a) => a.id + ':' + a.bandwidth + ':' + a.codecs).join(' | ');
        log('playurl 音轨候选 [' + list + ']，activeId=' + (lastMeta.activeAudioId || 0) + '（不据此猜码率）');
    }

    /** 命中 durl（无 dash，无法拆分音视频） */
    let sawNoDash = false;

    function pathOf(u) {
        if (!u || typeof u !== 'string') return null;
        try { return new URL(u, location.href).pathname; } catch (e) { return null; }
    }

    function eachUrl(rep, cb) {
        if (!rep || typeof rep !== 'object') return;
        const keys = ['base_url', 'baseUrl', 'backup_url', 'backupUrl', 'url'];
        for (let i = 0; i < keys.length; i++) {
            const v = rep[keys[i]];
            if (typeof v === 'string') cb(v);
            else if (Array.isArray(v)) {
                for (let j = 0; j < v.length; j++) if (typeof v[j] === 'string') cb(v[j]);
            }
        }
    }

    function readMeta(obj) {
        if (!obj || typeof obj !== 'object') return;
        const d = obj.data || obj.result || {};
        if (typeof d.quality === 'number') lastMeta.quality = d.quality;
        if (Array.isArray(d.accept_quality) && d.accept_quality.length) lastMeta.accept = d.accept_quality.slice();
        if (d.dash) {
            lastMeta.hasDash = true;
            lastMeta.hasVideo = Array.isArray(d.dash.video) && d.dash.video.length > 0;
            if (Array.isArray(d.dash.audio) && d.dash.audio.length) {
                lastMeta.audio = d.dash.audio.map((a) => ({
                    id: a && a.id,
                    bandwidth: Number(a && a.bandwidth) || 0,
                    codecs: (a && a.codecs) || '',
                }));
                // playurl 里的 bandwidth 只是标称值，B 站预取/重建时会变化，
                // 但播放器可能还在播原来那条流；这里只更新候选列表，绝不改显示码率。
                // 码率只在 noteAudioSegment() 里从第一个真实分片取值，然后锁定。
                if (lastMeta.activeAudioId) {
                    const act = lastMeta.audio.find((a) => Number(a.id) === lastMeta.activeAudioId);
                    if (!act) logAudioCandidates();
                } else {
                    logAudioCandidates();
                }
            }
        } else if (d.durl || d.dash === null) {
            sawNoDash = true;
        }
    }

    /** 收集路径 + 剥离 dash.video，返回是否有改动 */
    function stripVideo(obj) {
        if (!obj || typeof obj !== 'object') return false;
        const dashes = [];
        if (obj.data && obj.data.dash) dashes.push(obj.data.dash);
        if (obj.result && obj.result.dash) dashes.push(obj.result.dash);
        if (obj.data && obj.data.video_info && obj.data.video_info.dash) dashes.push(obj.data.video_info.dash);
        if (!dashes.length) return false;

        let changed = false;
        for (let i = 0; i < dashes.length; i++) {
            const dash = dashes[i];
            if (!dash || typeof dash !== 'object') continue;
            // 记录音频路径，永不阻断
            if (Array.isArray(dash.audio)) {
                dash.audio.forEach((r) => eachUrl(r, (u) => { const p = pathOf(u); if (p) audioPaths.add(p); }));
            }
            if (Array.isArray(dash.video) && dash.video.length) {
                dash.video.forEach((r) => eachUrl(r, (u) => { const p = pathOf(u); if (p) videoPaths.add(p); }));
                dash.video = [];   // 只清视频，保留 dash.audio / flac / dolby
                changed = true;
            }
        }
        if (changed) log('playurl 已裁剪：移除 dash.video，仅保留音频流');
        return changed;
    }

    /** 改写 playurl 文本；无需改写时返回 null */
    function rewritePlayurlText(text) {
        let obj;
        try { obj = JSON.parse(text); } catch (e) { return null; }
        try { readMeta(obj); } catch (e) { /* ignore */ }
        if (!shouldStripNow()) return null;
        let changed = false;
        try { changed = stripVideo(obj); } catch (e) { warn('裁剪失败', e); }
        if (!changed) {
            // 没有 dash 视频流可拆（durl 场景），无法只取音频；只在控制台记一笔，不打扰用户
            if (!lastMeta.hasVideo && !page.isLive && sawNoDash) warn('该视频没有独立音频流，无法只下载音频');
            return null;
        }
        return JSON.stringify(obj);
    }

    /** 空响应（阻断分片时使用）；优先用页面 realm 的构造函数，避免跨域对象被 instanceof 判负 */
    function emptyResponse() {
        const R = W.Response || Response;
        return new R(new Uint8Array(0), {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/octet-stream' },
        });
    }

    let emptyBlobUrl = null;
    function getEmptyBlobUrl() {
        if (!emptyBlobUrl) {
            try {
                const U = W.URL || URL;
                emptyBlobUrl = U.createObjectURL(new Blob([new Uint8Array(0)], { type: 'application/octet-stream' }));
            } catch (e) {
                emptyBlobUrl = 'data:application/octet-stream,';
            }
        }
        return emptyBlobUrl;
    }

    /** 从音频分片 URL 识别实际在播的音频轨 id（如 -30280.m4s、30280_1.m4s） */
    function noteAudioSegment(url) {
        if (!url || page.isLive) return;
        // 切换期间及保护期内的分片属于旧清晰度，不能拿来锁码率
        if (videoQ.busySwitch || Date.now() < audioKbpsHoldUntil) return;
        const m = String(url).match(/(?:^|[-/])(\d{4,6})(?:[_-]\d+)?\.m4s(?:[?#]|$)/i);
        if (!m) return;
        const id = Number(m[1]);
        if (!id || lastMeta.activeAudioId === id) return;
        const list = lastMeta.audio || [];
        let rep = null;
        for (let i = 0; i < list.length; i++) {
            if (Number(list[i].id) === id) { rep = list[i]; break; }
        }
        if (!rep) {
            // 视频分片也可能是 5 位数字，只在音轨列表里命中才认；否则记日志后忽略
            const now = Date.now();
            if (now - lastAudioMissLogAt > 2000) {
                lastAudioMissLogAt = now;
                log('分片轨 id=' + id + ' 不在当前音轨列表，忽略');
            }
            return;
        }
        lastMeta.activeAudioId = id;
        // 首段确认后锁定：之后即使 playurl 里同一 id 的 bandwidth 变了，也不改显示。
        if (!lastMeta.audioKbps && rep.bandwidth > 0) {
            setAudioKbps(kbpsFromBandwidth(rep.bandwidth), '音频分片（首次，已锁定）');
            log('当前音频轨 id=' + id + ' → ' + (lastMeta.audioKbps || '?') + 'Kbps');
            applyVideoQualityLabel();
        }
    }

    /** 是否应阻断该请求（只拦已知的视频分片，宁可漏拦也不误伤音频） */
    function shouldBlockSegment(url) {
        if (!shouldStripNow() || page.isLive) return false;
        if (!url || typeof url !== 'string') return false;
        if (url.indexOf('data:') === 0 || url.indexOf('blob:') === 0) return false;
        if (isPlayurlUrl(url)) return false;
        const p = pathOf(url);
        if (!p) return false;
        if (audioPaths.has(p)) return false;
        return videoPaths.has(p);
    }

    /* ---------- fetch 钩子 ---------- */

    (function hookFetch() {
        const rawFetch = W.fetch;
        if (typeof rawFetch !== 'function') return;
        W.fetch = function (input, init) {
            let url = '';
            try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) { /* ignore */ }
            noteAudioSegment(url);

            if (shouldBlockSegment(url)) {
                log('阻断视频分片', String(url).slice(0, 96));
                return Promise.resolve(emptyResponse());
            }

            const pr = rawFetch.apply(this, arguments);
            if (!isPlayurlUrl(url)) return pr;

            return pr.then((resp) => {
                playurlCount++;
                if (!shouldStripNow()) return resp;
                let clone;
                try { clone = resp.clone(); } catch (e) { return resp; }
                return clone.text().then((text) => {
                    const nt = rewritePlayurlText(text);
                    if (nt == null) return resp;
                    const H = W.Headers || Headers;
                    const R = W.Response || Response;
                    const headers = new H(resp.headers);
                    headers.delete('content-length');
                    return new R(nt, {
                        status: resp.status,
                        statusText: resp.statusText,
                        headers: headers,
                    });
                }).catch(() => resp);
            });
        };
    })();

    /* ---------- XHR 钩子 ---------- */

    (function hookXHR() {
        const XHR = W.XMLHttpRequest;
        if (!XHR || !XHR.prototype) return;
        const proto = XHR.prototype;

        // 兜底：arraybuffer 响应上盲读 responseText 会抛 InvalidStateError，
        // 其他脚本（含 B 站自身）这样干会中断播放，这里包一层。
        try {
            const desc = Object.getOwnPropertyDescriptor(proto, 'responseText');
            if (desc && desc.get) {
                Object.defineProperty(proto, 'responseText', {
                    configurable: true,
                    enumerable: desc.enumerable,
                    get() {
                        try {
                            return desc.get.call(this);
                        } catch (e) {
                            try {
                                if (this.responseType === 'arraybuffer' && this.response && isPlayurlUrl(this.__bli_url)) {
                                    return new TextDecoder('utf-8').decode(this.response);
                                }
                            } catch (_) { /* ignore */ }
                            return '{}';
                        }
                    },
                });
            }
        } catch (e) { warn('patch responseText 失败', e); }

        const rawOpen = proto.open;
        const rawSend = proto.send;

        proto.open = function (method, url) {
            let u = '';
            try { u = typeof url === 'string' ? url : (url && url.href) || ''; } catch (e) { /* ignore */ }
            this.__bli_url = u;
            this.__bli_blocked = false;
            this.__bli_seq = (this.__bli_seq || 0) + 1;
            noteAudioSegment(u);

            if (shouldBlockSegment(u)) {
                this.__bli_blocked = true;
                log('阻断视频分片(xhr)', u.slice(0, 96));
                const args = Array.prototype.slice.call(arguments);
                args[1] = getEmptyBlobUrl();   // 改指向本地空 blob，零网络开销
                return rawOpen.apply(this, args);
            }
            return rawOpen.apply(this, arguments);
        };

        proto.send = function () {
            const self = this;
            const url = self.__bli_url;

            if (!self.__bli_blocked && url && isPlayurlUrl(url)) {
                const onRS = function () {
                    if (self.readyState !== 4) return;
                    self.removeEventListener('readystatechange', onRS);
                    if (self.__bli_counted === self.__bli_seq) return;  // 防止重复计数
                    self.__bli_counted = self.__bli_seq;
                    playurlCount++;
                    if (!shouldStripNow()) return;
                    try {
                        const rt = self.responseType;
                        if (rt === 'arraybuffer') {
                            const buf = self.response;
                            if (!buf) return;
                            const text = new TextDecoder('utf-8').decode(buf);
                            const nt = rewritePlayurlText(text);
                            if (nt != null) {
                                Object.defineProperty(self, 'response', {
                                    value: new TextEncoder().encode(nt).buffer,
                                    configurable: true,
                                });
                            }
                        } else if (rt === 'json' || rt === 'object') {
                            const obj = self.response;
                            if (!obj) return;
                            try { readMeta(obj); } catch (e) { /* ignore */ }
                            if (stripVideo(obj)) {
                                Object.defineProperty(self, 'response', { value: obj, configurable: true });
                            }
                        } else {
                            const text = self.responseText;
                            const nt = rewritePlayurlText(text);
                            if (nt != null) {
                                Object.defineProperty(self, 'responseText', { value: nt, configurable: true });
                                Object.defineProperty(self, 'response', { value: nt, configurable: true });
                            }
                        }
                    } catch (e) { warn('xhr 改写失败', e); }
                };
                self.addEventListener('readystatechange', onRS);
            }

            return rawSend.apply(this, arguments);
        };
    })();

    /* ---------- 首屏 __playinfo__（SSR 直出，无网络请求） ---------- */

    (function hookPlayinfo() {
        try {
            let cur = W.__playinfo__;
            if (cur) {
                try { readMeta(cur); if (shouldStripNow()) stripVideo(cur); } catch (e) { /* ignore */ }
            }
            Object.defineProperty(W, '__playinfo__', {
                configurable: true,
                get() { return cur; },
                set(v) {
                    try { readMeta(v); if (shouldStripNow()) stripVideo(v); } catch (e) { /* ignore */ }
                    cur = v;
                },
            });
        } catch (e) { warn('拦截 __playinfo__ 失败', e); }
    })();

    /* ---------- MediaSource 观察（仅诊断：用于判断重建后是否仍有视频轨） ---------- */

    const sbStat = { videoAt: 0, videoCount: 0 };
    (function watchMediaSource() {
        const MS = W.MediaSource;
        if (!MS || !MS.prototype || typeof MS.prototype.addSourceBuffer !== 'function') return;
        const raw = MS.prototype.addSourceBuffer;
        MS.prototype.addSourceBuffer = function (mime) {
            const sb = raw.apply(this, arguments);
            try {
                if (/^video\//i.test(String(mime))) {
                    sbStat.videoAt = Date.now();
                    sbStat.videoCount++;
                    if (isOn()) log('注意：听模式下仍在创建视频 SourceBuffer', mime);
                }
            } catch (e) { /* ignore */ }
            return sb;
        };
    })();

    /* ============================================================
     * 5. 播放器桥接：快照 / 重建 / 兜底
     * ============================================================ */

    let pendingRestore = null;
    let restoreTimer = 0;

    function getPlayer() {
        try {
            const p = W.player;
            if (p && typeof p === 'object') return p;
        } catch (e) { /* ignore */ }
        return null;
    }

    function getVideoEl() {
        return document.querySelector('.bpx-player-video-wrap video')
            || document.querySelector('#bilibili-player video')
            || document.querySelector('#live-player video')
            || document.querySelector('video');
    }

    function snapshot() {
        const v = getVideoEl();
        if (!v) return null;
        try {
            return {
                t: v.currentTime || 0,
                paused: !!v.paused,
                volume: typeof v.volume === 'number' ? v.volume : 1,
                muted: !!v.muted,
                rate: v.playbackRate || 1,
            };
        } catch (e) { return null; }
    }

    /** 当前清晰度（qn） */
    function getCurrentQn() {
        const p = getPlayer();
        let cur = lastMeta.quality || 0;
        try {
            if (p && typeof p.getVideoMessage === 'function') {
                const msg = p.getVideoMessage();
                if (msg && msg.quality) cur = msg.quality;
            }
        } catch (e) { /* ignore */ }
        return cur;
    }

    /** 选一个「与当前不同」的清晰度，用于触发播放器重新请求 playurl */
    function pickTargetQn() {
        const cur = getCurrentQn();
        const list = (lastMeta.accept || []).slice();
        if (!list.length) return cur;
        const other = list.find((q) => q !== cur);
        return other || cur;
    }

    function switchQuality(qn) {
        const p = getPlayer();
        if (!p) return false;
        const names = [
            'switchQuality', 'setVideoQuality', 'changeQuality', 'setQuality',
            'changeVideoQuality', 'switchVideoQuality', 'setResolution',
            'switchResolution', 'setQn', 'switchQn',
        ];
        for (let i = 0; i < names.length; i++) {
            const fn = p[names[i]];
            if (typeof fn === 'function') {
                try { fn.call(p, qn); log('调用 ' + names[i] + '(' + qn + ')'); return true; } catch (e) { warn(names[i] + ' 失败', e); }
            }
        }
        // 一个都没命中：把播放器上像清晰度的候选方法打出来，方便下一轮精确适配
        try {
            const keys = new Set(Object.keys(p));
            let proto = Object.getPrototypeOf(p);
            let depth = 0;
            while (proto && depth < 3) {
                Object.getOwnPropertyNames(proto).forEach((k) => keys.add(k));
                proto = Object.getPrototypeOf(proto);
                depth++;
            }
            const cands = [].slice.call(keys).filter((k) => /qual|qn|clarity|resolution|switch|set/i.test(k));
            warn('播放器没有已知的切清晰度方法，候选：' + (cands.join(', ') || '无'));
        } catch (e) { /* ignore */ }
        return false;
    }

    function tryPlayerReload() {
        const p = getPlayer();
        if (!p) return false;
        const names = ['reload', 'reloadMedia', 'reloadVideo'];
        for (let i = 0; i < names.length; i++) {
            const fn = p[names[i]];
            if (typeof fn === 'function') {
                try { fn.call(p); log('调用 player.' + names[i] + '()'); return true; } catch (e) { warn(names[i] + ' 失败', e); }
            }
        }
        return false;
    }

    /**
     * 以「当前进度」为基准重建媒体，让播放器重新请求 playurl。
     * 进入听模式 → 新 playurl 无视频轨；退出听模式 → 恢复视频轨。
     *
     * 降级链：player.reload() → 切换清晰度（必然触发 playurl） → 保进度整页重载
     * 注意：player.reload() 可能复用缓存 playinfo，退出听模式时必须走「切换清晰度」，
     * 否则拿到的仍是缓存里那份没有视频轨的数据。
     */
    function reinit(reason) {
        if (page.isLive) return;

        const snap = snapshot();
        pendingRestore = snap;
        const before = playurlCount;
        const sbBefore = sbStat.videoCount;
        const srcBefore = (() => { const v = getVideoEl(); return v ? v.currentSrc : ''; })();
        const qnBefore = getCurrentQn();

        let fired = false;
        if (reason === 'enter') {
            fired = tryPlayerReload();
            if (!fired) {
                const target = pickTargetQn();
                if (target) fired = switchQuality(target);
            }
        } else {
            const target = pickTargetQn();
            if (target) fired = switchQuality(target);
            if (!fired) fired = tryPlayerReload();
        }

        if (!fired) {
            warn('播放器未暴露重建入口，降级为保进度重载');
            hardReload(snap, reason);
            return;
        }

        setTimeout(() => {
            const v = getVideoEl();
            const srcAfter = v ? v.currentSrc : '';
            const mediaRebuilt = !!srcAfter && srcAfter !== srcBefore;
            const gotPlayurl = playurlCount > before;
            const gotVideoSb = sbStat.videoCount > sbBefore;

            if (gotPlayurl || mediaRebuilt) {
                log('重建生效', { gotPlayurl, mediaRebuilt, gotVideoSb });
                // 若为了触发重建切了清晰度，尽量切回原清晰度
                if (qnBefore && qnBefore !== getCurrentQn()) {
                    setTimeout(() => { switchQuality(qnBefore); }, 900);
                }
                scheduleRestore(reason);
            } else {
                warn('重建未生效，执行兜底');
                escalate(snap, reason);
            }
        }, 2400);
    }

    function escalate(snap, reason) {
        const before = playurlCount;
        const srcBefore = (() => { const v = getVideoEl(); return v ? v.currentSrc : ''; })();
        const target = pickTargetQn();
        if (target && switchQuality(target)) {
            setTimeout(() => {
                const v = getVideoEl();
                const rebuilt = playurlCount > before || (v && v.currentSrc && v.currentSrc !== srcBefore);
                if (rebuilt) scheduleRestore(reason);
                else hardReload(snap, reason);
            }, 2400);
            return;
        }
        hardReload(snap, reason);
    }

    /* ---------- 听模式下允许手动切换清晰度 ---------- */

    function qualityLabelText() {
        const el = document.querySelector('.bpx-player-ctrl-quality-result-name')
            || document.querySelector('.bpx-player-ctrl-quality-result');
        return el ? (el.textContent || '').trim() : '';
    }

    const VIDEO_RAW_ATTR = 'data-bili-listen-video-raw';

    /**
     * 统计信息面板里的官方 Audio DataRate。
     * dash.audio[].bandwidth 是标称/峰值带宽（例如 250Kbps），不等于播放器实际 Audio DataRate（例如 182Kbps），
     * 所以只要面板里读得到官方值，就优先用它，并缓存到换内容为止。
     */
    let officialAudioKbps = 0;
    let lastOfficialAudioScanAt = 0;

    function readOfficialAudioKbps() {
        const now = Date.now();
        if (now - lastOfficialAudioScanAt < 400) return officialAudioKbps;
        lastOfficialAudioScanAt = now;
        const nodes = document.querySelectorAll('div, span, li');
        for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 200 || !/Audio\s*DataRate/i.test(t)) continue;
            const m = t.match(/Audio\s*DataRate\s*[:：]?\s*(\d+(?:\.\d+)?)\s*Kbps/i);
            if (!m) continue;
            const v = Math.round(Number(m[1]));
            if (v > 0) {
                if (v !== officialAudioKbps) log('官方 Audio DataRate → ' + v + 'Kbps');
                officialAudioKbps = v;
                return v;
            }
        }
        return officialAudioKbps;
    }

    /**
     * 点播底栏显示「音频码率(分辨率)」，例如 167Kbps(720P)。
     * 清晰度菜单列表不动；关闭听模式时恢复 B 站原文。
     */
    function applyVideoQualityLabel() {
        if (page.isLive) return;
        const el = document.querySelector('.bpx-player-ctrl-quality-result-name')
            || document.querySelector('.bpx-player-ctrl-quality-result');
        if (!el) return;

        const cur = (el.textContent || '').trim();
        const rawAttr = el.getAttribute(VIDEO_RAW_ATTR);
        const isCustom = /^\d+Kbps\(\d{3,4}P\)$/.test(cur);

        if (!isOn() || videoQ.busySwitch) {
            if (rawAttr != null) {
                el.textContent = rawAttr;
                el.removeAttribute(VIDEO_RAW_ATTR);
            }
            return;
        }

        let raw = rawAttr;
        if (raw == null) {
            if (isCustom) return;
            raw = cur;
            el.setAttribute(VIDEO_RAW_ATTR, raw);
        } else if (!isCustom && cur !== raw) {
            // B 站自己刷新了标签（例如切清晰度），以它为准重新记录
            raw = cur;
            el.setAttribute(VIDEO_RAW_ATTR, raw);
        }

        const kbps = readOfficialAudioKbps() || lastMeta.audioKbps || 0;
        const m = raw.match(/(\d{3,4})\s*P/i);
        if (!kbps || !m) {
            if (isCustom && raw) el.textContent = raw;
            return;
        }
        const next = kbps + 'Kbps(' + m[1] + 'P)';
        if (cur !== next) el.textContent = next;
    }

    function videoQualityMenuVisible() {
        const m = document.querySelector('.bpx-player-ctrl-quality-menu');
        if (!m) return false;
        try {
            const r = m.getBoundingClientRect();
            return r.height > 0 && getComputedStyle(m).display !== 'none';
        } catch (e) { return false; }
    }

    async function clickVideoQualityText(text) {
        const norm = (t) => String(t || '').replace(/\s+/g, '').toLowerCase();
        const want = norm(text);
        if (!want) return false;
        const q = document.querySelector('.bpx-player-ctrl-quality');
        if (!q) return false;
        if (!videoQualityMenuVisible()) {
            clickElHard(q);
            await sleep(400);
        }
        const items = [].slice.call(document.querySelectorAll('.bpx-player-ctrl-quality-menu-item, [class*="quality-menu-item"]'));
        let target = items.find((el) => norm(el.textContent) === want);
        if (!target) target = items.find((el) => norm(el.textContent).indexOf(want) >= 0);
        if (!target) return false;
        clickElHard(target);
        return true;
    }

    /** qn → 分辨率，用于把菜单文案映射到可用档位 */
    const QN_RES = {
        127: 4320, 126: 2160, 125: 2160, 120: 2160,
        116: 1080, 112: 1080, 80: 1080,
        74: 720, 64: 720, 32: 480, 16: 360,
    };

    function resolveVideoQn(item) {
        if (!item) return 0;
        const attrs = ['data-value', 'data-qn', 'data-quality', 'data-id', 'value'];
        for (let i = 0; i < attrs.length; i++) {
            const v = parseInt(item.getAttribute(attrs[i]), 10);
            if (v > 0) return v;
        }

        const text = (item.textContent || '').replace(/\s+/g, '').toLowerCase();
        if (!text) return 0;
        if (/自动|智能/.test(text)) return 0;

        const rules = [
            [/8k/, 127],
            [/dolby|杜比/, 126],
            [/hdr/, 125],
            [/4k|2160/, 120],
            [/1080.*(60|高帧)/, 116],
            [/1080.*(高码率|高码|plus|＋|\+)/, 112],
            [/1080/, 80],
            [/720.*(60|高帧)/, 74],
            [/720/, 64],
            [/480/, 32],
            [/360/, 16],
        ];
        const accept = lastMeta.accept || [];
        for (let i = 0; i < rules.length; i++) {
            if (!rules[i][0].test(text)) continue;
            const want = rules[i][1];
            if (!accept.length || accept.indexOf(want) >= 0) return want;

            // 目标 qn 不在可用列表：在同分辨率里找最接近的
            const res = QN_RES[want] || 0;
            let best = 0;
            let bestDiff = 1e9;
            accept.forEach((q) => {
                const r = QN_RES[q] || 0;
                if (!r || !res) return;
                const diff = Math.abs(r - res) * 1000 + Math.abs(q - want) / 1000;
                if (diff < bestDiff) { bestDiff = diff; best = q; }
            });
            if (best) return best;
            return want;
        }
        return 0;
    }

    /** 兜底：先恢复视频轨，再点菜单项。可能闪两次，只在拿不到 qn 时使用 */
    async function applyVideoQualityFallback(itemText) {
        const cur = getCurrentQn();
        const alt = pickTargetQn();
        let fired = false;
        if (alt && alt !== cur) fired = switchQuality(alt);
        if (!fired) fired = tryPlayerReload();
        if (!fired) {
            warn('播放器没有可用的重建入口');
            return false;
        }
        const gotVideo = await waitFor(() => {
            const v = getVideoEl();
            return v && v.videoWidth > 0 && v.videoHeight > 0 ? true : null;
        }, 8000, 250);
        if (!gotVideo) {
            warn('视频轨没有恢复');
            return false;
        }
        await sleep(500);
        return clickVideoQualityText(itemText);
    }

    /**
     * 听模式下切清晰度：
     * 解析菜单项的目标 qn，直接一次性切过去，避免先切中间档位造成两次重建。
     * 全程不碰 video.muted，静音图标不会被改脏。
     */
    async function applyVideoQualityWhileListening(item) {
        if (page.isLive || !isOn() || videoQ.busySwitch) return;
        const itemText = (item.textContent || '').trim();
        const targetQn = resolveVideoQn(item);

        if (targetQn === getCurrentQn()) {
            log('已经是目标清晰度 qn=' + targetQn + '，无需切换');
            return;
        }

        // 切清晰度是允许码率变化的唯一时机：解锁，等切换后的第一个音频分片重新取值并锁定。
        lastMeta.activeAudioId = 0;
        setAudioKbps(0, '切换清晰度');
        officialAudioKbps = 0;
        lastOfficialAudioScanAt = 0;
        audioKbpsHoldUntil = Date.now() + 1200;

        // 整个切换过程盖遮罩并压住播放量。
        // 关键：先置 busySwitch 再 beginSwitchPause，包装后的 play 才会生效。
        const v0 = getVideoEl();
        const wasPaused = v0 ? v0.paused : true;
        videoQ.busySwitch = true;
        videoQ.allowUntil = Date.now() + 30000;
        showSwitchOverlay();
        beginSwitchPause();

        let applied = false;
        try {
            if (!targetQn) {
                warn('无法解析目标清晰度 qn，使用兜底切换（可能闪两次）');
                applied = await applyVideoQualityFallback(itemText);
            } else {
                log('单次切清晰度：qn=' + targetQn + '（' + itemText + '）');
                const fired = switchQuality(targetQn);
                if (fired) {
                    applied = !!(await waitFor(() => {
                        if (getCurrentQn() === targetQn) return true;
                        const label = qualityLabelText();
                        if (label && sameQnText(label, itemText)) return true;
                        return null;
                    }, 7000, 200));
                }
                if (!applied) {
                    warn('直接切换未确认生效，改用兜底（可能闪两次）');
                    applied = await applyVideoQualityFallback(itemText);
                }
            }
        } catch (e) {
            warn('切换清晰度失败', e);
        } finally {
            videoQ.allowUntil = 0;
            if (isOn() && !page.isLive) reinit('enter');

            // 等 reinit 的重建稍微走完再撤遮罩、解除播放压制并恢复播放。
            // busySwitch 保持为 true 直到这里，期间任何新 <video> 的 play 都会被挡住。
            setTimeout(() => {
                hideSwitchOverlay();
                endSwitchPause(!wasPaused);
            }, 1600);
        }
        log(applied ? '清晰度已应用，回到仅音频' : '清晰度未生效，已回到仅音频');
    }

    function hookVideoQualitySwitch() {
        if (page.isLive) return;
        const onPick = (e) => {
            if (!isOn()) return;
            const t = e.target;
            if (!t) return;
            const sel = '.bpx-player-ctrl-quality-menu-item, [class*="quality-menu-item"]';
            const path = (typeof e.composedPath === 'function' && e.composedPath()) || [t];
            let item = null;
            for (let i = 0; i < path.length; i++) {
                const el = path[i];
                if (el && el.closest) {
                    const hit = el.closest(sel);
                    if (hit) { item = hit; break; }
                }
            }
            if (item) applyVideoQualityWhileListening(item);
        };
        // capture 阶段先于 B 站自己的点击处理
        document.addEventListener('pointerdown', onPick, true);
        document.addEventListener('click', onPick, true);
    }

    /** 最后兜底：保进度整页重载（页面会跳一次，但进度、音量都保留） */
    function hardReload(snap, reason) {
        try {
            const t = snap && snap.t > 1 ? Math.floor(snap.t) : 0;
            const u = new URL(location.href);
            if (t > 0) u.searchParams.set('t', String(t));
            else u.searchParams.delete('t');
            log('兜底重载', reason, u.toString());
            location.replace(u.toString());
        } catch (e) { warn('兜底重载失败', e); }
    }

    /** 媒体就绪后恢复进度/音量/播放状态 */
    function scheduleRestore(reason) {
        const snap = pendingRestore;
        pendingRestore = null;
        clearInterval(restoreTimer);
        if (!snap) return;

        let tries = 0;
        restoreTimer = setInterval(() => {
            tries++;
            const v = getVideoEl();
            if (v && v.readyState >= 1) {
                try {
                    if (Math.abs((v.currentTime || 0) - snap.t) > 2) v.currentTime = snap.t;
                    v.volume = snap.volume;
                    v.muted = snap.muted;
                    if (snap.rate && Math.abs(v.playbackRate - snap.rate) > 0.01) v.playbackRate = snap.rate;
                    if (!snap.paused) {
                        const pr = v.play();
                        if (pr && typeof pr.catch === 'function') pr.catch(() => { /* 自动播放被拦截，忽略 */ });
                    }
                } catch (e) { /* ignore */ }
                clearInterval(restoreTimer);
                syncUI();
                return;
            }
            if (tries > 40) {
                clearInterval(restoreTimer);
                warn('恢复超时', reason);
            }
        }, 150);
    }

    /* ============================================================
     * 6. 画面隐藏
     * ============================================================ */

    const HIDE_ID = 'bili-listen-hide';
    const HIDE_CSS = `
.bpx-player-video-wrap video,
.bpx-player-video-area video,
.bilibili-player-video video,
#bilibili-player video,
#live-player video,
.bilibili-live-player-video video,
.web-player-video video {
  visibility: hidden !important;
  opacity: 0 !important;
}
`;

    function applyHide() {
        const exists = document.getElementById(HIDE_ID);
        // 直播首页的预览小窗不该被静音模式隐藏，只有真直播间才生效
        const want = isOn() && !(page.isLive && !isLiveRoomPage());
        if (want) {
            if (!exists) {
                const s = document.createElement('style');
                s.id = HIDE_ID;
                s.textContent = HIDE_CSS;
                (document.head || document.documentElement).appendChild(s);
            }
        } else if (exists) {
            exists.remove();
        }
    }

    /* ---------- 听视频封面（点播 + 直播间，直播首页不展示） ---------- */

    const COVER_ID = 'bili-listen-cover';

    function absUrl(u) {
        if (!u) return '';
        const s = String(u).trim();
        if (!s) return '';
        if (/^https:\/\//i.test(s)) return s;
        if (/^http:\/\//i.test(s)) return s.replace(/^http:/i, 'https:');
        if (s.indexOf('//') === 0) return location.protocol + s;
        if (s.charAt(0) === '/') return location.origin + s;
        return s;
    }

    /** 从直播页初始状态里拿主播上传的封面 */
    function liveStateCover() {
        try {
            const n = W.__NEPTUNE_IS_MY_WAIFU__;
            if (!n) return '';
            const pools = [n.roomInitRes, n.roomInfoRes, n.roomInfo];
            for (let i = 0; i < pools.length; i++) {
                const p = pools[i];
                if (!p) continue;
                const d = p.data || p;
                const info = d.room_info || d;
                const u = info.user_cover || info.cover || info.keyframe;
                if (u) return u;
            }
        } catch (e) { /* ignore */ }
        return '';
    }

    const liveCoverCache = { roomId: '', url: '', loading: false, lastTry: 0 };

    /** 直播封面：先初始状态，再缓存/接口，最后 og:image */
    function liveCoverUrl() {
        const id = liveRoomId();
        if (!id) return '';

        const fromState = absUrl(liveStateCover());
        if (fromState) return fromState;

        if (liveCoverCache.roomId === id && liveCoverCache.url) return liveCoverCache.url;

        if (!liveCoverCache.loading && Date.now() - liveCoverCache.lastTry > 30000) {
            liveCoverCache.roomId = id;
            liveCoverCache.loading = true;
            liveCoverCache.lastTry = Date.now();
            const F = W.fetch || fetch;
            try {
                F('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + id, { credentials: 'include' })
                    .then((r) => r.json())
                    .then((j) => {
                        const d = j && j.data;
                        const u = d && (d.user_cover || d.keyframe || d.cover);
                        if (u) {
                            liveCoverCache.url = absUrl(u);
                            ensureCover();
                        }
                    })
                    .catch(() => { /* ignore */ })
                    .finally(() => { liveCoverCache.loading = false; });
            } catch (e) {
                liveCoverCache.loading = false;
            }
        }

        const og = document.querySelector('meta[property="og:image"]');
        return og ? absUrl(og.getAttribute('content')) : '';
    }

    function videoCoverUrl() {
        const pick = (u) => {
            const s = absUrl(u);
            if (!s || /^data:/i.test(s) || /^blob:/i.test(s)) return '';
            return s;
        };
        try {
            if (page.isLive) return liveCoverUrl();

            const st = W.__INITIAL_STATE__;
            const pic = st && st.videoData && (st.videoData.pic || st.videoData.cover);
            if (pick(pic)) return pick(pic);

            const og = document.querySelector('meta[property="og:image"]');
            if (og && pick(og.getAttribute('content'))) return pick(og.getAttribute('content'));

            const v = getVideoEl();
            if (v && pick(v.poster)) return pick(v.poster);

            const poster = document.querySelector('.bpx-player-video-poster img')
                || document.querySelector('.bpx-player-video-poster');
            if (poster) {
                const src = poster.currentSrc || poster.src || '';
                if (pick(src)) return pick(src);
                const bg = getComputedStyle(poster).backgroundImage || '';
                const m = bg.match(/url\(["']?(.*?)["']?\)/);
                if (m && pick(m[1])) return pick(m[1]);
            }
        } catch (e) { /* ignore */ }
        return '';
    }

    function coverHost() {
        if (page.isLive) {
            return document.getElementById('live-player')
                || document.querySelector('#live-player .web-player-video')
                || document.querySelector('#live-player .bilibili-live-player-video')
                || document.querySelector('.web-player');
        }
        return document.querySelector('.bpx-player-video-wrap')
            || document.querySelector('.bpx-player-video-area')
            || document.getElementById('bilibili-player')
            || document.querySelector('.bpx-player-container');
    }

    /** 听模式下在播放器里铺封面；关闭/直播首页/无封面时移除 */
    function ensureCover() {
        const existing = document.getElementById(COVER_ID);
        if (!isOn() || (page.isLive && !isLiveRoomPage())) {
            if (existing) existing.remove();
            return;
        }

        const host = coverHost();
        if (!host) return;
        try {
            if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        } catch (e) { /* ignore */ }

        let el = existing;
        if (!el || !el.isConnected || el.parentElement !== host) {
            if (el) el.remove();
            el = document.createElement('div');
            el.id = COVER_ID;
            el.className = 'bili-listen-cover';
            el.innerHTML = '<div class="bili-listen-cover-bg"></div>'
                + '<img class="bili-listen-cover-img" alt="">';
            host.appendChild(el);
        }

        const url = videoCoverUrl();
        if (!url) return;
        if (el.getAttribute('data-src') === url) return;
        el.setAttribute('data-src', url);

        const bg = el.querySelector('.bili-listen-cover-bg');
        const img = el.querySelector('.bili-listen-cover-img');
        if (bg) bg.style.backgroundImage = 'url("' + url.replace(/"/g, '%22') + '")';
        if (img) {
            img.onerror = () => { img.style.display = 'none'; };
            img.onload = () => { img.style.display = ''; };
            img.src = url;
        }
    }

    /* ---------- 切换清晰度的过渡遮罩 ---------- */

    const SWITCH_ID = 'bili-listen-switching';

    function switchOverlayHost() {
        return document.getElementById('bilibili-player')
            || document.querySelector('.bpx-player-container')
            || coverHost();
    }

    function showSwitchOverlay() {
        if (page.isLive) return;
        const host = switchOverlayHost();
        if (!host) return;
        let el = document.getElementById(SWITCH_ID);
        if (!el || !el.isConnected || el.parentElement !== host) {
            if (el) el.remove();
            el = document.createElement('div');
            el.id = SWITCH_ID;
            el.className = 'bili-listen-switching';
            el.innerHTML = '<div class="bili-listen-switching-bg"></div>'
                + '<div class="bili-listen-switching-box">'
                + '<span class="bili-listen-spinner"></span>'
                + '<span>正在切换…</span>'
                + '</div>';
            host.appendChild(el);
        }
        const url = videoCoverUrl();
        const bg = el.querySelector('.bili-listen-switching-bg');
        if (url && bg) bg.style.backgroundImage = 'url("' + url.replace(/"/g, '%22') + '")';
        el.classList.add('is-show');
    }

    function hideSwitchOverlay() {
        const el = document.getElementById(SWITCH_ID);
        if (el) el.remove();
    }

    /**
     * 切换清晰度期间彻底压住播放：
     * 1) 临时包装 play()，重建出来的新 <video> 调 play 也直接返回；
     * 2) capture 监听 play/playing，兜底再暂停；
     * 3) RAF 持续检查。
     * 不碰 video.muted，静音图标不会不同步。
     */
    function beginSwitchPause() {
        const v = getVideoEl();
        if (v && !v.paused) {
            try { v.pause(); } catch (e) { /* ignore */ }
        }

        try {
            const Proto = (W.HTMLMediaElement && W.HTMLMediaElement.prototype)
                || (typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : null);
            if (Proto && typeof Proto.play === 'function' && !videoQ.playPatched) {
                const orig = Proto.play;
                videoQ.originalPlay = orig;
                videoQ.playWrapper = function () {
                    if (videoQ.busySwitch && this && this.tagName === 'VIDEO') {
                        const P = (W && W.Promise) || Promise;
                        return P.resolve();
                    }
                    return orig.apply(this, arguments);
                };
                Proto.play = videoQ.playWrapper;
                videoQ.playPatched = true;
            }
        } catch (e) { warn('包装 play 失败', e); }

        if (!videoQ.onPlayCapture) {
            videoQ.onPlayCapture = (e) => {
                if (!videoQ.busySwitch) return;
                const t = e.target;
                if (t && t.tagName === 'VIDEO' && !t.paused) {
                    try { t.pause(); } catch (err) { /* ignore */ }
                }
            };
            document.addEventListener('play', videoQ.onPlayCapture, true);
            document.addEventListener('playing', videoQ.onPlayCapture, true);
        }

        if (videoQ.pauseRaf) cancelAnimationFrame(videoQ.pauseRaf);
        const loop = () => {
            if (!videoQ.busySwitch) return;
            const vv = getVideoEl();
            if (vv && !vv.paused) {
                try { vv.pause(); } catch (e) { /* ignore */ }
            }
            videoQ.pauseRaf = requestAnimationFrame(loop);
        };
        videoQ.pauseRaf = requestAnimationFrame(loop);
    }

    function endSwitchPause(resume) {
        if (videoQ.pauseRaf) {
            cancelAnimationFrame(videoQ.pauseRaf);
            videoQ.pauseRaf = 0;
        }
        if (videoQ.onPlayCapture) {
            document.removeEventListener('play', videoQ.onPlayCapture, true);
            document.removeEventListener('playing', videoQ.onPlayCapture, true);
            videoQ.onPlayCapture = null;
        }
        try {
            const Proto = (W.HTMLMediaElement && W.HTMLMediaElement.prototype)
                || (typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : null);
            if (Proto && videoQ.playPatched && videoQ.playWrapper && Proto.play === videoQ.playWrapper) {
                Proto.play = videoQ.originalPlay;
            }
        } catch (e) { /* ignore */ }
        videoQ.playPatched = false;
        videoQ.playWrapper = null;
        videoQ.originalPlay = null;
        videoQ.busySwitch = false;
        // 切换结束，保护期到此为止；之后的分片属于新清晰度，可以重新取码率
        audioKbpsHoldUntil = 0;

        if (resume) {
            const v = getVideoEl();
            if (v) {
                try {
                    const pr = v.play();
                    if (pr && typeof pr.catch === 'function') pr.catch(() => { /* ignore */ });
                } catch (e) { /* ignore */ }
            }
        }
    }

    // document-start 就立刻生效，避免开启状态下首屏闪一下画面
    applyHide();

    /* ============================================================
     * 7. UI：底栏按钮 + 设置菜单开关
     * ============================================================ */

    const UI = { btn: null, memItem: null, scheduled: false };

    // 尺寸/字重全部对齐官方底栏控件（实测 .bpx-player-ctrl-quality-result-name：
    // 14px / 600 / rgba(255,255,255,.8) / 行高 22 / 右边距 10），只保留品牌色作为状态区分。
    const MAIN_CSS = `
.bpx-player-ctrl-btn.bili-listen-btn,
.bili-listen-btn.bili-listen-btn {
  display: block !important;
  position: relative !important;
  width: auto !important;
  height: var(--bl-h, 22px) !important;
  line-height: var(--bl-lh, 22px) !important;
  margin: 0 10px 0 0 !important;
  padding: 0 !important;
  /* 字号/行高按旁边官方控件实时取值；字重固定 600，避免被官方文字元素的 400 带偏 */
  font-size: var(--bl-fs, 14px) !important;
  font-weight: 600 !important;
  color: rgba(255,255,255,.8) !important;
  background: none !important;
  border: 0 !important;
  box-shadow: none !important;
  white-space: nowrap;
  cursor: pointer;
  text-align: left;
  user-select: none;
  -webkit-user-select: none;
  transition: color .18s ease;
}
.bili-listen-btn.bili-listen-btn:hover { color: #fff !important; }

/* 记忆开 + 听关：默认灰里掺一点粉，用来区分「记忆」已开启。
   浏览器不支持 color-mix 时这条会被丢弃，自动回退到默认灰。 */
.bpx-player-ctrl-btn.bili-listen-btn:not(.is-on).is-memory,
.bili-listen-btn.bili-listen-btn:not(.is-on).is-memory {
  color: color-mix(in srgb, rgba(255,255,255,.8) 88%, #FB7299 12%) !important;
}
.bpx-player-ctrl-btn.bili-listen-btn:not(.is-on).is-memory:hover,
.bili-listen-btn.bili-listen-btn:not(.is-on).is-memory:hover {
  color: #fff !important;
}

/* 记忆关 + 听开：官方蓝 */
.bpx-player-ctrl-btn.bili-listen-btn.is-on:not(.is-memory),
.bili-listen-btn.bili-listen-btn.is-on:not(.is-memory) { color: #00AEEC !important; }

/* 记忆开 + 听开：品牌粉 */
.bpx-player-ctrl-btn.bili-listen-btn.is-on.is-memory,
.bili-listen-btn.bili-listen-btn.is-on.is-memory { color: #FB7299 !important; }
/* 直播画质切换期间禁用：直接不接受点击，也不排队 */
.bpx-player-ctrl-btn.bili-listen-btn.is-busy,
.bili-listen-btn.bili-listen-btn.is-busy {
  opacity: .38 !important;
  cursor: default !important;
  pointer-events: none !important;
}
.bili-listen-btn-live { text-shadow: 0 1px 2px rgba(0,0,0,.45); }
/* 全屏/网页全屏时左下会多出「礼物」按钮，给「听！」留出间距，避免挨在一起 */
.bpx-player-ctrl-btn.bili-listen-btn.bili-listen-btn-live {
  margin-left: 8px !important;
}

/* 「记忆听！」行：结构完全照搬官方 .bui-switch，这里只补回官方行才有的大小 */
.bpx-player-ctrl-setting-memory.bui-switch {
  display: flex;
  width: 100%;
  height: 32px;
  align-items: center;
}
.bpx-player-ctrl-setting-memory .bui-switch-label { width: 100%; }

/* 通用开关行（设置面板与直播清晰度面板共用） */
.bili-listen-switch-row.bui-switch {
  display: flex;
  width: 100%;
  height: 32px;
  align-items: center;
}
.bili-listen-switch-row .bui-switch-label { width: 100%; }

/* 直播清晰度面板：「听！」滑块行 —— 自带完整样式，不依赖直播页是否加载了 .bui-switch */
.bili-listen-live-switch {
  display: flex;
  flex: 0 0 auto;
  min-width: 0;
  box-sizing: border-box;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 32px;
  padding: 0 12px;
  color: #fff;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}
.bili-listen-live-switch:hover { background: rgba(255,255,255,.06); }
.bili-listen-live-switch-name { white-space: nowrap; }
.bili-listen-live-switch-track {
  position: relative;
  flex: 0 0 auto;
  width: 30px;
  height: 20px;
  border-radius: 10px;
  background: #757575;
  transition: background .18s ease;
}
.bili-listen-live-switch-track i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transition: transform .18s ease;
}
.bili-listen-live-switch.is-on .bili-listen-live-switch-track { background: #00AEEC; }
.bili-listen-live-switch.is-on .bili-listen-live-switch-track i { transform: translateX(10px); }

/* 「记忆听！」旁边的问号说明：悬停出气泡，样式对齐播放器自身的深色提示 */
.bili-listen-help {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: 4px;
  color: rgba(255,255,255,.55);
  vertical-align: -3px;
  transition: color .15s ease;
}
.bili-listen-help:hover { color: rgba(255,255,255,.95); }
.bili-listen-help svg { width: 14px; height: 14px; display: block; }
.bili-listen-help-tip {
  position: absolute;
  right: calc(100% + 10px);
  top: 50%;
  transform: translateY(-50%);
  width: 172px;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 4px;
  background: rgba(0,0,0,.88);
  color: #fff;
  font-size: 12px;
  line-height: 1.5;
  font-weight: 400;
  text-align: left;
  white-space: normal;
  word-break: break-word;
  box-shadow: 0 2px 8px rgba(0,0,0,.35);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity .15s ease;
}
.bili-listen-help:hover .bili-listen-help-tip,
.bili-listen-help-tip.is-show { opacity: 1; visibility: visible; }

/* 直播清晰度面板里的说明文字 */
.bili-listen-live-note {
  flex: 0 0 auto;
  min-width: 0;
  box-sizing: border-box;
  padding: 6px 12px 10px;
  color: rgba(255,255,255,.62);
  font-size: 12px;
  line-height: 1.6;
  white-space: normal;
  word-break: break-word;
}

/* 程序化切换画质时把面板藏起来，避免用户看到一闪而过。
   用 opacity 而不是 visibility：后者会让播放器判断「面板是否已展开」的逻辑失效。
   标记挂在 <html> 上而不是 .quality-wrap：控制栏每次重建都会换成新节点，挂局部会丢。 */
html[data-bili-listen-quiet] .quality-wrap .panel,
html[data-bili-listen-quiet] .quality-wrap .panel * {
  opacity: 0 !important;
  transition: none !important;
}

/* 听视频时的封面背景（仅点播） */
.bili-listen-cover {
  position: absolute;
  inset: 0;
  z-index: 1;
  overflow: hidden;
  background: #000;
  pointer-events: none;
  contain: layout paint;
}
.bili-listen-cover-bg {
  position: absolute;
  inset: -48px;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  filter: blur(28px) brightness(.5) saturate(1.15);
  transform: scale(1.06);
}
.bili-listen-cover-img {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  max-width: 46%;
  max-height: 62%;
  border-radius: 8px;
  box-shadow: 0 10px 34px rgba(0,0,0,.5);
}

/* 切清晰度时的过渡遮罩：盖住第一次重建，避免看到画面闪 */
.bili-listen-switching {
  position: absolute;
  inset: 0;
  z-index: 9999;
  display: none;
  overflow: hidden;
  /* 切换期间吃掉鼠标事件：既避免误点播放器，也防止点到清晰度/全屏等控件 */
  pointer-events: auto;
  cursor: default;
  user-select: none;
  -webkit-user-select: none;
  background: #000;
}
.bili-listen-switching.is-show { display: block; }
.bili-listen-switching-bg {
  position: absolute;
  inset: -48px;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  filter: blur(30px) brightness(.35) saturate(1.1);
  transform: scale(1.06);
}
.bili-listen-switching-box {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  border-radius: 6px;
  background: rgba(0,0,0,.55);
  color: #fff;
  font-size: 14px;
  line-height: 1;
  white-space: nowrap;
}
.bili-listen-spinner {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid rgba(255,255,255,.25);
  border-top-color: #00AEEC;
  animation: bili-listen-spin .8s linear infinite;
}
@keyframes bili-listen-spin {
  to { transform: rotate(360deg); }
}
`;

    function ensureStyle() {
        if (document.getElementById('bili-listen-style')) return;
        const s = document.createElement('style');
        s.id = 'bili-listen-style';
        s.textContent = MAIN_CSS;
        (document.head || document.documentElement).appendChild(s);
    }

    /* ---------- 底栏按钮 ---------- */

    function buildButton() {
        const btn = document.createElement('div');
        btn.className = 'bpx-player-ctrl-btn bili-listen-btn';
        btn.setAttribute(BTN_ATTR, '1');
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('aria-pressed', 'false');
        // 不设 title：鼠标悬停时浏览器原生气泡很难看，官方控件也都不显示
        // 纯文字，和官方「倍速」「字幕」一样的形态，不加图标/底色
        btn.textContent = '听！';

        // 阻止事件冒泡：否则播放器会把点击当成「点空白 → 暂停/隐藏控制条」
        ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'touchstart'].forEach((t) => {
            btn.addEventListener(t, (e) => e.stopPropagation());
        });
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setOn(!state.on);
        });
        btn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
                e.preventDefault();
                e.stopPropagation();
                setOn(!state.on);
            }
        });
        // 找不到设置菜单时的备用入口（如直播间）：右键切换「记忆听！」
        btn.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setMemory(!state.memory);
        });
        return btn;
    }

    /**
     * 只认「已经长好」的锚点。
     * 播放器初始化早期，底栏的 left/center/right 三个分组就已经存在但是空的，
     * 如果这时插到 .bpx-player-control-bottom 里，按钮就会孤零零地贴在左下角。
     * 所以这里要求：要么找到清晰度/倍速这种真控件，要么目标分组里已经有官方按钮。
     */
    const QUALITY_SELECTORS = [
        '.bpx-player-ctrl-quality',
        '[class*="ctrl-quality"]',
        '.bpx-player-ctrl-playbackrate',
    ];
    const GROUP_SELECTORS = [
        '.bpx-player-control-bottom-right',
        '.bpx-player-control-bottom-center',
    ];

    function findVideoAnchor() {
        const root = document.getElementById('bilibili-player') || document.querySelector('.bpx-player-container');
        if (!root) return null;

        for (let i = 0; i < QUALITY_SELECTORS.length; i++) {
            const el = root.querySelector(QUALITY_SELECTORS[i]);
            if (el && el.parentElement) return el;
        }
        // 没有清晰度/倍速控件时，退回到「已经装了官方按钮的分组」，插在最前面
        for (let i = 0; i < GROUP_SELECTORS.length; i++) {
            const group = root.querySelector(GROUP_SELECTORS[i]);
            if (!group) continue;
            const first = group.querySelector('.bpx-player-ctrl-btn');
            if (first && first.parentElement === group) return first;
        }
        return null;
    }

    function ensureButton() {
        if (page.isLive) {
            // 首页/分区页的预览播放器不注入，顺手清掉切页残留
            if (!isLiveRoomPage()) {
                const stale = document.querySelector('[' + BTN_ATTR + ']');
                if (stale) stale.remove();
                UI.btn = null;
                return;
            }
            return ensureLiveButton();
        }

        const existing = document.querySelector('[' + BTN_ATTR + ']');
        // 兜底清理：万一被插到了底栏以外的地方（播放器重建过程中出现过），直接丢掉重挂
        if (existing && existing.isConnected && !existing.closest('.bpx-player-control-bottom')) {
            existing.remove();
        }

        const anchor = findVideoAnchor();
        if (!anchor) return;

        const still = document.querySelector('[' + BTN_ATTR + ']');
        if (still && still.isConnected) {
            if (still.nextElementSibling === anchor) { UI.btn = still; syncUI(); return; }
            still.remove();
        }

        const btn = buildButton();
        anchor.parentElement.insertBefore(btn, anchor);
        UI.btn = btn;
        syncUI();
        log('已挂载底栏按钮');
    }

    /**
     * 直播控制栏实测结构（悬停时动态创建，移开就销毁）：
     *   .web-player-controller-wrap            ← 真正的控制栏
     *     .live-web-player-controller
     *       .control-area
     *         .left-area / .right-area
     * 注意还有个同名的 .web-player-controller-bg 是背景层，不能往里塞。
     * 目标位置是「清晰度左边」，所以优先直接找清晰度控件，找不到才退到分组头部。
     */
    // 只扫控制栏本身，不扫整个 #live-player（那棵树上全是弹幕节点，每次 tick 扫会白烧性能）
    const LIVE_BAR_ROOTS = [
        '.live-web-player-controller',
        '.web-player-controller-wrap:not(.web-player-controller-bg)',
    ];
    const LIVE_FALLBACK_ANCHORS = [
        '.live-web-player-controller .right-area',
        '.live-web-player-controller .control-area',
        '[class*="live-web-player-controller"] .right-area',
    ];
    /** 直播画质档位名 */
    const QUALITY_WORDS = ['原画', '蓝光', '超清', '高清', '流畅', '标清', '自动', '智能', '省流', '画质'];
    /** 弹层里的文字不算控件（画质菜单里也有「原画」「画质增强」） */
    const POPUP_RE = /menu|popup|panel|dropdown|list/i;

    function liveBarRoots() {
        const out = [];
        for (let i = 0; i < LIVE_BAR_ROOTS.length; i++) {
            const els = document.querySelectorAll(LIVE_BAR_ROOTS[i]);
            for (let j = 0; j < els.length; j++) {
                if (out.indexOf(els[j]) < 0) out.push(els[j]);
            }
        }
        return out;
    }

    function inPopup(el, root) {
        let n = el;
        while (n && n !== root) {
            const cls = typeof n.className === 'string' ? n.className : '';
            if (cls && POPUP_RE.test(cls)) return true;
            n = n.parentElement;
        }
        return false;
    }

    /** 把命中的节点提升到「分组级」——和清晰度同层的那一行元素 */
    function toGroupLevel(el, root) {
        let n = el;
        for (let i = 0; i < 6 && n; i++) {
            const p = n.parentElement;
            if (!p) break;
            if (p === root) return n;
            const cls = typeof p.className === 'string' ? p.className : '';
            if (/control-area|left-area|right-area|controller-bar/.test(cls)) return n;
            n = p;
        }
        return el;
    }

    /** 元素「自己的」文字（只算直接文字节点，不含子元素里的字） */
    function ownText(el) {
        let s = '';
        const kids = el.childNodes;
        for (let i = 0; i < kids.length; i++) {
            if (kids[i].nodeType === 3) s += kids[i].nodeValue;
        }
        return s.replace(/\s+/g, '');
    }

    /** 是否是画质档位名，如「自动」「原画」「蓝光4M」「1080P原画」 */
    function isQualityLabel(t) {
        if (!t || t.length > 12) return false;
        for (let i = 0; i < QUALITY_WORDS.length; i++) {
            const w = QUALITY_WORDS[i];
            if (t === w) return true;
            if (t.indexOf(w) === 0 && /^[\d\s.·PpKkMm]*$/.test(t.slice(w.length))) return true;
        }
        return false;
    }

    /** 元素是否真的画在屏幕上（用来排除下拉菜单里那些隐藏项） */
    function isVisible(el) {
        try {
            const r = el.getBoundingClientRect();
            if (r.width <= 1 || r.height <= 1) return false;
            const cs = getComputedStyle(el);
            return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
        } catch (e) { return false; }
    }

    /**
     * 找直播间的清晰度控件。
     * 类名不可靠（直播前端是 svelte，类名带哈希），文字也可能带图标子节点，
     * 所以两条路都收候选，再按 DOM 顺序取最靠左、且真正可见的那个。
     */
    function findLiveQuality() {
        const roots = liveBarRoots();

        for (let i = 0; i < roots.length; i++) {
            const root = roots[i];
            const cands = [];

            root.querySelectorAll('[class*="quality"],[class*="Quality"]').forEach((el) => {
                if (el.hasAttribute(BTN_ATTR)) return;
                if (inPopup(el, root)) return;
                cands.push(el);
            });

            root.querySelectorAll('*').forEach((el) => {
                if (el.hasAttribute(BTN_ATTR) || el.closest('[' + BTN_ATTR + ']')) return;
                if (inPopup(el, root)) return;
                if (isQualityLabel(ownText(el))) cands.push(el);
            });

            if (!cands.length) continue;

            // 按文档顺序排，取第一个「分组级且可见」的
            cands.sort((a, b) => (a.compareDocumentPosition(b) & 4 /* FOLLOWING */ ? -1 : 1));
            for (let j = 0; j < cands.length; j++) {
                const anchor = toGroupLevel(cands[j], root);
                if (!anchor || anchor === root || !anchor.parentElement) continue;
                if (!isVisible(anchor)) continue;
                return anchor;
            }
        }
        return null;
    }

    function findLiveFallbackAnchor() {
        for (let i = 0; i < LIVE_FALLBACK_ANCHORS.length; i++) {
            const el = document.querySelector(LIVE_FALLBACK_ANCHORS[i]);
            if (el && !el.querySelector('[' + BTN_ATTR + ']')) return el;
        }
        return null;
    }

    /** 是否落在「真正的」直播控制栏里（背景层 web-player-controller-bg 不算） */
    function inLiveBar(el) {
        try {
            if (!el || !el.closest) return false;
            if (el.closest('.web-player-controller-bg')) return false;
            return !!(el.closest('.live-web-player-controller')
                || el.closest('.web-player-controller-wrap')
                || el.closest('#live-player'));
        } catch (e) { return false; }
    }

    /**
     * 直播的 .right-area 是 row-reverse（从右往左排版）：DOM 越靠后，视觉越靠左。
     * 所以不能靠「插在锚点前面/后面」这种 DOM 顺序去推断位置，直接按几何位置判断。
     */
    function placeLeftOfLive(btn, anchor) {
        const parent = anchor.parentElement;
        if (!parent) return;
        parent.insertBefore(btn, anchor);              // 先假设常规方向
        try {
            const b = btn.getBoundingClientRect();
            const a = anchor.getBoundingClientRect();
            if (b.width && a.width && b.left >= a.left) {
                parent.insertBefore(btn, anchor.nextSibling);   // 反向了，换到另一边
            }
        } catch (e) { /* 量不到就按常规方向 */ }
    }

    /** 按钮此刻是否真的画在清晰度左边（量不到尺寸时视为 OK，避免隐藏状态下反复挪动） */
    function livePlacementOk(btn, quality) {
        if (!btn || !quality) return false;
        try {
            const b = btn.getBoundingClientRect();
            const a = quality.getBoundingClientRect();
            if (!b.width || !a.width) return true;
            return b.left < a.left;
        } catch (e) { return true; }
    }

    function ensureLiveButton() {
        const existing = document.querySelector('[' + BTN_ATTR + ']');
        const quality = findLiveQuality();

        if (existing && existing.isConnected && inLiveBar(existing)) {
            // 清晰度还没渲染出来，或位置已经正确：不动
            if (!quality || livePlacementOk(existing, quality)) { UI.btn = existing; syncUI(); return; }
            // 位置不对（落到清晰度右边了）：挪回左边
            placeLeftOfLive(existing, quality);
            UI.btn = existing;
            syncUI();
            return;
        }
        if (existing) existing.remove();   // 落在背景层或已失效的旧控制栏里

        const btn = buildButton();
        btn.classList.add('bili-listen-btn-live');
        if (quality && quality.parentElement) {
            placeLeftOfLive(btn, quality);
        } else {
            const anchor = findLiveFallbackAnchor();
            if (!anchor) return;
            anchor.insertBefore(btn, anchor.firstChild);
        }
        UI.btn = btn;
        syncUI();
        log('已挂载直播按钮');
    }

    /* ============================================================
     * 7.5 直播画质联动
     *   直播是音视频混流，音频码率不随画质变化（实测 1080P / 720P 都是 320Kbps），
     *   所以「听！」在直播里的正确姿势是：藏画面 + 把画质降到不低于高清的最低档，
     *   省下带宽与解码开销，而不是（也做不到）只下载音频。
     * ============================================================ */

    const LIVE_SWITCH_ATTR = 'data-bili-listen-live-switch';
    const LIVE_NOTE_ATTR = 'data-bili-listen-live-note';
    const QUIET_ATTR = 'data-bili-listen-quiet';

    /** 画质档位等级：原画 > 蓝光 > 超清 > 高清 > 标清 > 流畅 */
    const QN_LEVEL = { '原画': 10000, '蓝光': 400, '超清': 250, '高清': 150, '标清': 120, '流畅': 80 };
    /** 降档下限：不低于「高清」，避免把音轨也一起压掉 */
    const QN_MIN_LEVEL = 150;

    /**
     * saved   = 开启前的原档位文案
     * target  = 目标档位
     * changed = 本次是否真的降了档
     * failed  = 尝试降档但没生效
     * seq     = 防并发令牌
     */
    const liveQ = {
        saved: null, target: null, busy: false, needApply: false,
        seq: 0, changed: false, failed: false, panelW: 0, noWrap: false,
        savedAuto: false, savedRes: 0,   // 原档位若是自动档，额外记住当时的分辨率
        queued: null,                    // 切换过程中被锁住的点击，只保留最后一次意图
        retry: 0,                        // 关掉听模式后还原失败时的有限次重试
    };

    function livePanelEl() {
        const wrap = document.querySelector('.quality-wrap');
        return wrap ? wrap.querySelector('.panel') : null;
    }

    /**
     * 当前清晰度标签。真实结构是 .quality-wrap > .text，
     * 只有选中具体档位时才会多带一个 selected-qn 类——选「自动」时没有，
     * 所以不能只认 .selected-qn（之前就是这么漏掉的）。
     */
    function liveLabelEl() {
        const wrap = document.querySelector('.quality-wrap');
        if (!wrap) return null;
        return wrap.querySelector(':scope > .text')
            || wrap.querySelector('.text.selected-qn')
            || wrap.querySelector('.text');
    }

    function readLiveLabel() {
        const el = liveLabelEl();
        return el ? (el.textContent || '').trim() : '';
    }

    /** 解析档位文案，如「720P 超清」「1080P 原画」「流畅」；自动 / 画质增强 / 线路返回 null */
    function parseLiveQn(text) {
        const t = String(text || '').replace(/\s+/g, '');
        if (!t || t.length > 16) return null;
        if (/自动|画质增强|画质提升|线路|主线/.test(t)) return null;
        const m = t.match(/(\d{3,4})[Pp]/);
        const res = m ? parseInt(m[1], 10) : 0;
        let name = '';
        const keys = Object.keys(QN_LEVEL);
        for (let i = 0; i < keys.length; i++) {
            if (t.indexOf(keys[i]) >= 0) { name = keys[i]; break; }
        }
        if (!name && !res) return null;
        const level = QN_LEVEL[name] || res;
        if (!level) return null;
        // 统一成「720P 超清」这种带空格的展示文案，方便比对与写进说明
        const display = (res && name) ? (res + 'P ' + name) : (name || (res + 'P'));
        return { text: display, raw: String(text || '').trim(), res: res, name: name, level: level };
    }

    /** 去掉所有空白再比，避免「720P 超清」与「720P超清」判不相等 */
    function sameQnText(a, b) {
        return String(a || '').replace(/\s+/g, '') === String(b || '').replace(/\s+/g, '');
    }

    /** 从任意文案里抠分辨率数字，如「自动（1080P 原画）」→ 1080 */
    function resOfText(text) {
        const m = String(text || '').match(/(\d{3,4})\s*[Pp]/);
        return m ? parseInt(m[1], 10) : 0;
    }

    /** 按分辨率找固定档位项（同分辨率优先原画），用于自动档被重估后拉回原分辨率 */
    function findLiveItemByRes(res) {
        const list = listLiveQualityItems().filter((i) => i.qn.res === Number(res));
        if (!list.length) return null;
        list.sort((a, b) => b.qn.level - a.qn.level);
        return list[0];
    }

    /** 收集面板里的档位项，返回可直接点击的「面板直接子级」 */
    function listLiveQualityItems() {
        const panel = livePanelEl();
        if (!panel) return [];
        const all = panel.querySelectorAll('*');
        const hits = [];
        for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (el.hasAttribute(BTN_ATTR)) continue;
            if (el.closest('[' + LIVE_SWITCH_ATTR + ']') || el.closest('[' + LIVE_NOTE_ATTR + ']')) continue;
            if (parseLiveQn(ownText(el))) hits.push(el);
        }
        // 只留最内层匹配，避免「容器 + 子项」重复计数
        const inner = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
        const out = [];
        for (let i = 0; i < inner.length; i++) {
            let host = inner[i];
            while (host.parentElement && host.parentElement !== panel) host = host.parentElement;
            if (host.parentElement !== panel) continue;
            if (out.some((x) => x.el === host)) continue;
            const qn = parseLiveQn(ownText(inner[i]));
            if (!qn) continue;
            out.push({ el: host, text: qn.text, qn: qn });
        }
        return out;
    }

    function findLiveItemByText(text) {
        const items = listLiveQualityItems();
        const want = parseLiveQn(text);
        return items.find((i) => sameQnText(i.text, text))
            || items.find((i) => want && i.qn.name === want.name && i.qn.res === want.res)
            || null;
    }

    /**
     * 目标档 = 「等级 ≥ 高清」里最低的那档；一个都没有（例如只有流畅）才退到全场最低。
     * 直播间可能只有 1080P 原画一个选项，这时原画就是答案。
     */
    function pickLiveTarget(items) {
        if (!items || !items.length) return null;
        const sorted = items.slice().sort((a, b) => a.qn.level - b.qn.level);
        const keep = sorted.filter((i) => i.qn.level >= QN_MIN_LEVEL);
        return (keep.length ? keep : sorted)[0];
    }

    function waitFor(fn, timeout, interval) {
        return new Promise((resolve) => {
            const t0 = Date.now();
            const loop = () => {
                let v = null;
                try { v = fn(); } catch (e) { /* ignore */ }
                if (v) return resolve(v);
                if (Date.now() - t0 >= timeout) return resolve(null);
                setTimeout(loop, interval || 50);
            };
            loop();
        });
    }

    /**
     * B 站切清晰度是异步的：先提示「即将切换到…」，过一会儿才真正切成功并更新列表。
     * 旧代码只等到标签或 selected 第一次变化就往下走，下一次开关可能撞上那次迟到的切换。
     * 这里要求「无切换提示 + 标签/选中项连续多次不变」才算稳定。
     */
    function liveSwitchPending() {
        try {
            const hosts = [
                document.getElementById('live-player'),
                document.querySelector('.web-player'),
                document.body,
            ].filter(Boolean);
            for (let i = 0; i < hosts.length; i++) {
                const text = (hosts[i].innerText || hosts[i].textContent) || '';
                if (/即将切换|正在切换|切换中|请稍后|稍候/.test(text)) return true;
            }
            return false;
        } catch (e) { return false; }
    }

    async function waitLiveQualitySettled(my, timeout) {
        const t0 = Date.now();
        let last = null;
        let stable = 0;
        while (Date.now() - t0 < (timeout || 5000)) {
            if (my != null && my !== liveQ.seq) return false;
            try {
                const sel = document.querySelector('.quality-wrap .panel .list-it.selected');
                const v = document.querySelector('#live-player video');
                const h = v && v.videoHeight ? Math.round(v.videoHeight) : 0;
                const sig = (sel ? sel.textContent.replace(/\s+/g, '') : '')
                    + '|' + readLiveLabel() + '|' + h;
                const pending = liveSwitchPending();
                const elapsed = Date.now() - t0;
                // 即使文字检测不到（比如提示在 shadow DOM 里），也强制至少冷却 1.8s，
                // 并连续 6 次采样不变才放行，避免撞上 B 站的「正在切换…请稍后」。
                if (!pending && elapsed >= 1800 && sig === last) {
                    stable++;
                    if (stable >= 6) return true;   // 连续 6 次 × 150ms ≈ 900ms 不变
                } else {
                    stable = 0;
                }
                last = sig;
            } catch (e) { stable = 0; }
            await sleep(150);
        }
        // 超时也放行，避免 B 站一直显示残留提示时卡死；日志留痕
        warn('等待画质切换稳定超时，继续执行');
        return true;
    }

    /**
     * 事件必须用「页面 realm」的构造函数来造。
     * Tampermonkey 沙箱里 new PointerEvent(...) 得到的是沙箱对象，
     * 页面监听器里 instanceof 判定会失败（或沙箱根本没有 PointerEvent），
     * 表现就是事件发出去了但页面毫无反应。
     */
    function pageCtor(name) {
        try { if (W && typeof W[name] === 'function') return W[name]; } catch (e) { /* ignore */ }
        try { if (typeof window[name] === 'function') return window[name]; } catch (e) { /* ignore */ }
        return null;
    }

    let clickDiagDone = false;

    function clickEl(el) {
        if (!el) return;
        try { el.click(); } catch (e) { /* ignore */ }
    }

    /**
     * 直播的档位项认的是 PointerEvent 的 pointerdown/pointerup，
     * 光发 el.click() 或者用 MouseEvent 冒充 pointerdown 都不会有反应（真机实测）。
     */
    function clickElHard(el) {
        if (!el) return;
        let x = 2;
        let y = 2;
        try {
            const r = el.getBoundingClientRect();
            x = Math.round(r.left + Math.min(20, Math.max(2, r.width / 2)));
            y = Math.round(r.top + Math.max(2, r.height / 2));
        } catch (e) { /* ignore */ }
        const PE = pageCtor('PointerEvent');
        const ME = pageCtor('MouseEvent');
        // 一次性诊断：沙箱拿到的构造函数和页面的是不是同一个（不是同一个就得用 pageCtor 的结果）
        if (!clickDiagDone) {
            clickDiagDone = true;
            try {
                const sandboxPE = typeof PointerEvent !== 'undefined' ? PointerEvent : null;
                log('事件构造器 page=' + !!PE + ' sandbox=' + !!sandboxPE + ' 同一个=' + (!!PE && PE === sandboxPE));
            } catch (e) { /* ignore */ }
        }
        const base = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, view: W };
        const mkPtr = (type, buttons) => {
            if (!PE) return null;
            try {
                return new PE(type, Object.assign({}, base, {
                    buttons: buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true,
                }));
            } catch (e) { return null; }
        };
        const down = mkPtr('pointerdown', 1);
        const up = mkPtr('pointerup', 0);
        if (down) { try { el.dispatchEvent(down); } catch (e) { /* ignore */ } }
        if (up) { try { el.dispatchEvent(up); } catch (e) { /* ignore */ } }
        if (ME) {
            try { el.dispatchEvent(new ME('click', base)); } catch (e) { /* ignore */ }
        }
        if (!PE && !ME) clickEl(el);
    }

    /**
     * 面板是悬停/点击才渲染的，切换期间临时把它藏起来，避免用户看到一闪而过。
     * 标记必须挂在 <html> 上：直播控制栏每次重建都会换新的 .quality-wrap 节点，
     * 挂在它身上会在重建时丢失，于是面板就“露”出来了。
     */
    let quietClosing = false;
    let quietTimer = 0;

    function quietOn() {
        quietClosing = false;
        clearTimeout(quietTimer);
        try { document.documentElement.setAttribute(QUIET_ATTR, '1'); } catch (e) { /* ignore */ }
    }

    /**
     * 解除隐藏必须「先关面板、确认关掉、再露出来」。
     * 反过来的话，面板还在开着就被露出，用户看到的就是「闪一下清晰度列表」。
     */
    function quietOff() {
        quietClosing = true;
        clearTimeout(quietTimer);

        const unveil = () => {
            try {
                const de = document.documentElement;
                if (de && de.hasAttribute(QUIET_ATTR)) de.removeAttribute(QUIET_ATTR);
            } catch (e) { /* ignore */ }
            quietClosing = false;
        };

        closePanelNow();   // 非冒泡 leave
        if (!panelShown()) { unveil(); return; }

        // 还在（可能带关闭动画，也可能 hover 展开不吃 leave）：等一会儿再兜底
        quietTimer = setTimeout(() => {
            if (!panelShown()) { unveil(); return; }
            toggleLivePanel();          // 兜底一：点一次标签
            setTimeout(() => {
                if (panelShown()) toggleLivePanel();   // 兜底二
                setTimeout(unveil, 60);
            }, 160);
        }, 160);
    }

    /** 悬停类事件全打一遍：有的版本菜单是 hover 展开的，光 click 没反应 */
    function hoverEl(el) {
        if (!el) return;
        const ME = pageCtor('MouseEvent');
        const PE = pageCtor('PointerEvent');
        let x = 2;
        let y = 2;
        try {
            const r = el.getBoundingClientRect();
            x = Math.round(r.left + Math.max(2, r.width / 2));
            y = Math.round(r.top + Math.max(2, r.height / 2));
        } catch (e) { /* ignore */ }
        const mk = (type, bubbles, usePointer) => {
            const C = usePointer ? (PE || ME) : ME;
            if (!C) return null;
            try { return new C(type, { bubbles: bubbles, cancelable: true, view: W, clientX: x, clientY: y }); } catch (e) { return null; }
        };
        [['pointerover', true, true], ['pointerenter', false, true], ['mouseover', true, false],
            ['mouseenter', false, false], ['mousemove', true, false]]
            .forEach((p) => {
                const ev = mk(p[0], p[1], p[2]);
                if (ev) { try { el.dispatchEvent(ev); } catch (e) { /* ignore */ } }
            });
    }

    function toggleLivePanel() {
        // 点的是标签本身（.quality-wrap > .text），点外层 wrap 打不开菜单
        clickElHard(liveLabelEl());
    }

    /** 面板是否处于展开状态（不看 opacity：quitt 模式下我们把 opacity 压成 0 了） */
    function panelShown() {
        const p = livePanelEl();
        if (!p) return false;
        try {
            const r = p.getBoundingClientRect();
            if (!r.width || !r.height) return false;
            const cs = getComputedStyle(p);
            return cs.display !== 'none' && cs.visibility !== 'hidden';
        } catch (e) { return false; }
    }

    /**
     * 让面板收起：只派发**不冒泡**的 pointerleave / mouseleave。
     * 真实的 mouseleave 本来就不冒泡，之前写成 bubbles:true 会冒到播放器，
     * 被它的「鼠标离开 → 收起控制栏」逻辑吃进去，于是整条控制栏缩一下。
     */
    function leavePanel() {
        const wrap = document.querySelector('.quality-wrap');
        if (!wrap) return;
        const ME = pageCtor('MouseEvent');
        const PE = pageCtor('PointerEvent');
        const fire = (C, type) => {
            if (!C) return;
            try { wrap.dispatchEvent(new C(type, { bubbles: false, cancelable: true, view: W })); } catch (e) { /* ignore */ }
        };
        fire(PE, 'pointerleave');
        fire(ME, 'mouseleave');
    }

    function closePanelNow() {
        if (!panelShown()) return;
        leavePanel();
    }

    function closeLivePanel() {
        // 收尾阶段已经在关了，呼叫方紧跟着再点一下反而会把它重新打开
        if (quietClosing) return;
        closePanelNow();
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * 控制栏在鼠标静止约 2 秒后会被直接移出 DOM（连 .quality-wrap 一起没），
     * 所以整个降档过程里要持续喂 mousemove 把它按住。
     */
    let keepAliveTimer = 0;
    let keepAliveGuard = 0;

    function keepAliveStart() {
        keepAliveStop();
        // 控制栏一旦被回收，这个间隔就是「空窗期」的长度：
        // 120ms 时用户能明显看到缩一下，60ms 基本只当是一帧的抖动。
        keepAliveTimer = setInterval(() => {
            try { wakeLiveBar(); } catch (e) { /* ignore */ }
        }, 60);
        // 硬性兜底：无论任务是否正常收尾，15 秒后一定停。
        // 否则一旦某个分支漏掉 keepAliveStop，控制栏就永远不缩回去了。
        keepAliveGuard = setTimeout(() => {
            if (keepAliveTimer) {
                warn('保活超时，强制停止');
                keepAliveStop();
            }
        }, 15000);
    }

    function keepAliveStop() {
        if (keepAliveTimer) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = 0;
        }
        if (keepAliveGuard) {
            clearTimeout(keepAliveGuard);
            keepAliveGuard = 0;
        }
    }

    /**
     * 把直播控制栏「唤醒」。
     * 控制栏是鼠标移动才显示的，鼠标停在别处时清晰度控件会被整个回收。
     */
    function wakeLiveBar() {
        const bar = document.querySelector('.live-web-player-controller')
            || document.querySelector('#live-player')
            || document.querySelector('.web-player-video');
        if (!bar) return;
        let x = 200;
        let y = 200;
        try {
            const r = bar.getBoundingClientRect();
            if (r.width) { x = Math.round(r.left + r.width / 2); y = Math.round(r.top + r.height / 2); }
        } catch (e) { /* ignore */ }
        const ME = pageCtor('MouseEvent');
        const mk = (type) => {
            if (!ME) return null;
            try {
                return new ME(type, { bubbles: true, cancelable: true, view: W, clientX: x, clientY: y });
            } catch (e) { return null; }
        };
        ['pointermove', 'mousemove', 'pointerover', 'mouseover'].forEach((t) => {
            const ev = mk(t);
            if (ev) { try { bar.dispatchEvent(ev); } catch (e) { /* ignore */ } }
        });
    }

    /**
     * 打开清晰度面板并拿到档位列表。
     * 直播菜单的展开方式各版本不一（点击 / 悬停 / 需要真实指针），所以依次尝试，谁先出结果用谁。
     */
    async function ensureLivePanelItems() {
        let items = listLiveQualityItems();
        if (items.length) return items;
        if (liveQ.noWrap) return [];

        const poll = (ms) => waitFor(() => {
            const l = listLiveQualityItems();
            return l.length ? l : null;
        }, ms || 400, 50);

        // 控制栏可能已经/正在被回收，所以分两轮：每轮之前先叫醒它。
        // 注意顺序：先只悬停、不点击——这个菜单是「悬停展开」，悬停后立刻点一下反而会把它关掉。
        for (let round = 0; round < 2; round++) {
            wakeLiveBar();
            const wrap = document.querySelector('.quality-wrap');
            if (!wrap) {
                liveQ.noWrap = true;   // 记一笔，让调用方在日志里能看出来
                await sleep(200);
                continue;
            }

            const label = liveLabelEl();
            if (!label) {
                await sleep(150);
                continue;
            }

            const panel = livePanelEl();
            // 面板「开着且还有档位行」却解析不出 → 这版结构不认识，别去点它（点一下反而关掉）。
            // 注意不能只判断 children.length：降档后面板会被 B 站重建，档位行没了，
            // 但我们的开关和说明还在，那种情况必须继续尝试重新展开。
            if (panel && panelShown() && panel.querySelector(':scope > .list-it')) return [];

            // 真机实测：悬停 .quality-wrap 就会展开面板；点击是备用手段
            const steps = [
                { ms: 300, act: () => { hoverEl(wrap); hoverEl(label); } },
                { ms: 300, act: () => { hoverEl(label); hoverEl(wrap); } },
                { ms: 400, act: () => { hoverEl(wrap); clickElHard(label); } },
                { ms: 400, act: () => { hoverEl(wrap); clickElHard(document.querySelector('.quality-wrap .text') || label); } },
            ];
            for (let i = 0; i < steps.length; i++) {
                if (!document.querySelector('.quality-wrap')) break;   // 控制栏又被收了，进下一轮
                steps[i].act();
                items = await poll(steps[i].ms);
                if (items && items.length) return items;
            }
        }
        return [];
    }

    /**
     * 点目标档位并校验。
     * 「自动」档下点具体档位，B 站有时会立刻把画质拨回自动，所以要重试几次。
     * my 是本次操作的令牌：用户连点时旧任务要在每个断点自己退出，别再和新任务抢着点。
     */
    async function clickAndVerify(target, my) {
        // 命中判定：标签变成目标档位，或者面板里该项拿到了 selected 类
        const reached = () => {
            if (sameQnText(readLiveLabel(), target.text)) return true;
            const sel = document.querySelector('.quality-wrap .panel .list-it.selected');
            if (sel && sameQnText(sel.textContent, target.text)) return true;
            return null;
        };
        for (let attempt = 0; attempt < 3; attempt++) {
            if (my != null && my !== liveQ.seq) return false;   // 已被新操作取代
            let hit = findLiveItemByText(target.text);
            if (!hit) {
                const items = await ensureLivePanelItems();
                if (my != null && my !== liveQ.seq) return false;
                if (!items.length) return false;
                hit = findLiveItemByText(target.text);
                if (!hit) return false;
            }
            clickElHard(hit.el);
            const ok = await waitFor(reached, 1100, 60);
            if (my != null && my !== liveQ.seq) return false;
            if (ok) {
                // 等到 B 站官方「即将切换到…」走完、列表真正稳定，才允许下一次操作
                const settled = await waitLiveQualitySettled(my, 3000);
                if (my != null && my !== liveQ.seq) return false;
                if (settled) return true;
            }
            // 没生效：面板可能被关掉了，重开一次再战
            await ensureLivePanelItems();
        }
        return false;
    }

    /** 开启：记录原档 → 降到目标档 → 校验 */
    async function liveDowngrade(my) {
        // 上一轮关闭可能还没还原完（saved 还在），这时再次开启绝不能被覆盖：
        // 否则真正的原始「自动」就被过期的底栏文字替换掉，后面再也回不去。
        const pendingSaved = liveQ.saved;
        liveQ.retry = 0;   // 每轮新的「开启」重置还原重试次数
        const cur = readLiveLabel();

        quietOn();
        const items = await ensureLivePanelItems();
        if (my != null && my !== liveQ.seq) return;   // 期间用户又点了一次，交给新任务

        // 当前是不是自动档，必须看面板里哪一行 .selected。
        // B 站把自动设为选中后，底栏标签可能只显示实际分辨率（「720P 超清」），
        // 只看标签会误判成固定 720P，于是第二次开关后就再也回不到自动了。
        const selBefore = document.querySelector('.quality-wrap .panel .list-it.selected');
        const wasAuto = selBefore
            ? /^(自动|智能)/.test((selBefore.textContent || '').replace(/\s+/g, ''))
            : /^(自动|智能)/.test(cur);

        // 原档位以 .selected 那一行作为权威来源，不信底栏文字：
        // 底栏可能是上一轮残留的「自动」，而实际选中的已经是固定 720P。
        if (!pendingSaved && cur && !/原声$/.test(cur)) {
            liveQ.saved = (wasAuto && selBefore)
                ? selBefore.textContent.trim()
                : (selBefore ? selBefore.textContent.trim() : cur);
            liveQ.savedAuto = wasAuto;
            const v = document.querySelector('#live-player video');
            liveQ.savedRes = resOfText(liveQ.saved) || (v && v.videoHeight ? Math.round(v.videoHeight) : 0);
        } else if (pendingSaved) {
            log('保留上一轮未完成的原档位记录：' + pendingSaved);
        }

        // 自动档下当前清晰度是动态的，不能拿标签去比大小，照样需要降档
        const curQn = wasAuto ? null : parseLiveQn(liveQ.saved || cur);

        if (!items.length) {
            liveQ.failed = true;
            liveQ.changed = false;
            quietOff();
            closeLivePanel();
            warn('拿不到清晰度列表，跳过降档（'
                + (liveQ.noWrap ? 'quality-wrap 不存在：直播控制栏被回收了' : 'quality-wrap 存在但展开失败')
                + '）');
            return;
        }
        const target = pickLiveTarget(items);
        if (!target) {
            liveQ.failed = true;
            liveQ.changed = false;
            quietOff();
            closeLivePanel();
            return;
        }
        // 当前已经不比目标高（已经是目标或更低），就不动
        if (curQn && curQn.level <= target.qn.level) {
            liveQ.target = target;
            liveQ.changed = false;
            liveQ.failed = false;
            quietOff();
            closeLivePanel();
            return;
        }

        liveQ.target = target;
        liveQ.failed = false;
        const ok = await clickAndVerify(target, my);
        if (my != null && my !== liveQ.seq) return;   // 旧任务作废，收尾交给新任务
        liveQ.changed = !!ok;
        liveQ.failed = !ok;
        quietOff();
        closeLivePanel();
        if (ok) log('直播降档到 ' + target.text);
        else warn('降档未生效：' + target.text + '（该直播间可能限制切换）');
    }

    /** 在面板直接子级里按「去空白后的全文」找一行（用于「自动（1080P 原画）」这种非标准档位） */
    function findLiveRowByExactText(text) {
        const panel = livePanelEl();
        if (!panel) return null;
        const kids = panel.children;
        for (let i = 0; i < kids.length; i++) {
            const el = kids[i];
            if (el.hasAttribute(LIVE_SWITCH_ATTR) || el.hasAttribute(LIVE_NOTE_ATTR)) continue;
            if (sameQnText(el.textContent, text)) return el;
        }
        return null;
    }

    /** 找面板里「自动 / 智能」那一行（它的文案带后缀，例如「自动（1080P 原画）」） */
    function findLiveAutoRow() {
        const panel = livePanelEl();
        if (!panel) return null;
        const kids = panel.children;
        for (let i = 0; i < kids.length; i++) {
            const el = kids[i];
            if (el.hasAttribute(LIVE_SWITCH_ATTR) || el.hasAttribute(LIVE_NOTE_ATTR)) continue;
            if (/^(自动|智能)/.test((el.textContent || '').replace(/\s+/g, ''))) return el;
        }
        return null;
    }

    /** 点一个指定分辨率的档位并等它生效 */
    async function clickResAndWait(res, my) {
        await ensureLivePanelItems();
        if (my != null && my !== liveQ.seq) return false;
        const item = findLiveItemByRes(res);
        if (!item) return false;
        const before = readLiveLabel();
        clickElHard(item.el);
        await waitFor(() => (readLiveLabel() !== before ? true : null), 1100, 60);
        if (my != null && my !== liveQ.seq) return false;
        const settled = await waitLiveQualitySettled(my, 3000);
        if (my != null && my !== liveQ.seq) return false;
        if (!settled) return false;
        return resOfText(readLiveLabel()) === Number(res);
    }

    /** 清掉「开启前的原档位」记录 */
    function clearLiveSaved() {
        liveQ.saved = null;
        liveQ.savedAuto = false;
        liveQ.savedRes = 0;
    }

    /** 关闭：切回开启前的档位 */
    async function liveRestore(my) {
        const back = liveQ.saved;
        const backAuto = liveQ.savedAuto;
        const backResSaved = liveQ.savedRes;
        // 注意：原档位记录要等真正还原成功后才清。
        // 提前清掉的话，一旦这次被中断，下一次关闭就找不到该回到哪一档了。
        liveQ.target = null;
        liveQ.changed = false;
        liveQ.failed = false;
        if (!back) return;

        quietOn();
        // 先把标签恢复成真实档位名（撤销「原声」改写），再清掉 raw 属性。
        // 不清的话 applyLiveLabel 会用旧 raw 覆盖掉还原后的档位；
        // 只清不恢复的话，标签会一直停在「原声」。
        const labelEl = liveLabelEl();
        if (labelEl) {
            const raw = labelEl.getAttribute('data-bili-listen-raw');
            if (raw) labelEl.textContent = raw;
            labelEl.removeAttribute('data-bili-listen-raw');
        }
        // 先把自己藏起来的档位行放出来，否则可能点到 display:none 的行
        restoreLivePanel();

        const items = await ensureLivePanelItems();
        if (my != null && my !== liveQ.seq) return;
        if (!items.length) {
            quietOff();
            closeLivePanel();
            warn('拿不到清晰度列表，无法还原画质');
            return;
        }

        const backRes = resOfText(back) || backResSaved;

        // 原档位是「自动」：直接点回自动就完事，之后 B 站自己评估成什么档位随它去。
        // 不预先钉分辨率、不等待评估结果——那些等待既绕又容易和播放器的内部状态打架。
        if (backAuto) {
            let autoRow = findLiveAutoRow();
            if (!autoRow) {
                // 面板可能在刚才那一步被重建/收起，重开一次再找，别急着退化成固定档
                await ensureLivePanelItems();
                if (my != null && my !== liveQ.seq) return;
                autoRow = findLiveAutoRow();
            }
            if (autoRow) {
                // 必须校验结果：面板处于 quiet（opacity 0）时，B 站那一下点击可能没吃进去，
                // 不能因为「点了」就当作已经回到自动档。
                let restored = false;
                for (let i = 0; i < 2 && !restored; i++) {
                    clickElHard(autoRow);
                    restored = !!(await waitFor(() => {
                        // 标签更新比 .selected 慢，两个信号都认，别因标签滞后误判失败
                        if (/^(自动|智能)/.test(readLiveLabel())) return true;
                        const sel = document.querySelector('.quality-wrap .panel .list-it.selected');
                        if (sel && /^(自动|智能)/.test((sel.textContent || '').replace(/\s+/g, ''))) return true;
                        return null;
                    }, 1800, 60));
                    if (restored) {
                        // 在这里等官方那次「即将切换到…」真正完成，否则下一次开关会撞车
                        const settled = await waitLiveQualitySettled(my, 3000);
                        if (my != null && my !== liveQ.seq) return;
                        if (!settled) restored = false;
                    }
                    if (!restored) {
                        await sleep(200);
                        if (my != null && my !== liveQ.seq) return;
                        autoRow = findLiveAutoRow();
                        if (!autoRow) break;
                    }
                }
                if (restored) {
                    // 我们之前直接改过 textContent，B 站认为 DOM 已是最新值，
                    // 不会主动重绘；不等控制栏重建，自己把标签写成「自动」。
                    const lbl = liveLabelEl();
                    if (lbl) lbl.textContent = '自动';
                    clearLiveSaved();
                    quietOff();
                    closeLivePanel();
                    log('已还原为自动档');
                    return;
                }
                // 两次都没切过去：不要退化成固定档，也不要清掉原档位记录。
                // 否则这一次的「失败」会被当成新的正常状态，下次开关就把固定 720P
                // 当成原始档位，永远回不到自动。保留记录交给外层的有限次重试。
                warn('自动档没能点上，保留原档位记录等待重试');
                const curLbl = liveLabelEl();
                if (curLbl) curLbl.textContent = readLiveLabel().replace(/原声$/, '').trim() || curLbl.textContent;
                quietOff();
                closeLivePanel();
                return;
            }

            // 连「自动」这一行都找不到（这个直播间确实没有自动档），才固定回原分辨率
            if (backRes) {
                const ok = await clickResAndWait(backRes, my);
                if (my != null && my !== liveQ.seq) return;
                if (ok) {
                    const fixedLbl = liveLabelEl();
                    if (fixedLbl) fixedLbl.textContent = String(backRes) + 'P';
                    clearLiveSaved();
                }
                quietOff();
                closeLivePanel();
                if (ok) log('该直播间没有自动档，已固定回 ' + backRes + 'P');
                else warn('该直播间没有自动档，也没能切回 ' + backRes + 'P');
                return;
            }
        }

        let hit = findLiveItemByText(back);
        if (!hit) {
            const row = findLiveRowByExactText(back);
            if (row) hit = { el: row };
        }
        if (!hit) {
            clearLiveSaved();   // 原档位确实没了，别再拿它重试
            quietOff();
            closeLivePanel();
            warn('原档位已不可用：' + back);
            return;
        }

        const before = readLiveLabel();
        clickElHard(hit.el);
        await waitFor(() => (readLiveLabel() !== before ? true : null), 1100, 60);
        if (my != null && my !== liveQ.seq) return;

        // 普通档位也可能被切到别的分辨率（例如原档位已下架），兜底校验一次
        if (backRes && resOfText(readLiveLabel()) !== backRes) {
            await clickResAndWait(backRes, my);
            if (my != null && my !== liveQ.seq) return;
        }

        // 同上：DOM 被我们改过，B 站不会主动重绘，自己写成正确的档位名
        const lbl = liveLabelEl();
        if (lbl) lbl.textContent = back;
        clearLiveSaved();
        quietOff();
        closeLivePanel();
        log('直播画质已还原：' + back);
    }

    function liveQualityApply(on) {
        if (!page.isLive) return;
        const my = ++liveQ.seq;
        liveQ.busy = true;
        liveQ.noWrap = false;
        syncUI();           // 立刻把按钮置为禁用态
        keepAliveStart();   // 操作期间别让控制栏被回收
        const job = on ? liveDowngrade(my) : liveRestore(my);
        job.catch((e) => warn('直播画质联动失败', e)).then(() => {
            // 期间又切了一次：收尾交给最新那次，避免旧任务把 busy 提前放掉
            if (my !== liveQ.seq) return;
            keepAliveStop();
            quietOff();   // 兜底：中途抛异常时别把面板永久藏住
            liveQ.busy = false;
            liveQ.needApply = false;
            syncUI();           // 切换结束，解除禁用
            applyLiveLabel();
            ensureLiveQualityPanel();

            // 切换期间的点击直接忽略，不排队；避免早先的点击在官方切完后被补做
            liveQ.queued = null;

            // 已经关掉、但原档位记录还在（说明还原没走完）→ 有限次重试。
            // 上限 2 次，避免档位真的下架时无限循环。
            if (!state.on && liveQ.saved != null && liveQ.retry < 2) {
                liveQ.retry++;
                log('还原未完成，重试 ' + liveQ.retry + '/2');
                setTimeout(() => {
                    if (!state.on && !liveQ.busy) liveQualityApply(false);
                }, 600);
                return;
            }
            liveQ.retry = 0;
        });
    }

    /** 把「720P 超清」改写成「720P 原声」，幂等 */
    function toLiveYuanSheng(raw) {
        const t = String(raw || '').replace(/\s+/g, ' ').trim();
        if (!t) return '';
        const m = t.match(/(\d{3,4})\s*[Pp]/);
        let res = m ? m[1] : '';
        if (!res) {
            const v = document.querySelector('#live-player video');
            const h = v && v.videoHeight ? Math.round(v.videoHeight) : 0;
            if (h) res = String(h);
        }
        return (res ? res + 'P ' : '') + '原声';
    }

    function applyLiveLabel() {
        const el = liveLabelEl();
        if (!el) return;
        const cur = (el.textContent || '').trim();

        if (!state.on) {
            const raw = el.getAttribute('data-bili-listen-raw');
            if (raw != null) {
                // 只有还停在我们改写的「…原声」上才还原；
                // 若播放器已经把真实档位写回来了，就别拿旧值盖掉它
                if (/原声$/.test(cur) && cur !== raw) el.textContent = raw;
                el.removeAttribute('data-bili-listen-raw');
            }
            return;
        }
        if (liveQ.busy) return;   // 切换过程中别插嘴，否则校验会失败

        let raw = el.getAttribute('data-bili-listen-raw');
        if (!/原声$/.test(cur)) {
            // 播放器重写过了（切档 / 断流重连），以它为准
            raw = cur;
            el.setAttribute('data-bili-listen-raw', cur);
        }
        if (raw == null) raw = cur;
        const next = toLiveYuanSheng(raw);
        if (next && next !== cur) el.textContent = next;
    }

    /* ---- 面板改造：保留主线，插入开关与说明，隐藏档位与画质增强 ---- */

    /**
     * 清晰度面板里的滑块是「记忆听！」，不是「听！」本身。
     * 听模式由底栏那个文字按钮控制；这里只决定换视频/换直播间时要不要保留状态。
     */
    function buildLiveSwitchRow() {
        // 直播页没有加载 .bui-switch 那套样式，用它只会得到一个原生 checkbox，
        // 所以这里自带完整结构，做成和设置里一样的胶囊滑块。
        const row = document.createElement('div');
        row.className = 'bili-listen-live-switch';
        row.setAttribute(LIVE_SWITCH_ATTR, '1');
        row.setAttribute('role', 'switch');
        row.setAttribute('aria-checked', state.memory ? 'true' : 'false');
        if (state.memory) row.classList.add('is-on');
        row.innerHTML = '<span class="bili-listen-live-switch-name">记忆听！'
            + '<span class="bili-listen-help" role="img" aria-label="说明">'
            + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">'
            + '<circle cx="8" cy="8" r="6.4" stroke="currentColor" stroke-width="1.2"/>'
            + '<text x="8" y="11.3" text-anchor="middle" font-size="8.5" fill="currentColor">?</text>'
            + '</svg>'
            + '<span class="bili-listen-help-tip">开启后，换到别的直播间或视频时仍保持「听！」；关闭则每次默认不开启。</span>'
            + '</span></span>'
            + '<span class="bili-listen-live-switch-track"><i></i></span>';

        // 点问号只是看说明，别把开关也一起切了
        const help = row.querySelector('.bili-listen-help');
        if (help) {
            ['click', 'pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach((t) => {
                help.addEventListener(t, (e) => { e.preventDefault(); e.stopPropagation(); });
            });
            // CSS :hover 之外再挂一层，保证任何情况下悬停都能出提示
            const tip = help.querySelector('.bili-listen-help-tip');
            if (tip) {
                help.addEventListener('pointerenter', () => tip.classList.add('is-show'));
                help.addEventListener('mouseenter', () => tip.classList.add('is-show'));
                help.addEventListener('pointerleave', () => tip.classList.remove('is-show'));
                help.addEventListener('mouseleave', () => tip.classList.remove('is-show'));
            }
        }

        row.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setMemory(!state.memory);
        });
        ['pointerdown', 'mousedown', 'mouseup', 'dblclick'].forEach((t) => {
            row.addEventListener(t, (e) => e.stopPropagation());
        });
        return row;
    }

    function buildLiveNote() {
        const box = document.createElement('div');
        box.className = 'bili-listen-live-note';
        box.setAttribute(LIVE_NOTE_ATTR, '1');
        return box;
    }

    function hideLiveRow(el) {
        if (!el || !el.style) return;
        if (el.getAttribute('data-bili-listen-old-display') == null) {
            el.setAttribute('data-bili-listen-old-display', el.style.display || '');
        }
        if (el.style.display !== 'none') el.style.display = 'none';
    }

    function findLiveRowByText(panel, re) {
        const kids = panel.children;
        for (let i = 0; i < kids.length; i++) {
            const t = (kids[i].textContent || '').replace(/\s+/g, '');
            if (re.test(t)) return kids[i];
        }
        return null;
    }

    function restoreLivePanel() {
        const panel = livePanelEl();
        if (panel) {
            const hidden = panel.querySelectorAll('[data-bili-listen-old-display]');
            for (let i = 0; i < hidden.length; i++) {
                const el = hidden[i];
                el.style.display = el.getAttribute('data-bili-listen-old-display') || '';
                el.removeAttribute('data-bili-listen-old-display');
            }
        }
        document.querySelectorAll('[' + LIVE_SWITCH_ATTR + ']').forEach((el) => el.remove());
        document.querySelectorAll('[' + LIVE_NOTE_ATTR + ']').forEach((el) => el.remove());
    }

    /** 面板内容宽度（去掉自身左右内边距）；量不到返回 0 */
    function panelContentWidth(panel) {
        try {
            const cs = getComputedStyle(panel);
            const pl = parseFloat(cs.paddingLeft) || 0;
            const pr = parseFloat(cs.paddingRight) || 0;
            const w = panel.clientWidth - pl - pr;
            return w > 0 ? Math.round(w) : 0;
        } catch (e) { return 0; }
    }

    function ensureLiveQualityPanel() {
        if (!state.on) { restoreLivePanel(); return; }
        if (liveQ.busy) return;

        const panel = livePanelEl();
        if (!panel) return;

        let row = panel.querySelector('[' + LIVE_SWITCH_ATTR + ']');

        // 面板宽度是「跟着内容走」的：先趁档位行还看得见量一次，
        // 之后用像素锁住，否则插进去的说明块会把整个面板挤成一条竖线。
        if (!row) {
            const w = panelContentWidth(panel);
            if (w) liveQ.panelW = w;
        }
        if (!liveQ.panelW) return;   // 量不到（面板没展开）就先不改，等它展开再说

        // 1) 只隐藏真正的画质档位行，主线/线路项必须留着。
        //    不能再用 :scope > .list-it 一刀切：线路子项也可能复用 .list-it，
        //    那样点「主线」后线路会被我们藏掉，表现为说明瞬间盖回、切不了线路。
        listLiveQualityItems().forEach((it) => hideLiveRow(it.el));
        const listIts = panel.querySelectorAll(':scope > .list-it');
        for (let i = 0; i < listIts.length; i++) {
            const t = (listIts[i].textContent || '').replace(/\s+/g, '');
            if (parseLiveQn(t) || /^(画质增强|画质提升|自动|智能)/.test(t)) hideLiveRow(listIts[i]);
        }

        // 2) 主线（线路切换）保留，说明文字接在它后面，滑块排在说明下面
        const mainline = panel.querySelector(':scope > .line-wrap') || findLiveRowByText(panel, /主线|线路/);

        let note = panel.querySelector('[' + LIVE_NOTE_ATTR + ']');
        if (!note) {
            note = buildLiveNote();
            if (mainline && mainline.parentElement === panel) panel.insertBefore(note, mainline.nextSibling);
            else panel.insertBefore(note, panel.firstChild);
        }
        note.style.width = liveQ.panelW + 'px';

        row = panel.querySelector('[' + LIVE_SWITCH_ATTR + ']');
        if (!row) {
            row = buildLiveSwitchRow();
            // 顺序：主线 → 说明 → 「记忆听！」滑块
            if (note.nextSibling) panel.insertBefore(row, note.nextSibling);
            else panel.appendChild(row);
        }
        row.style.width = liveQ.panelW + 'px';

        // 3) 说明文案跟随实际档位（没降成功就不说「已降到」）
        const name = (liveQ.target && liveQ.target.text) || readLiveLabel() || '当前档位';
        let text;
        if (liveQ.failed) {
            text = '直播是音视频混流，无法只下载音频。自动降档没生效（没找到可用档位或被 B 站拨回）：画面已隐藏，声音保持原码率。';
        } else if (liveQ.changed) {
            text = '直播是音视频混流，无法只下载音频。已自动降到 ' + name + '：声音保持原码率，画面不再渲染，省下的是带宽与解码开销。';
        } else {
            text = '直播是音视频混流，无法只下载音频。已锁定 ' + name + '（该直播间没有更低的可选档位）：声音保持原码率，画面不再渲染。';
        }
        if (note.textContent !== text) note.textContent = text;
    }

    /* ---------- 设置菜单「记忆听！」 ---------- */

    /**
     * 完全照搬官方开关行的 DOM：
     *   div.bui.bui-switch > div.bui-area > input.bui-switch-input(:checked 驱动样式)
     *                                          + label.bui-switch-label
     * 这样开关的开/关外观、行高、hover 全部由 B 站自己的 CSS 负责，无需我们仿造。
     */
    function buildMemoryItem() {
        const row = document.createElement('div');
        row.className = 'bpx-player-ctrl-setting-memory bui bui-switch';
        row.setAttribute(MEM_ATTR, '1');
        row.innerHTML = '<div class="bui-area">'
            + '<input class="bui-switch-input" type="checkbox" aria-label="记忆听！">'
            + '<label class="bui-switch-label">'
            + '<span class="bui-switch-name">记忆听！</span>'
            + '<span class="bui-switch-body"><span class="bui-switch-dot"><span></span></span></span>'
            + '</label>'
            + '</div>';

        const input = row.querySelector('.bui-switch-input');
        input.checked = !!state.memory;
        input.addEventListener('change', () => setMemory(input.checked));
        // 阻止冒泡，避免设置面板被外层的「点击空白关闭」逻辑关掉
        ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick'].forEach((t) => {
            row.addEventListener(t, (e) => e.stopPropagation());
        });
        return row;
    }

    /** 官方开关所在的左栏（.bpx-player-ctrl-setting-menu-left），失败再逐级退回整个面板 */
    const MENU_SELECTORS = [
        '.bpx-player-ctrl-setting-menu-left',
        '.bpx-player-ctrl-setting-menu .bui-panel-item-active',
        '.bpx-player-ctrl-setting-menu',
        '[class*="ctrl-setting-menu"]',
    ];

    function findSettingColumn() {
        const root = document.getElementById('bilibili-player')
            || document.getElementById('live-player')
            || document.querySelector('.web-player')
            || document.querySelector('.bpx-player-container');
        if (!root) return null;
        for (let i = 0; i < MENU_SELECTORS.length; i++) {
            const el = root.querySelector(MENU_SELECTORS[i]);
            if (el) return el;
        }
        return null;
    }

    function ensureMemoryItem() {
        const existing = document.querySelector('[' + MEM_ATTR + ']');
        if (existing && existing.isConnected) { UI.memItem = existing; syncUI(); return; }
        const col = findSettingColumn();
        if (!col) return;
        const row = buildMemoryItem();
        // 插在「更多播放设置」前面，跟其它开关行排在一起
        const more = col.querySelector('.bpx-player-ctrl-setting-more');
        if (more && more.parentElement === col) col.insertBefore(row, more);
        else col.appendChild(row);
        UI.memItem = row;
        syncUI();
        log('已挂载「记忆听！」设置项');
    }

    /* ---------- 状态同步 ---------- */

    /**
     * 点播全屏/网页全屏时 B 站会放大底栏字号、改变行高，
     * 这里直接读旁边官方清晰度控件的计算值套到「听！」上。
     */
    function syncButtonMetrics() {
        if (page.isLive) return;
        const btn = UI.btn;
        if (!btn || !btn.isConnected) return;
        const q = document.querySelector('.bpx-player-ctrl-quality');
        if (!q) return;
        try {
            const ref = q.querySelector('.bpx-player-ctrl-quality-result-name') || q;
            const rs = getComputedStyle(ref);
            const qs = getComputedStyle(q);
            const fs = parseFloat(rs.fontSize) || 14;
            const qh = parseFloat(qs.height) || 22;
            const lh = (rs.lineHeight && rs.lineHeight !== 'normal') ? rs.lineHeight : (qh + 'px');
            btn.style.setProperty('--bl-fs', fs + 'px');
            btn.style.setProperty('--bl-lh', lh);
            btn.style.setProperty('--bl-h', qh + 'px');
        } catch (e) { /* ignore */ }
    }

    function syncUI() {
        const btn = UI.btn;
        if (btn && btn.isConnected) {
            btn.classList.toggle('is-on', state.on);
            btn.classList.toggle('is-memory', !!state.memory);
            btn.setAttribute('aria-pressed', state.on ? 'true' : 'false');
            // 直播切换画质期间禁用，防止和 B 站官方的异步切换撞车
            btn.classList.toggle('is-busy', !!(page.isLive && liveQ.busy));
            btn.setAttribute('aria-disabled', (page.isLive && liveQ.busy) ? 'true' : 'false');
        }
        const item = UI.memItem;
        if (item && item.isConnected) {
            const input = item.querySelector('.bui-switch-input');
            if (input && input.checked !== state.memory) input.checked = !!state.memory;
        }
        // 直播清晰度面板里的滑块是「记忆听！」，同步的是 memory 而不是 on
        const liveSwitch = document.querySelector('[' + LIVE_SWITCH_ATTR + ']');
        if (liveSwitch) {
            liveSwitch.classList.toggle('is-on', state.memory);
            liveSwitch.setAttribute('aria-checked', state.memory ? 'true' : 'false');
        }
        syncButtonMetrics();
    }

    /* ---------- 开关动作 ---------- */

    function setOn(on, opts) {
        opts = opts || {};
        // 直播切画质是异步流程，B 站还会弹「清晰度即将切换至…」，
        // 必须等它真正切完再响应下一次点击。这里直接忽略，不排队，
        // 避免用户早先的点击在切换完成后被补做、再次撞上官方切换。
        if (page.isLive && (liveQ.busy || liveSwitchPending()) && !opts.force) {
            log('画质切换中，忽略本次点击');
            return;
        }
        const changed = state.on !== on;
        state.on = !!on;
        if (state.memory) store.set(KEY_STATE, state.on ? '1' : '0');

        // 进出听模式都是重新取码率的边界：尤其退出后手动切了清晰度，
        // 再开启时必须从新的音频分片重新取值，不能沿用上一次的锁定值。
        if (changed) {
            lastMeta.activeAudioId = 0;
            setAudioKbps(0, '听模式切换');
            officialAudioKbps = 0;
            lastOfficialAudioScanAt = 0;
            audioKbpsHoldUntil = Date.now() + 1200;
        }

        applyHide();
        ensureCover();
        applyVideoQualityLabel();
        syncUI();
        if (!changed || opts.silent) return;

        // 直播：混流无法只拉音频，改走「藏画面 + 降档 + 原声标签」
        if (page.isLive) {
            liveQualityApply(state.on);
            return;
        }
        reinit(state.on ? 'enter' : 'exit');
    }

    function setMemory(v) {
        state.memory = !!v;
        store.set(KEY_MEMORY, state.memory ? '1' : '0');
        if (state.memory) store.set(KEY_STATE, state.on ? '1' : '0');
        syncUI();
        log('记忆听！=' + state.memory);
    }

    /* ============================================================
     * 8. 路由（SPA）与幂等补挂
     * ============================================================ */

    function tick() {
        if (!document.body) return;
        ensureStyle();
        applyHide();
        ensureButton();
        ensureMemoryItem();
        ensureCover();

        if (!page.isLive) {
            applyVideoQualityLabel();
            return;
        }
        if (!isLiveRoomPage()) return;   // 首页预览播放器不做直播画质联动
        applyLiveLabel();
        ensureLiveQualityPanel();

        // 自愈：关闭状态下，底栏文字必须和列表里 .selected 的那一行一致。
        // 快速切换会留下「底栏=自动、列表=720P 超清」这种过期状态，
        // 下一次开启若再拿底栏当原档位，就会把真正的「自动」彻底丢掉。
        if (!state.on && !liveQ.busy) {
            const lbl = liveLabelEl();
            const sel = document.querySelector('.quality-wrap .panel .list-it.selected');
            const curText = lbl ? (lbl.textContent || '') : '';
            const staleYuanSheng = /原声$/.test(curText);
            const staleAuto = /^(自动|智能)/.test(curText) && sel
                && !/^(自动|智能)/.test((sel.textContent || '').replace(/\s+/g, ''));
            if (lbl && (staleYuanSheng || staleAuto)) {
                const raw = lbl.getAttribute('data-bili-listen-raw');
                const v = document.querySelector('#live-player video');
                const h = v && v.videoHeight ? Math.round(v.videoHeight) : 0;
                const want = staleAuto
                    ? (sel ? sel.textContent.trim() : (h ? h + 'P' : null))
                    : (raw || liveQ.saved || (h ? h + 'P' : null));
                if (want) {
                    lbl.textContent = want;
                    lbl.removeAttribute('data-bili-listen-raw');
                    log('已修正残留标签 → ' + want);
                }
            }
        }

        // 换直播间后（记忆开启时）重新降档一次
        if (state.on && liveQ.needApply && !liveQ.busy && readLiveLabel()) {
            liveQ.needApply = false;
            liveQualityApply(true);
        }
    }

    function scheduleTick(delay) {
        if (UI.scheduled) return;
        UI.scheduled = true;
        setTimeout(() => { UI.scheduled = false; tick(); }, delay || 220);
    }

    let lastKey = null;

    function onRoute() {
        const k = contentKey();
        if (k === lastKey) return;
        const first = lastKey === null;
        lastKey = k;
        if (first) return;
        log('内容切换', k);

        // 换直播间/换视频：上一个内容的档位记录必须清掉，否则会拿旧档位去还原
        liveQ.saved = null;
        liveQ.target = null;
        liveQ.needApply = false;
        liveQ.changed = false;
        liveQ.failed = false;
        liveQ.savedAuto = false;
        liveQ.savedRes = 0;
        liveQ.queued = null;
        liveQ.panelW = 0;   // 新房间的面板宽度要重新量

        // 换内容后音频轨 id / 码率都要重新识别
        lastMeta.activeAudioId = 0;
        setAudioKbps(0, '内容切换');
        officialAudioKbps = 0;
        lastOfficialAudioScanAt = 0;
        audioKbpsHoldUntil = Date.now() + 1200;

        // 默认不记忆：换视频/换直播间一律回到关闭态
        const want = state.memory ? state.on : false;
        if (state.on !== want) {
            state.on = want;
            if (state.memory) store.set(KEY_STATE, want ? '1' : '0');
            applyHide();
            syncUI();
        }
        // 记忆开启且仍然在听模式：新直播间要重新降档（等播放器把清晰度渲染出来）
        if (page.isLive && state.on) liveQ.needApply = true;
        scheduleTick(320);
    }

    (function hookHistory() {
        ['pushState', 'replaceState'].forEach((m) => {
            const raw = history[m];
            if (typeof raw !== 'function') return;
            history[m] = function () {
                const r = raw.apply(this, arguments);
                try { onRoute(); } catch (e) { warn('onRoute 失败', e); }
                return r;
            };
        });
        window.addEventListener('popstate', () => setTimeout(() => { try { onRoute(); } catch (e) { /* ignore */ } }, 0));
    })();

    /* ============================================================
     * 9. 启动
     * ============================================================ */

    function boot() {
        if (!document.body) { setTimeout(boot, 60); return; }
        ensureStyle();
        applyHide();
        hookVideoQualitySwitch();
        lastKey = contentKey();
        tick();

        // 幂等补挂：播放器重建（全屏/切清晰度/切视频）时会替换节点
        try {
            const mo = new MutationObserver(() => {
                // 关键：按钮缺失时「同步」补挂。MutationObserver 回调在本轮微任务里执行、
                // 早于渲染帧，所以能和播放器控制栏出现在同一帧，不用等防抖。
                if (!UI.btn || !UI.btn.isConnected) { tick(); return; }

                // 切清晰度时播放器会重建节点，封面可能被一起删掉，
                // 这里同步补回来，避免第一次重建期间露出黑屏/画面。
                if (!page.isLive && videoQ.busySwitch) {
                    ensureCover();
                    if (!document.getElementById(SWITCH_ID)) showSwitchOverlay();
                }

                // 点播底栏标签：B 站自己改写后同步回「码率(分辨率)」格式
                if (!page.isLive && isOn() && !videoQ.busySwitch) {
                    const vb = document.querySelector('.bpx-player-ctrl-quality-result-name');
                    if (vb && !/^\d+Kbps\(\d{3,4}P\)$/.test(vb.textContent || '')) applyVideoQualityLabel();
                }

                // 直播：B 站写标签/面板后，我们在同一个微任务里改掉，
                // 早于浏览器绘制，用户看不到「720P 超清 → 720P 原声」的那一帧。
                if (page.isLive && isLiveRoomPage() && state.on && !liveQ.busy) {
                    // 弹幕节点每秒变动几百次，先做一次便宜的判断再决定是否改写标签
                    const lbl = liveLabelEl();
                    if (lbl && !/原声$/.test(lbl.textContent || '')) applyLiveLabel();
                    const panel = livePanelEl();
                    if (panel && !panel.querySelector('[' + LIVE_SWITCH_ATTR + ']')
                        && panel.querySelector(':scope > .list-it')) {
                        ensureLiveQualityPanel();
                    }
                }

                // 按钮已在位，只在设置项缺失/播放器重排时低频兜一下，避免播放时抖动
                scheduleTick(page.isLive ? 80 : 240);
            });
            // characterData：有些重绘是直接改 text node 的 nodeValue，不产生 childList 变动
            mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        } catch (e) { warn('MutationObserver 不可用', e); }

        document.addEventListener('fullscreenchange', () => scheduleTick(120));
        document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleTick(200); });

        // 极轻量安全网：只做 isConnected 判断，不做任何样式/查询工作
        setInterval(() => {
            if (document.hidden) return;
            if (!UI.btn || !UI.btn.isConnected || !UI.memItem || !UI.memItem.isConnected) scheduleTick(0);
        }, 2500);

        log('已启动：' + contentKey() + ' | memory=' + state.memory + ' | on=' + state.on);
    }

    boot();
})();
