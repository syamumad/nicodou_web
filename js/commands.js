/* ニコニコ動画のコメントコマンド（commands 配列）を解釈するモジュール。
 * 既存の Python 版 niconico_comments/commands.py を移植したもの。
 */
(function (global) {
    'use strict';

    const POS_TOP = 'top';
    const POS_BOTTOM = 'bottom';
    const POS_MIDDLE = 'middle';

    const SIZE_SMALL = 0.75;
    const SIZE_MEDIUM = 1.0;
    const SIZE_BIG = 1.5;

    const COLOR_NAMES = {
        white: '#FFFFFF',
        red: '#FF0000',
        pink: '#FF8080',
        orange: '#FFC000',
        yellow: '#FFFF00',
        green: '#00FF00',
        cyan: '#00FFFF',
        blue: '#0000FF',
        purple: '#C000FF',
        black: '#000000',
    };

    function parseColor(token) {
        if (Object.prototype.hasOwnProperty.call(COLOR_NAMES, token)) {
            return COLOR_NAMES[token];
        }
        if (token.length === 7 && token[0] === '#') {
            if (/^[0-9a-fA-F]{6}$/.test(token.slice(1))) {
                return token.toUpperCase();
            }
        }
        return null;
    }

    function parseVpos(token) {
        const value = Number(token);
        if (!isFinite(value)) {
            return null;
        }
        return Math.trunc(value * 10);
    }

    function parseCommands(commands) {
        let position = POS_MIDDLE;
        let emoji = '';
        let sizeScale = SIZE_MEDIUM;
        let color = COLOR_NAMES.white;
        let rotate = 0.0;
        let invisible = false;
        let hasColor = false;
        let vposOverride = null;
        let vposText = null;

        for (const raw of commands || []) {
            const token = String(raw == null ? '' : raw).trim();
            if (!token) {
                continue;
            }
            const low = token.toLowerCase();

            if (vposText !== null) {
                // "@vpos" の直後に来たトークンを値として扱う
                if (/^-?\d+$/.test(token)) {
                    vposOverride = parseVpos(token);
                    vposText = null;
                    continue;
                }
                vposText = null;
            }

            if (low === 'ue' || low === 'top') {
                position = POS_TOP;
            } else if (low === 'shita' || low === 'bottom') {
                position = POS_BOTTOM;
            } else if (low === 'naka' || low === 'middle') {
                position = POS_MIDDLE;
            } else if (low === 'big') {
                sizeScale = SIZE_BIG;
            } else if (low === 'medium') {
                sizeScale = SIZE_MEDIUM;
            } else if (low === 'small') {
                sizeScale = SIZE_SMALL;
            } else if (low === 'invisible') {
                invisible = true;
            } else if (low === 'rotate' || low === 'ender') {
                rotate = -90.0;
            } else if (low === 'patissier') {
                rotate = 90.0;
            } else if (low === '@vpos') {
                vposText = token;
            } else if (low.startsWith('@vpos')) {
                const parsed = parseVpos(token.slice(5));
                if (parsed !== null) {
                    vposOverride = parsed;
                }
            } else if (token.startsWith('@emoji')) {
                emoji = token.slice(6);
            } else {
                const parsed = parseColor(low);
                if (parsed !== null) {
                    color = parsed;
                    hasColor = true;
                }
            }
        }

        return {
            position: position,
            emoji: emoji,
            sizeScale: sizeScale,
            color: color,
            rotate: rotate,
            invisible: invisible,
            hasColor: hasColor,
            vposOverride: vposOverride,
        };
    }

    global.NicoCommands = {
        POS_TOP: POS_TOP,
        POS_BOTTOM: POS_BOTTOM,
        POS_MIDDLE: POS_MIDDLE,
        SIZE_SMALL: SIZE_SMALL,
        SIZE_MEDIUM: SIZE_MEDIUM,
        SIZE_BIG: SIZE_BIG,
        COLOR_NAMES: COLOR_NAMES,
        parseCommands: parseCommands,
    };
})(window);
