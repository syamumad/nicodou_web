/* コメントの画面レイアウトとスクロール位置を計算するモジュール（GUI非依存）。
 * 既存の Python 版 niconico_comments/layout.py を移植したもの。
 *
 * 座標系はコメントレイヤー（16:9 のコメント描画領域）の幅・高さ(px)、左上原点。
 */
(function (global) {
    'use strict';

    const { POS_BOTTOM, POS_MIDDLE, POS_TOP } = global.NicoCommands;

    const BASE_FONT_PX = 32;
    const SCROLL_PX_PER_SEC = 285.0;
    const FIXED_DURATION_MS = 3000;
    const LANE_GAP_PX = 4;
    const LANE_HEIGHT_RATIO = 1.2;
    const MAX_PER_LANE = 3;

    const POS_INDEX_TOP = 0;
    const POS_INDEX_BOTTOM = 1;
    const POS_INDEX_MIDDLE = 2;

    // 文字幅を概算する（全角1em / 半角0.55em）。unicodedata.east_asian_width の簡易再現。
    function measureText(text, fontPx) {
        let width = 0.0;
        for (const ch of String(text)) {
            const cp = ch.codePointAt(0);
            const narrow = (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xff61 && cp <= 0xffdc);
            width += narrow ? 0.55 : 1.0;
        }
        return width * fontPx;
    }

    function positionIndex(position) {
        if (position === POS_TOP) {
            return POS_INDEX_TOP;
        }
        if (position === POS_BOTTOM) {
            return POS_INDEX_BOTTOM;
        }
        return POS_INDEX_MIDDLE;
    }

    // Python の bisect.bisect_left 相当
    function lowerBound(arr, value) {
        let lo = 0;
        let hi = arr.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid] < value) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    function acquireLane(lanes, startMs, endMs) {
        let firstWithRoom = -1;
        let leastLoaded = 0;
        let leastLoad = 1e9;
        for (let lane = 0; lane < lanes.length; lane++) {
            const alive = lanes[lane].filter((e) => e > startMs);
            lanes[lane] = alive;
            if (alive.length === 0) {
                lanes[lane].push(endMs);
                return lane;
            }
            const load = alive.length;
            if (load < leastLoad) {
                leastLoad = load;
                leastLoaded = lane;
            }
            if (load < MAX_PER_LANE && firstWithRoom < 0) {
                const headEnd = Math.max.apply(null, alive);
                const gap = endMs - headEnd;
                if (gap >= startMs) {
                    firstWithRoom = lane;
                }
            }
        }
        if (firstWithRoom >= 0) {
            lanes[firstWithRoom].push(endMs);
            return firstWithRoom;
        }
        lanes[leastLoaded].push(endMs);
        return leastLoaded;
    }

    class CommentLayout {
        constructor(comments, baseFontPx) {
            this.comments = comments || [];
            this.width = 1280.0;
            this.height = 720.0;
            this.scale = 1.0;
            this.laid = [];
            this._starts = [[], [], []];
            this._items = [[], [], []];
            this._basePx = 0.0;
            this._laneCount = 0;
            this._userBaseFontPx = Number(baseFontPx === undefined ? BASE_FONT_PX : baseFontPx);
            this.rebuild(1280.0, 720.0);
        }

        setBaseFontPx(px) {
            this._userBaseFontPx = Math.max(8.0, Number(px));
            this.rebuild(this.width, this.height, true);
        }

        rebuild(width, height, force) {
            width = Math.max(1.0, Number(width));
            height = Math.max(1.0, Number(height));
            const scale = Math.min(1.0, height / 720.0);
            const basePx = this._userBaseFontPx * scale;
            const laneCount = Math.max(1, Math.floor(height / (basePx * LANE_HEIGHT_RATIO + LANE_GAP_PX)));
            if (
                !force &&
                this.laid.length > 0 &&
                laneCount === this._laneCount &&
                Math.abs(basePx - this._basePx) < 0.01 &&
                Math.abs(width - this.width) < 0.5
            ) {
                this.height = height;
                return;
            }
            this.width = width;
            this.height = height;
            this.scale = scale;
            this._basePx = basePx;
            this._laneCount = laneCount;

            const makeLanes = () => {
                const arr = [];
                for (let i = 0; i < laneCount; i++) {
                    arr.push([]);
                }
                return arr;
            };
            const lanes = {
                [POS_TOP]: makeLanes(),
                [POS_MIDDLE]: makeLanes(),
                [POS_BOTTOM]: makeLanes(),
            };

            const sorted = this.comments.slice().sort((a, b) => (a.vposMs - b.vposMs) || (a.no - b.no));
            const laid = [];
            for (const cmt of sorted) {
                const style = cmt.style;
                const fontPx = basePx * style.sizeScale;
                const textWidth = measureText(cmt.body, fontPx);
                const fixed = style.position !== POS_MIDDLE;
                const startMs = cmt.vposMs;
                const endMs = fixed
                    ? startMs + FIXED_DURATION_MS
                    : startMs + Math.trunc((width + textWidth) / SCROLL_PX_PER_SEC * 1000);
                const lane = acquireLane(lanes[style.position], startMs, endMs);
                laid.push({
                    comment: cmt,
                    lane: lane,
                    fontPx: fontPx,
                    textWidth: textWidth,
                    fixed: fixed,
                    endMs: endMs,
                    style: style,
                    startMs: startMs,
                    laneHeight: fontPx * LANE_HEIGHT_RATIO + LANE_GAP_PX,
                });
            }
            this.laid = laid;

            const buckets = [[], [], []];
            for (const item of laid) {
                buckets[positionIndex(item.style.position)].push(item);
            }
            this._items = buckets;
            this._starts = buckets.map((bucket) => bucket.map((item) => item.startMs));
        }

        fixedY(item) {
            const laneH = item.laneHeight;
            if (item.style.position === POS_BOTTOM) {
                return this.height - (item.lane + 1) * laneH + LANE_GAP_PX;
            }
            return item.lane * laneH;
        }

        // 指定時刻に表示中のコメントを { item, x, y } の配列で返す。x は描画左上。
        visible(timeMs) {
            const out = [];
            for (let bucketIndex = 0; bucketIndex < 3; bucketIndex++) {
                const starts = this._starts[bucketIndex];
                if (!starts.length) {
                    continue;
                }
                const items = this._items[bucketIndex];
                const loMs = timeMs - Math.trunc((this.width + 6000) / SCROLL_PX_PER_SEC * 1000);
                const idx = lowerBound(starts, Math.max(0, loMs));
                const isScroll = bucketIndex === POS_INDEX_MIDDLE;
                for (let i = idx; i < items.length; i++) {
                    const item = items[i];
                    const start = item.startMs;
                    if (start > timeMs) {
                        break;
                    }
                    if (item.fixed) {
                        if (timeMs - start < FIXED_DURATION_MS) {
                            const cx = (this.width - item.textWidth) / 2.0;
                            out.push({ item: item, x: cx, y: this.fixedY(item) });
                        }
                        continue;
                    }
                    const x = this.width - (timeMs - start) / 1000.0 * SCROLL_PX_PER_SEC;
                    if (x + item.textWidth >= 0) {
                        const y = isScroll ? item.lane * item.laneHeight : this.fixedY(item);
                        out.push({ item: item, x: x, y: y });
                    }
                }
            }
            return out;
        }
    }

    global.NicoLayout = {
        BASE_FONT_PX: BASE_FONT_PX,
        SCROLL_PX_PER_SEC: SCROLL_PX_PER_SEC,
        FIXED_DURATION_MS: FIXED_DURATION_MS,
        OUTLINE_MIN_PX: 2.0,
        OUTLINE_RATIO: 0.06,
        CommentLayout: CommentLayout,
        measureText: measureText,
    };
})(window);
