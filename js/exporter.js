/* コメント付き動画の書き出し（ブラウザ内で完結する実時間キャプチャ方式）。
 *
 * 既存の Python 版は FFmpeg でデコード→RGBAフレームに描画→エンコードしていたが、
 * Web 版では「動画を等速で再生しながら Canvas に動画フレーム＋コメントを描画し、
 * canvas.captureStream() の映像と音声を MediaRecorder で録画する」方式にする。
 *   - 外部ライブラリ・サーバー不要（オフラインで動作）
 *   - 書き出しには動画と同じ長さの実時間がかかる
 *   - 出力形式: MP4（対応ブラウザ: Chrome 系など）／非対応なら WebM
 *   - 書き出し中はタブをアクティブのままにする必要がある
 */
(function (global) {
    'use strict';

    const { CommentRenderer } = global.NicoOverlay;

    const MIME_CANDIDATES = [
        { mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2', ext: 'mp4' },
        { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
        { mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
        { mime: 'video/mp4', ext: 'mp4' },
        { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
        { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
        { mime: 'video/webm', ext: 'webm' },
    ];

    function chooseMime() {
        if (typeof MediaRecorder === 'undefined') {
            return null;
        }
        for (const c of MIME_CANDIDATES) {
            try {
                if (MediaRecorder.isTypeSupported(c.mime)) {
                    return c;
                }
            } catch (err) {
                /* ignore */
            }
        }
        return null;
    }

    function seekTo(video, time) {
        return new Promise((resolve) => {
            if (Math.abs(video.currentTime - time) < 0.001) {
                resolve();
                return;
            }
            let done = false;
            const finish = () => {
                if (done) {
                    return;
                }
                done = true;
                video.removeEventListener('seeked', finish);
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, 2000);
            video.addEventListener('seeked', finish);
            try {
                video.currentTime = time;
            } catch (err) {
                finish();
            }
        });
    }

    function nextFrame() {
        return new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }

    function computeVideoBitrate(width, height) {
        const pixels = width * height;
        const bits = Math.round(pixels * 30 * 0.12); // 1080p30 ≒ 7.5Mbps
        return Math.max(2_500_000, Math.min(20_000_000, bits));
    }

    /**
     * @param {Object} opts
     * @param {HTMLVideoElement} opts.video
     * @param {Array} opts.comments  コメント配列（NicoParser の Comment）
     * @param {number} opts.baseFontPx 基準フォントサイズ
     * @param {Object|null} opts.audioCapture  { begin(): { track, end() } } 音声取り出し
     * @param {Object|null} opts.monitor       { setActive(bool) } スピーカー出力の監視制御
     * @param {Function|null} opts.onProgress  ({current,total,ratio}) => void
     * @param {Object|null} opts.cancelRef     書き出し側が cancel() を設定するオブジェクト
     * @returns {Promise<{cancelled:true}|{cancelled:false, blob:Blob, ext:string, mime:string}>}
     */
    async function exportWithComments(opts) {
        const video = opts.video;
        const comments = opts.comments || [];
        const baseFontPx = Number(opts.baseFontPx === undefined ? 32 : opts.baseFontPx);
        const audioCapture = opts.audioCapture || null;
        const monitor = opts.monitor || null;
        const onProgress = opts.onProgress || null;
        const cancelRef = opts.cancelRef || null;

        const chosen = chooseMime();
        if (!chosen) {
            throw new Error('このブラウザは書き出し（MediaRecorder）に対応していません。Chrome / Edge / Firefox の最新版でお試しください。');
        }

        const width = video.videoWidth || 0;
        const height = video.videoHeight || 0;
        if (width < 1 || height < 1) {
            throw new Error('動画の解像度を取得できません。動画を読み込んでから書き出してください。');
        }
        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        if (!(duration > 0)) {
            throw new Error('動画の長さを取得できません。');
        }

        // --- 書き出し用キャンバスとコメントレンダラー -------------------------
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { alpha: false });

        const renderer = new CommentRenderer(baseFontPx);
        renderer.setComments(comments);
        renderer.enabled = true;
        renderer.setupForExport(width, height);

        function drawFrame(timeSec) {
            try {
                ctx.drawImage(video, 0, 0, width, height);
            } catch (err) {
                /* フレーム未取得時などは無視 */
            }
            renderer.setTime(Math.trunc(timeSec * 1000));
            renderer.render(ctx);
        }

        // --- 状態の保存 -------------------------------------------------------
        const prevTime = video.currentTime;
        const prevRate = video.playbackRate;
        const wasPlaying = !video.paused && !video.ended;

        async function restoreVideo() {
            try {
                video.pause();
            } catch (err) {
                /* ignore */
            }
            try {
                video.playbackRate = prevRate;
            } catch (err) {
                /* ignore */
            }
            await seekTo(video, prevTime);
            if (wasPlaying) {
                try {
                    await video.play();
                } catch (err) {
                    /* ignore */
                }
            }
        }

        // --- 音声トラックの取得 -----------------------------------------------
        let audioCap = null;
        let audioTrack = null;
        let fallbackStream = null;
        try {
            if (audioCapture) {
                audioCap = audioCapture.begin();
                audioTrack = audioCap.track;
            }
        } catch (err) {
            audioCap = null;
            audioTrack = null;
        }
        if (!audioTrack) {
            try {
                if (typeof video.captureStream === 'function') {
                    fallbackStream = video.captureStream();
                } else if (typeof video.mozCaptureStream === 'function') {
                    fallbackStream = video.mozCaptureStream();
                }
                if (fallbackStream) {
                    audioTrack = fallbackStream.getAudioTracks()[0] || null;
                }
            } catch (err) {
                audioTrack = null;
            }
        }

        // --- 録画の準備 -------------------------------------------------------
        if (monitor) {
            try {
                monitor.setActive(false);
            } catch (err) {
                /* ignore */
            }
        }

        try {
            video.pause();
            video.playbackRate = 1.0;
            await seekTo(video, 0);
            await nextFrame();
            drawFrame(0);
        } catch (err) {
            if (audioCap && typeof audioCap.end === 'function') {
                try {
                    audioCap.end();
                } catch (e) {
                    /* ignore */
                }
            }
            if (monitor) {
                try {
                    monitor.setActive(true);
                } catch (e) {
                    /* ignore */
                }
            }
            throw err;
        }

        let canvasStream;
        let vTrack;
        let manual = true;
        try {
            canvasStream = canvas.captureStream(0);
            vTrack = canvasStream.getVideoTracks()[0];
            manual = !!(vTrack && typeof vTrack.requestFrame === 'function');
            if (!manual) {
                try {
                    vTrack.stop();
                } catch (err) {
                    /* ignore */
                }
                canvasStream = canvas.captureStream(30);
                vTrack = canvasStream.getVideoTracks()[0];
            }
        } catch (err) {
            if (audioCap && audioCap.end) {
                try {
                    audioCap.end();
                } catch (e) {
                    /* ignore */
                }
            }
            if (monitor) {
                monitor.setActive(true);
            }
            await restoreVideo();
            throw new Error('キャンバスのキャプチャを開始できませんでした: ' + err.message);
        }

        const tracks = [vTrack];
        if (audioTrack) {
            tracks.push(audioTrack);
        }
        const mixed = new MediaStream(tracks);

        const recorderOptions = {
            mimeType: chosen.mime,
            videoBitsPerSecond: computeVideoBitrate(width, height),
            audioBitsPerSecond: 192000,
        };
        let rec;
        try {
            rec = new MediaRecorder(mixed, recorderOptions);
        } catch (err) {
            try {
                rec = new MediaRecorder(mixed, { mimeType: chosen.mime });
            } catch (err2) {
                try {
                    rec = new MediaRecorder(mixed);
                } catch (err3) {
                    try {
                        vTrack.stop();
                        if (audioCap && audioCap.end) {
                            audioCap.end();
                        }
                    } catch (e) {
                        /* ignore */
                    }
                    if (monitor) {
                        monitor.setActive(true);
                    }
                    await restoreVideo();
                    throw new Error('MediaRecorder を初期化できませんでした: ' + err3.message);
                }
            }
        }

        return await new Promise((resolve, reject) => {
            const chunks = [];
            let settled = false;
            let rvfcId = null;
            let rafId = null;
            let endTimer = null;
            let lastProgressAt = 0;

            const teardown = () => {
                if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
                    try {
                        video.cancelVideoFrameCallback(rvfcId);
                    } catch (err) {
                        /* ignore */
                    }
                    rvfcId = null;
                }
                if (rafId !== null) {
                    cancelAnimationFrame(rafId);
                    rafId = null;
                }
                if (endTimer !== null) {
                    clearTimeout(endTimer);
                    endTimer = null;
                }
                video.removeEventListener('ended', onEnded);
                video.removeEventListener('error', onVideoError);
                try {
                    mixed.getTracks().forEach((t) => {
                        try {
                            t.stop();
                        } catch (err) {
                            /* ignore */
                        }
                    });
                } catch (err) {
                    /* ignore */
                }
                if (fallbackStream) {
                    try {
                        fallbackStream.getTracks().forEach((t) => t.stop());
                    } catch (err) {
                        /* ignore */
                    }
                    fallbackStream = null;
                }
                if (audioCap && typeof audioCap.end === 'function') {
                    try {
                        audioCap.end();
                    } catch (err) {
                        /* ignore */
                    }
                    audioCap = null;
                }
                if (monitor) {
                    try {
                        monitor.setActive(true);
                    } catch (err) {
                        /* ignore */
                    }
                }
            };

            const stopRecorderSafely = () => {
                try {
                    if (rec.state !== 'inactive') {
                        rec.stop();
                    }
                } catch (err) {
                    /* ignore */
                }
            };

            const fail = async (err) => {
                if (settled) {
                    return;
                }
                settled = true;
                stopRecorderSafely();
                teardown();
                await restoreVideo();
                reject(err instanceof Error ? err : new Error(String(err)));
            };

            const succeed = async () => {
                if (settled) {
                    return;
                }
                settled = true;
                teardown();
                await restoreVideo();
                const blob = new Blob(chunks, { type: chosen.mime.split(';')[0] });
                resolve({ cancelled: false, blob: blob, ext: chosen.ext, mime: chosen.mime, width: width, height: height });
            };

            const cancel = async () => {
                if (settled) {
                    return;
                }
                settled = true;
                stopRecorderSafely();
                teardown();
                await restoreVideo();
                resolve({ cancelled: true });
            };
            if (cancelRef) {
                cancelRef.cancel = cancel;
            }

            const onEnded = () => {
                if (settled) {
                    return;
                }
                drawFrame(duration);
                if (manual && vTrack) {
                    try {
                        vTrack.requestFrame();
                    } catch (err) {
                        /* ignore */
                    }
                }
                report(duration, true);
                if (endTimer === null) {
                    endTimer = setTimeout(() => {
                        endTimer = null;
                        if (settled) {
                            return;
                        }
                        if (rec.state !== 'inactive') {
                            stopRecorderSafely();
                        } else {
                            succeed();
                        }
                    }, 300);
                }
            };

            const onVideoError = () => {
                fail(new Error('動画の再生中にエラーが発生しました。'));
            };

            function report(current, force) {
                if (!onProgress) {
                    return;
                }
                const now = performance.now();
                if (!force && now - lastProgressAt < 100) {
                    return;
                }
                lastProgressAt = now;
                const cur = Math.max(0, Math.min(current, duration));
                onProgress({
                    current: cur,
                    total: duration,
                    ratio: duration > 0 ? Math.min(1, cur / duration) : 0,
                });
            }

            const startLoop = () => {
                if (typeof video.requestVideoFrameCallback === 'function') {
                    const onFrame = (now, meta) => {
                        if (settled) {
                            return;
                        }
                        rvfcId = null;
                        drawFrame(video.currentTime);
                        if (manual && vTrack) {
                            try {
                                vTrack.requestFrame();
                            } catch (err) {
                                /* ignore */
                            }
                        }
                        report(typeof meta.mediaTime === 'number' ? meta.mediaTime : video.currentTime, false);
                        if (!settled && !video.ended) {
                            rvfcId = video.requestVideoFrameCallback(onFrame);
                        }
                    };
                    rvfcId = video.requestVideoFrameCallback(onFrame);
                } else {
                    const onRaf = () => {
                        if (settled) {
                            return;
                        }
                        rafId = null;
                        drawFrame(video.currentTime);
                        if (manual && vTrack) {
                            try {
                                vTrack.requestFrame();
                            } catch (err) {
                                /* ignore */
                            }
                        }
                        report(video.currentTime, false);
                        if (!settled && !video.ended) {
                            rafId = requestAnimationFrame(onRaf);
                        }
                    };
                    rafId = requestAnimationFrame(onRaf);
                }
            };

            rec.ondataavailable = (e) => {
                if (settled) {
                    return;
                }
                if (e.data && e.data.size > 0) {
                    chunks.push(e.data);
                }
            };
            rec.onerror = (e) => {
                fail((e && e.error) || new Error('録画中にエラーが発生しました。'));
            };
            rec.onstop = () => {
                if (settled) {
                    return;
                }
                succeed();
            };

            video.addEventListener('ended', onEnded);
            video.addEventListener('error', onVideoError);

            // 録画開始 → 先頭フレームを送出 → 等速で再生開始 → フレームループ
            (async () => {
                try {
                    rec.start(1000);
                } catch (err) {
                    fail(new Error('録画を開始できませんでした: ' + err.message));
                    return;
                }
                drawFrame(0);
                if (manual && vTrack) {
                    try {
                        vTrack.requestFrame();
                    } catch (err) {
                        /* ignore */
                    }
                }
                try {
                    await video.play();
                } catch (err) {
                    fail(
                        new Error(
                            '書き出し用の再生を開始できませんでした。動画をクリックしてから再度お試しください。(' +
                            (err && err.message ? err.message : err) + ')'
                        )
                    );
                    return;
                }
                if (!settled) {
                    startLoop();
                }
            })();
        });
    }

    global.NicoExporter = {
        chooseMime: chooseMime,
        exportWithComments: exportWithComments,
    };
})(window);
