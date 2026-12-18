/* コメントを Canvas 2D に描画するレンダラー。
 * 既存の Python 版 niconico_comments/overlay.py / exporter.py の描画処理を移植。
 * プレビュー表示と書き出しの両方で使う。
 */
(function (global) {
    'use strict';

    const { CommentLayout, OUTLINE_MIN_PX, OUTLINE_RATIO } = global.NicoLayout;

    const FONT_STACK = '"MS Gothic","Meiryo","Yu Gothic UI","Yu Gothic","Noto Sans JP","MS UI Gothic",sans-serif';
    const CACHE_MAX = 512;

    let scratchCtx = null;
    function getScratchCtx() {
        if (scratchCtx === null) {
            const c = document.createElement('canvas');
            c.width = 8;
            c.height = 8;
            scratchCtx = c.getContext('2d');
        }
        return scratchCtx;
    }

    const metricsCache = new Map();
    function getMetrics(px) {
        const key = Math.max(6, Math.round(px));
        let m = metricsCache.get(key);
        if (m) {
            return m;
        }
        const fontCss = `${key}px ${FONT_STACK}`;
        const ctx = getScratchCtx();
        ctx.font = fontCss;
        const tm = ctx.measureText('あHg');
        let ascent = tm.fontBoundingBoxAscent;
        let descent = tm.fontBoundingBoxDescent;
        if (!(ascent > 0)) {
            ascent = tm.actualBoundingBoxAscent > 0 ? tm.actualBoundingBoxAscent : key * 0.88;
        }
        if (!(descent >= 0)) {
            descent = tm.actualBoundingBoxDescent >= 0 ? tm.actualBoundingBoxDescent : key * 0.12;
        }
        m = {
            key: key,
            fontCss: fontCss,
            ascent: ascent,
            descent: descent,
            height: ascent + descent,
        };
        metricsCache.set(key, m);
        return m;
    }

    function outlineWidth(fontPx) {
        return Math.max(OUTLINE_MIN_PX, fontPx * OUTLINE_RATIO);
    }

    class CommentRenderer {
        constructor(baseFontPx) {
            this.baseFontPx = Number(baseFontPx === undefined ? 32 : baseFontPx);
            this.layout = new CommentLayout([], this.baseFontPx);
            this.enabled = true;
            this.currentTimeMs = 0;
            // 16:9 に制限したコメント描画領域（プレビューではステージ座標）
            this.commentRect = { x: 0, y: 0, width: 1280, height: 720 };
            this.videoRect = null;
            this._cache = new Map();
            this.layout.rebuild(this.commentRect.width, this.commentRect.height, true);
        }

        _clearCache() {
            this._cache.clear();
        }

        setComments(comments) {
            this.layout = new CommentLayout(comments || [], this.baseFontPx);
            this.layout.rebuild(this.commentRect.width, this.commentRect.height, true);
            this._clearCache();
        }

        setBaseFontPx(px) {
            this.baseFontPx = Math.max(8.0, Number(px));
            this.layout.setBaseFontPx(this.baseFontPx);
            this._clearCache();
        }

        setCommentsEnabled(enabled) {
            this.enabled = !!enabled;
        }

        setTime(timeMs) {
            this.currentTimeMs = Math.max(0, Math.trunc(timeMs));
        }

        /* 動画の表示領域（ステージ座標の CSS px）を設定する。
         * 動画の高さを基準に 16:9 のコメント描画領域を中央揃えで計算する。 */
        setVideoRect(rect) {
            if (!rect || rect.width < 1 || rect.height < 1) {
                return;
            }
            const cw = rect.height * (16.0 / 9.0);
            const newCr = {
                x: rect.x + (rect.width - cw) / 2.0,
                y: rect.y,
                width: cw,
                height: rect.height,
            };
            const changed =
                Math.abs(newCr.width - this.commentRect.width) > 0.5 ||
                Math.abs(newCr.height - this.commentRect.height) > 0.5;
            if (changed) {
                this.layout.rebuild(newCr.width, newCr.height);
                this._clearCache();
            }
            this.videoRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
            this.commentRect = newCr;
        }

        /* 書き出し用: 動画解像度(width x height)いっぱいのキャンバスに合わせる。
         * コメントは高さ基準の 16:9 領域に中央揃えで配置（はみ出しは動画外も描画）。 */
        setupForExport(width, height) {
            const cw = height * (16.0 / 9.0);
            this.commentRect = { x: (width - cw) / 2.0, y: 0, width: cw, height: height };
            this.layout = new CommentLayout(this.layout.comments, this.baseFontPx);
            this.layout.rebuild(cw, height, true);
            this._clearCache();
        }

        _getCommentCanvas(text, fontPx, color) {
            const pxKey = Math.max(6, Math.round(fontPx));
            const key = `${pxKey}\u0000${color}\u0000${text}`;
            let entry = this._cache.get(key);
            if (entry) {
                return entry;
            }
            const m = getMetrics(fontPx);
            const outline = outlineWidth(fontPx);
            const margin = Math.trunc(outline) + 2;

            const sctx = getScratchCtx();
            sctx.font = m.fontCss;
            const advance = Math.ceil(sctx.measureText(text).width);
            const canvasW = Math.max(1, advance + margin * 2);
            const canvasH = Math.max(1, Math.ceil(m.height) + margin * 2);

            const cv = document.createElement('canvas');
            cv.width = canvasW;
            cv.height = canvasH;
            const c = cv.getContext('2d');
            c.font = m.fontCss;
            c.textBaseline = 'alphabetic';
            c.textAlign = 'left';
            c.lineJoin = 'round';
            c.lineCap = 'round';
            c.lineWidth = outline;
            c.strokeStyle = '#000000';
            c.fillStyle = color;
            const bx = margin;
            const by = margin + m.ascent;
            c.strokeText(text, bx, by);
            c.fillText(text, bx, by);

            entry = { canvas: cv, margin: margin };
            if (this._cache.size >= CACHE_MAX) {
                let drop = Math.floor(CACHE_MAX / 4);
                for (const k of this._cache.keys()) {
                    this._cache.delete(k);
                    drop -= 1;
                    if (drop <= 0) {
                        break;
                    }
                }
            }
            this._cache.set(key, entry);
            return entry;
        }

        _drawRotated(ctx, item, x, y) {
            const style = item.style;
            const text = item.comment.body;
            const m = getMetrics(item.fontPx);
            const outline = outlineWidth(item.fontPx);

            ctx.save();
            ctx.font = m.fontCss;
            const width = ctx.measureText(text).width;
            const centerX = x + width / 2.0;
            const centerY = y + item.fontPx / 2.0;

            ctx.translate(centerX, centerY);
            ctx.rotate((style.rotate * Math.PI) / 180.0);
            ctx.translate(-centerX, -centerY);

            ctx.textBaseline = 'alphabetic';
            ctx.textAlign = 'left';
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.lineWidth = outline;
            ctx.strokeStyle = '#000000';
            ctx.fillStyle = style.color;

            const baseline = y + m.ascent;
            ctx.strokeText(text, x, baseline);
            ctx.fillText(text, x, baseline);
            ctx.restore();
        }

        _drawItem(ctx, item, x, y) {
            const style = item.style;
            if (style.rotate) {
                this._drawRotated(ctx, item, x, y);
                return;
            }
            const entry = this._getCommentCanvas(item.comment.body, item.fontPx, style.color);
            ctx.drawImage(entry.canvas, Math.trunc(x) - entry.margin, Math.trunc(y) - entry.margin);
        }

        /* 現在時刻のコメントを描画する。ctx は CSS px 座標系（DPR変換済み）であること。 */
        render(ctx) {
            if (!this.enabled || !this.layout.laid.length) {
                return;
            }
            const ox = this.commentRect.x;
            const oy = this.commentRect.y;
            const visible = this.layout.visible(this.currentTimeMs);
            for (const v of visible) {
                this._drawItem(ctx, v.item, ox + v.x, oy + v.y);
            }
        }
    }

    global.NicoOverlay = {
        FONT_STACK: FONT_STACK,
        CommentRenderer: CommentRenderer,
    };
})(window);
