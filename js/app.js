/* ニコ動コメントプレイヤー Web版 メインアプリ */
(function () {
    'use strict';

    const { CommentRenderer } = window.NicoOverlay;
    const { loadCommentFile, CommentParseError } = window.NicoParser;

    const VIDEO_EXTS = ['mp4', 'webm', 'mkv', 'mov', 'm4v', 'avi', 'flv'];
    const COMMENT_EXTS = ['json', 'xml'];
    const SPEED_STEPS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];

    // ------------------------------------------------------------------ DOM
    const $ = (id) => document.getElementById(id);
    const playerEl = $('player');
    const stage = $('stage');
    const video = $('video');
    const overlayCanvas = $('overlay');
    const overlayCtx = overlayCanvas.getContext('2d');
    const emptyHint = $('empty-hint');
    const seekSlider = $('seek');
    const lblTime = $('lbl-time');
    const btnPlay = $('btn-play');
    const btnOpenVideo = $('btn-open-video');
    const btnOpenComment = $('btn-open-comment');
    const btnExport = $('btn-export');
    const chkComments = $('chk-comments');
    const volumeSlider = $('volume');
    const btnMute = $('btn-mute');
    const fontSizeInput = $('font-size');
    const btnSpeed = $('btn-speed');
    const btnFull = $('btn-full');
    const lblStatus = $('lbl-status');
    const fileVideoInput = $('file-video');
    const fileCommentInput = $('file-comment');
    const exportModal = $('export-modal');
    const exportBar = $('export-bar');
    const exportText = $('export-text');
    const btnExportCancel = $('btn-export-cancel');
    const toastEl = $('toast');

    // ------------------------------------------------------------------ 状態
    const renderer = new CommentRenderer(32);
    renderer.enabled = true;

    let hasVideo = false;
    let videoFile = null;
    let videoUrl = null;
    let videoName = '';
    let commentSet = null;
    let baseFontPx = 32;
    let volume = 80;
    let muted = false;
    let speedIndex = SPEED_STEPS.indexOf(1.0);
    let commentsEnabled = true;
    let fontSizeTimer = null;

    let stageW = 1;
    let stageH = 1;
    let lastRenderedTime = -1;
    let dirty = true;
    let seeking = false;
    let exporting = false;
    let cancelRef = null;
    let toastTimer = null;

    // ------------------------------------------------------------------ 音声ルーター
    const audioRouter = {
        video: video,
        ctx: null,
        source: null,
        monitorGain: null,
        volume: 0.8,
        muted: false,
        monitoring: true,
        failed: false,

        ensure: function () {
            if (this.ctx) {
                if (this.ctx.state === 'suspended') {
                    this.ctx.resume().catch(function () {});
                }
                return true;
            }
            if (this.failed) {
                return false;
            }
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) {
                this.failed = true;
                return false;
            }
            try {
                // 要素側は常に最大音量・非ミュートにし、音量はゲインノードで制御する
                video.volume = 1.0;
                video.muted = false;
                this.ctx = new AC();
                this.source = this.ctx.createMediaElementSource(video);
                this.monitorGain = this.ctx.createGain();
                this.source.connect(this.monitorGain);
                this.monitorGain.connect(this.ctx.destination);
                this._applyGain();
                if (this.ctx.state === 'suspended') {
                    this.ctx.resume().catch(function () {});
                }
                return true;
            } catch (err) {
                this.failed = true;
                this.ctx = null;
                this.source = null;
                this.monitorGain = null;
                return false;
            }
        },

        _applyGain: function () {
            if (this.monitorGain) {
                this.monitorGain.gain.value = this.monitoring && !this.muted ? this.volume : 0;
            }
        },

        setVolume: function (vol01, isMuted) {
            this.volume = vol01;
            this.muted = isMuted;
            if (this.ctx) {
                this._applyGain();
            } else {
                video.volume = vol01;
                video.muted = isMuted;
            }
        },

        setActive: function (active) {
            this.monitoring = active;
            this._applyGain();
        },

        beginCapture: function () {
            if (!this.ensure() || !this.ctx) {
                return null;
            }
            const dest = this.ctx.createMediaStreamDestination();
            this.source.connect(dest);
            const src = this.source;
            const ctxRef = this.ctx;
            let ended = false;
            return {
                track: dest.stream.getAudioTracks()[0],
                end: function () {
                    if (ended) {
                        return;
                    }
                    ended = true;
                    try {
                        src.disconnect(dest);
                    } catch (err) {
                        /* ignore */
                    }
                    try {
                        dest.stream.getTracks().forEach(function (t) {
                            t.stop();
                        });
                    } catch (err) {
                        /* ignore */
                    }
                },
            };
        },
    };

    // ------------------------------------------------------------------ ユーティリティ
    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function fmt(ms) {
        if (!ms || ms <= 0) {
            return '00:00';
        }
        const total = Math.floor(ms / 1000);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const seconds = total % 60;
        if (hours) {
            return hours + ':' + pad2(minutes) + ':' + pad2(seconds);
        }
        return pad2(minutes) + ':' + pad2(seconds);
    }

    function extOf(name) {
        const idx = name.lastIndexOf('.');
        return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
    }

    function baseNameOf(name) {
        const idx = name.lastIndexOf('.');
        return idx > 0 ? name.slice(0, idx) : name;
    }

    function durationMs() {
        const d = video.duration;
        return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : 0;
    }

    function showToast(text, isError, duration) {
        toastEl.textContent = text;
        toastEl.classList.toggle('error', !!isError);
        toastEl.classList.add('show');
        if (toastTimer !== null) {
            clearTimeout(toastTimer);
        }
        toastTimer = setTimeout(function () {
            toastEl.classList.remove('show');
            toastTimer = null;
        }, duration || 5000);
    }

    function updateStatus() {
        const parts = [];
        if (hasVideo) {
            parts.push(videoName || '動画');
        }
        if (commentSet) {
            parts.push('コメント ' + commentSet.comments.length + ' 件');
        }
        if (!parts.length) {
            parts.push('「動画を開く」「JSON/XMLを開く」でファイルを選択（動画とコメントを一緒にドラッグ＆ドロップすると自動でペア読み込み）');
        }
        lblStatus.textContent = parts.join('  |  ');
    }

    function updateExportButton() {
        btnExport.disabled = !(hasVideo && commentSet) || exporting;
    }

    function updatePlayButton() {
        const playing = !video.paused && !video.ended;
        btnPlay.textContent = playing ? '⏸' : '▶';
        btnPlay.setAttribute('aria-label', playing ? '一時停止' : '再生');
    }

    function updateMuteIcon() {
        const isMuted = muted || volume === 0;
        btnMute.textContent = isMuted ? '🔇' : '🔊';
        btnMute.classList.toggle('active', muted);
        btnMute.title = muted ? '消音解除 (M)' : '消音 (M)';
    }

    function updateTimeLabel(posMs, durMs) {
        lblTime.textContent = fmt(posMs) + ' / ' + fmt(durMs);
    }

    // ------------------------------------------------------------------ 描画
    function updateVideoRect() {
        if (!hasVideo || !video.videoWidth || !video.videoHeight) {
            renderer.setVideoRect({ x: 0, y: 0, width: stageW, height: stageH });
            return;
        }
        const scale = Math.min(stageW / video.videoWidth, stageH / video.videoHeight);
        const w = video.videoWidth * scale;
        const h = video.videoHeight * scale;
        renderer.setVideoRect({
            x: (stageW - w) / 2,
            y: (stageH - h) / 2,
            width: w,
            height: h,
        });
    }

    function resizeStage() {
        const rect = stage.getBoundingClientRect();
        const cssW = Math.max(1, Math.round(rect.width));
        const cssH = Math.max(1, Math.round(rect.height));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const pixelW = Math.max(1, Math.round(cssW * dpr));
        const pixelH = Math.max(1, Math.round(cssH * dpr));
        if (overlayCanvas.width !== pixelW || overlayCanvas.height !== pixelH) {
            overlayCanvas.width = pixelW;
            overlayCanvas.height = pixelH;
        }
        overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        stageW = cssW;
        stageH = cssH;
        updateVideoRect();
        dirty = true;
    }

    function renderPreview(timeMs) {
        overlayCtx.save();
        overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
        overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
        overlayCtx.restore();
        renderer.setTime(timeMs);
        renderer.setCommentsEnabled(commentsEnabled);
        renderer.render(overlayCtx);
    }

    function tick() {
        requestAnimationFrame(tick);
        if (exporting) {
            return;
        }
        const durMs = durationMs();
        if (!seeking) {
            const curMs = Math.max(0, Math.trunc(video.currentTime * 1000));
            if (document.activeElement !== seekSlider || hasVideo) {
                seekSlider.max = String(Math.max(0, durMs));
                if (!seeking) {
                    seekSlider.value = String(Math.min(curMs, Math.max(0, durMs)));
                }
            }
            updateTimeLabel(curMs, durMs);
        }
        if (!hasVideo) {
            if (lastRenderedTime !== -2 || dirty) {
                lastRenderedTime = -2;
                dirty = false;
                renderPreview(0);
            }
            return;
        }
        const tMs = Math.trunc(video.currentTime * 1000);
        if (tMs !== lastRenderedTime || dirty) {
            lastRenderedTime = tMs;
            dirty = false;
            renderPreview(tMs);
        }
    }

    // ------------------------------------------------------------------ ファイル
    async function openVideoFile(file, opts) {
        if (!file) {
            return;
        }
        const autoPlay = !opts || opts.autoplay !== false;
        if (videoUrl) {
            URL.revokeObjectURL(videoUrl);
            videoUrl = null;
        }
        videoUrl = URL.createObjectURL(file);
        videoFile = file;
        videoName = file.name;
        hasVideo = true;
        if (emptyHint) {
            emptyHint.classList.add('hidden');
        }
        video.src = videoUrl;
        video.load();
        updateStatus();
        updateExportButton();
        updatePlayButton();
        dirty = true;
        if (autoPlay) {
            audioRouter.ensure();
            try {
                await video.play();
            } catch (err) {
                /* 自動再生がブロックされた場合はユーザー操作で再生 */
            }
        }
    }

    async function loadCommentFileAndApply(file) {
        try {
            const set = await loadCommentFile(file);
            commentSet = set;
            renderer.setComments(set.comments);
            dirty = true;
            if (set.warnings && set.warnings.length) {
                showToast(set.warnings[0], false, 12000);
            }
            updateStatus();
            updateExportButton();
            return set;
        } catch (err) {
            const msg = err instanceof CommentParseError ? err.message : (err && err.message ? err.message : String(err));
            showToast('コメントファイルを読み込めません: ' + msg, true, 9000);
            return null;
        }
    }

    function openVideoDialog() {
        fileVideoInput.click();
    }

    function openCommentDialog() {
        fileCommentInput.click();
    }

    async function handleFileList(files) {
        const list = Array.from(files || []);
        if (!list.length) {
            return;
        }
        const vFile = list.find(function (f) {
            return VIDEO_EXTS.indexOf(extOf(f.name)) >= 0 || (f.type && f.type.indexOf('video/') === 0);
        });
        const cFiles = list.filter(function (f) {
            return COMMENT_EXTS.indexOf(extOf(f.name)) >= 0;
        });
        if (vFile && cFiles.length) {
            // 動画と同じベース名のコメントを優先
            const base = baseNameOf(vFile.name);
            const cFile = cFiles.find(function (f) {
                return baseNameOf(f.name) === base;
            }) || cFiles[0];
            await openVideoFile(vFile, { autoplay: false });
            video.pause();
            await loadCommentFileAndApply(cFile);
            dirty = true;
        } else if (vFile) {
            await openVideoFile(vFile);
        } else if (cFiles.length) {
            await loadCommentFileAndApply(cFiles[0]);
        } else {
            showToast('対応していないファイル形式です（動画: mp4/webm/mkv 等、コメント: json/xml）', true, 7000);
        }
    }

    // ------------------------------------------------------------------ 再生操作
    function togglePlay() {
        if (!hasVideo) {
            openVideoDialog();
            return;
        }
        audioRouter.ensure();
        if (video.paused || video.ended) {
            if (video.ended) {
                video.currentTime = 0;
            }
            const p = video.play();
            if (p && p.catch) {
                p.catch(function (err) {
                    showToast('再生できません: ' + (err && err.message ? err.message : err), true);
                });
            }
        } else {
            video.pause();
        }
    }

    function seekBy(deltaMs) {
        if (!hasVideo) {
            return;
        }
        const dur = durationMs();
        let target = Math.max(0, Math.trunc(video.currentTime * 1000) + deltaMs);
        if (dur > 0) {
            target = Math.min(target, Math.max(0, dur - 250));
        }
        const targetSec = target / 1000;
        try {
            video.currentTime = targetSec;
        } catch (err) {
            /* ignore */
        }
        renderer.setTime(target);
        dirty = true;
        updateTimeLabel(target, dur);
        if (seeking) {
            seekSlider.value = String(target);
        }
    }

    function applyAudio() {
        audioRouter.setVolume(volume / 100, muted);
        updateMuteIcon();
    }

    function setVolume(value) {
        volume = Math.max(0, Math.min(100, Math.round(value)));
        volumeSlider.value = String(volume);
        if (volume > 0 && muted) {
            muted = false;
        }
        applyAudio();
    }

    function changeVolume(delta) {
        setVolume(volume + delta);
    }

    function toggleMute() {
        muted = !muted;
        applyAudio();
    }

    function cycleSpeed() {
        speedIndex = (speedIndex + 1) % SPEED_STEPS.length;
        const speed = SPEED_STEPS[speedIndex];
        try {
            video.playbackRate = speed;
        } catch (err) {
            /* ignore */
        }
        btnSpeed.textContent = String(speed) + 'x';
    }

    function applyFontSize() {
        fontSizeTimer = null;
        let value = parseInt(fontSizeInput.value, 10);
        if (!isFinite(value)) {
            value = 32;
        }
        value = Math.max(8, Math.min(80, value));
        baseFontPx = value;
        renderer.setBaseFontPx(value);
        dirty = true;
    }

    function scheduleFontSize() {
        if (fontSizeTimer !== null) {
            clearTimeout(fontSizeTimer);
        }
        fontSizeTimer = setTimeout(applyFontSize, 300);
    }

    function setCommentsEnabled(enabled) {
        commentsEnabled = !!enabled;
        chkComments.checked = commentsEnabled;
        dirty = true;
    }

    function jumpToNextComment() {
        if (!commentSet || !hasVideo) {
            return;
        }
        const now = Math.trunc(video.currentTime * 1000);
        const next = commentSet.comments.find(function (c) {
            return c.vposMs > now;
        });
        if (next) {
            seekBy(next.vposMs - now);
        }
    }

    function isFullscreen() {
        return !!(document.fullscreenElement || document.webkitFullscreenElement);
    }

    function toggleFullscreen() {
        if (isFullscreen()) {
            if (document.exitFullscreen) {
                document.exitFullscreen().catch(function () {});
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            }
            return;
        }
        if (playerEl.requestFullscreen) {
            playerEl.requestFullscreen().catch(function () {});
        } else if (playerEl.webkitRequestFullscreen) {
            playerEl.webkitRequestFullscreen();
        }
    }

    // ------------------------------------------------------------------ 書き出し
    function setExportUi(active) {
        exportModal.classList.toggle('hidden', !active);
        btnExport.disabled = active || !(hasVideo && commentSet);
        btnOpenVideo.disabled = active;
        btnOpenComment.disabled = active;
        btnPlay.disabled = active;
        btnSpeed.disabled = active;
        btnFull.disabled = active;
        chkComments.disabled = active;
        seekSlider.disabled = active;
        fontSizeInput.disabled = active;
    }

    function updateExportProgress(info) {
        const ratio = Math.max(0, Math.min(1, info.ratio || 0));
        const pct = Math.min(100, Math.floor(ratio * 100));
        exportBar.style.width = pct + '%';
        const remainingMs = Math.max(0, Math.round((info.total - info.current) * 1000));
        exportText.textContent = 'コメントを合成しています... ' + pct + '%（残り約 ' + fmt(remainingMs) + '）';
    }

    function downloadBlob(blob, fileName) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () {
            URL.revokeObjectURL(url);
        }, 60000);
    }

    async function startExport() {
        if (exporting || !hasVideo || !commentSet) {
            return;
        }
        if (!window.NicoExporter) {
            showToast('書き出しモジュールが読み込まれていません。', true);
            return;
        }
        const okAudio = audioRouter.ensure();
        exporting = true;
        cancelRef = {};
        exportBar.style.width = '0%';
        exportText.textContent = '準備中...';
        setExportUi(true);

        let result = null;
        try {
            result = await window.NicoExporter.exportWithComments({
                video: video,
                comments: commentSet.comments,
                baseFontPx: baseFontPx,
                audioCapture: okAudio
                    ? {
                          begin: function () {
                              return audioRouter.beginCapture();
                          },
                      }
                    : null,
                monitor: {
                    setActive: function (active) {
                        audioRouter.setActive(active);
                    },
                },
                onProgress: updateExportProgress,
                cancelRef: cancelRef,
            });
            if (result.cancelled) {
                showToast('書き出しをキャンセルしました。');
            } else {
                const name = baseNameOf(videoName) + '_commented.' + result.ext;
                downloadBlob(result.blob, name);
                const extNote = result.ext === 'mp4' ? 'MP4' : 'WebM';
                showToast('書き出し完了: ' + name + ' を保存しました（' + extNote + '）' + (result.blob.size ? ' / ' + (result.blob.size / (1024 * 1024)).toFixed(1) + ' MB' : ''), false, 8000);
            }
        } catch (err) {
            showToast('書き出しエラー: ' + (err && err.message ? err.message : String(err)), true, 10000);
        } finally {
            exporting = false;
            cancelRef = null;
            setExportUi(false);
            lastRenderedTime = -1;
            dirty = true;
            updatePlayButton();
        }
    }

    // ------------------------------------------------------------------ イベント登録
    btnPlay.addEventListener('click', togglePlay);
    btnOpenVideo.addEventListener('click', openVideoDialog);
    btnOpenComment.addEventListener('click', openCommentDialog);
    btnExport.addEventListener('click', startExport);
    btnMute.addEventListener('click', function () {
        audioRouter.ensure();
        toggleMute();
    });
    btnSpeed.addEventListener('click', cycleSpeed);
    btnFull.addEventListener('click', toggleFullscreen);

    btnExportCancel.addEventListener('click', function () {
        if (cancelRef && typeof cancelRef.cancel === 'function') {
            cancelRef.cancel();
        }
    });

    fileVideoInput.addEventListener('change', function () {
        const files = Array.from(fileVideoInput.files || []);
        fileVideoInput.value = '';
        if (files.length) {
            handleFileList(files);
        }
    });
    fileCommentInput.addEventListener('change', function () {
        const files = Array.from(fileCommentInput.files || []);
        fileCommentInput.value = '';
        if (files.length) {
            handleFileList(files);
        }
    });

    stage.addEventListener('click', function () {
        togglePlay();
    });
    stage.addEventListener('dblclick', function () {
        toggleFullscreen();
    });

    // シークバー
    seekSlider.addEventListener('pointerdown', function () {
        seeking = true;
    });
    seekSlider.addEventListener('input', function () {
        const value = Number(seekSlider.value) || 0;
        const dur = durationMs();
        if (seeking) {
            // ドラッグ中はプレビュー位置だけ更新（デスクトップ版と同じ挙動）
            renderer.setTime(value);
            renderer.setCommentsEnabled(commentsEnabled);
            overlayCtx.save();
            overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
            overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
            overlayCtx.restore();
            renderer.render(overlayCtx);
            updateTimeLabel(value, dur);
        } else if (hasVideo) {
            try {
                video.currentTime = value / 1000;
            } catch (err) {
                /* ignore */
            }
            dirty = true;
        }
    });
    seekSlider.addEventListener('change', function () {
        const value = Number(seekSlider.value) || 0;
        if (hasVideo) {
            try {
                video.currentTime = value / 1000;
            } catch (err) {
                /* ignore */
            }
        }
        seeking = false;
        dirty = true;
        lastRenderedTime = -1;
    });
    seekSlider.addEventListener('pointerup', function () {
        if (seeking) {
            seeking = false;
            dirty = true;
        }
    });
    seekSlider.addEventListener('pointercancel', function () {
        seeking = false;
    });

    // 音量
    volumeSlider.addEventListener('input', function () {
        audioRouter.ensure();
        setVolume(Number(volumeSlider.value));
    });

    // コメント表示切替
    chkComments.addEventListener('change', function () {
        setCommentsEnabled(chkComments.checked);
    });

    // 文字サイズ
    fontSizeInput.addEventListener('input', scheduleFontSize);
    fontSizeInput.addEventListener('change', function () {
        if (fontSizeTimer !== null) {
            clearTimeout(fontSizeTimer);
            fontSizeTimer = null;
        }
        applyFontSize();
        fontSizeInput.value = String(baseFontPx);
    });

    // 動画イベント
    video.addEventListener('loadedmetadata', function () {
        seekSlider.max = String(durationMs());
        updateVideoRect();
        dirty = true;
        lastRenderedTime = -1;
    });
    video.addEventListener('loadeddata', function () {
        dirty = true;
    });
    video.addEventListener('resize', function () {
        updateVideoRect();
        dirty = true;
    });
    video.addEventListener('play', function () {
        updatePlayButton();
        dirty = true;
    });
    video.addEventListener('pause', function () {
        updatePlayButton();
        dirty = true;
    });
    video.addEventListener('ended', function () {
        updatePlayButton();
        dirty = true;
    });
    video.addEventListener('seeked', function () {
        dirty = true;
    });
    video.addEventListener('error', function () {
        if (hasVideo && video.error) {
            showToast('この動画は再生できない形式の可能性があります。MP4(H.264/AAC) を推奨します。', true, 8000);
        }
    });

    document.addEventListener('fullscreenchange', function () {
        dirty = true;
        setTimeout(resizeStage, 60);
    });
    document.addEventListener('webkitfullscreenchange', function () {
        dirty = true;
        setTimeout(resizeStage, 60);
    });

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(function () {
            resizeStage();
        });
        ro.observe(stage);
    }
    window.addEventListener('resize', resizeStage);

    // ドラッグ＆ドロップ
    let dragDepth = 0;
    document.addEventListener('dragenter', function (e) {
        e.preventDefault();
        dragDepth += 1;
        document.body.classList.add('dragging');
    });
    document.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'copy';
        }
    });
    document.addEventListener('dragleave', function (e) {
        e.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) {
            document.body.classList.remove('dragging');
        }
    });
    document.addEventListener('drop', function (e) {
        e.preventDefault();
        dragDepth = 0;
        document.body.classList.remove('dragging');
        if (exporting) {
            return;
        }
        const files = e.dataTransfer ? e.dataTransfer.files : null;
        if (files && files.length) {
            handleFileList(files);
        }
    });

    // キーボードショートカット
    window.addEventListener('keydown', function (e) {
        const target = e.target;
        const tag = target && target.tagName ? target.tagName : '';
        const type = target && target.type ? target.type : '';
        const isTyping =
            (tag === 'INPUT' && ['number', 'text', 'search', 'email', 'password', 'url', 'tel'].indexOf(type) >= 0) ||
            tag === 'TEXTAREA' ||
            tag === 'SELECT' ||
            (target && target.isContentEditable);
        if (isTyping) {
            return;
        }
        if (exporting) {
            return;
        }
        if (e.ctrlKey || e.metaKey) {
            if (e.code === 'KeyO') {
                e.preventDefault();
                openVideoDialog();
            } else if (e.code === 'KeyJ') {
                e.preventDefault();
                openCommentDialog();
            } else if (e.code === 'KeyM') {
                e.preventDefault();
                setCommentsEnabled(!commentsEnabled);
            } else if (e.shiftKey && e.code === 'KeyN') {
                e.preventDefault();
                jumpToNextComment();
            }
            return;
        }
        if (e.altKey) {
            return;
        }
        if (e.code === 'Space') {
            e.preventDefault();
            togglePlay();
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            seekBy(e.shiftKey ? -1000 : -5000);
        } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            seekBy(e.shiftKey ? 1000 : 5000);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            changeVolume(5);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            changeVolume(-5);
        } else if (e.key === 'm' || e.key === 'M') {
            e.preventDefault();
            audioRouter.ensure();
            toggleMute();
        } else if (e.key === 'F11') {
            e.preventDefault();
            toggleFullscreen();
        } else if (e.key === 'Escape') {
            if (isFullscreen()) {
                toggleFullscreen();
            }
        }
    });

    // 初期化
    applyAudio();
    updateStatus();
    updateExportButton();
    updatePlayButton();
    updateMuteIcon();
    renderer.setBaseFontPx(baseFontPx);
    resizeStage();
    requestAnimationFrame(tick);
})();
