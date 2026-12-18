/* ニコニコ動画のコメント JSON / XML を読み込み、コメント一覧に変換するモジュール。
 * 既存の Python 版 niconico_comments/comment_parser.py を移植したもの。
 *
 * 対応形式:
 *   1. nvapi JSON  (data.threads[].comments[])
 *   2. 配列 / オブジェクト形式  ([{vpos, body, commands}], {comments: [...]})
 *   3. スレッド配列形式  ([{comments: [...], fork: "..."}])
 *   4. XML  (<d p="vpos,type,size,color,...,no" mail="...">本文</d> / <chat vpos="..." mail="...">本文</chat>)
 */
(function (global) {
    'use strict';

    const { parseCommands } = global.NicoCommands;

    class CommentParseError extends Error {
        constructor(message) {
            super(message);
            this.name = 'CommentParseError';
        }
    }

    function asInt(value) {
        if (value === null || value === undefined || typeof value === 'boolean') {
            return null;
        }
        if (typeof value === 'number') {
            return Number.isFinite(value) ? Math.trunc(value) : null;
        }
        const text = String(value).trim();
        if (!text) {
            return null;
        }
        const num = Number(text);
        if (!isFinite(num)) {
            return null;
        }
        return Math.trunc(num);
    }

    function toFiniteNumber(value) {
        if (typeof value === 'number') {
            return Number.isFinite(value) ? value : null;
        }
        if (typeof value === 'string' && value.trim() !== '') {
            const num = Number(value);
            return Number.isFinite(num) ? num : null;
        }
        return null;
    }

    // コメント辞書から時刻（ミリ秒）を拾う。優先度: vposMs > vpos_ms > vpos/time/start/second/sec
    function timeToMs(obj) {
        for (const key of ['vposMs', 'vpos_ms']) {
            if (Object.prototype.hasOwnProperty.call(obj, key)) {
                const val = asInt(obj[key]);
                if (val !== null) {
                    return val;
                }
            }
        }
        for (const key of ['vpos', 'time', 'start', 'second', 'sec']) {
            if (Object.prototype.hasOwnProperty.call(obj, key)) {
                const num = toFiniteNumber(obj[key]);
                if (num !== null) {
                    return Math.round(num * 1000.0);
                }
            }
        }
        return null;
    }

    function normaliseCommands(value) {
        if (value === null || value === undefined) {
            return [];
        }
        if (typeof value === 'string') {
            return value.split(/\s+/).filter(Boolean);
        }
        if (Array.isArray(value)) {
            const result = [];
            for (const item of value) {
                if (typeof item === 'string') {
                    for (const part of item.split(/\s+/)) {
                        if (part) {
                            result.push(part);
                        }
                    }
                }
            }
            return result;
        }
        return [];
    }

    function cleanBody(body) {
        const text = body === null || body === undefined ? '' : String(body);
        return text.replace(/\r\n/g, ' ').replace(/\r/g, ' ').replace(/\n/g, ' ');
    }

    function makeComment(no, vposMs, body, style, isOwner, isEasy, postedAt) {
        return {
            no: no,
            vposMs: vposMs,
            body: body,
            style: style,
            isOwner: !!isOwner,
            isEasy: !!isEasy,
            postedAt: postedAt || '',
        };
    }

    function commentFromDict(obj, isOwner, isEasy, index) {
        let body = obj.body;
        if (body === undefined || body === null) {
            body = obj.text !== undefined ? obj.text : obj.content;
        }
        body = cleanBody(body);
        if (!body.trim()) {
            return null;
        }

        const commands = normaliseCommands(obj.commands);
        commands.push(...normaliseCommands(obj.command));
        const style = parseCommands(commands);
        if (style.invisible) {
            return null;
        }

        let vpos = style.vposOverride;
        if (vpos === null || vpos === undefined) {
            vpos = timeToMs(obj);
        }
        if (vpos === null || vpos === undefined) {
            return null;
        }
        if (vpos < 0) {
            vpos = 0;
        }

        let no = asInt(obj.no !== undefined ? obj.no : obj.index);
        if (no === null) {
            no = index;
        }

        const posted = obj.postedAt || obj.date || '';
        return makeComment(no, vpos, body, style, isOwner, isEasy, String(posted));
    }

    function isPlainObject(v) {
        return v !== null && typeof v === 'object' && !Array.isArray(v);
    }

    // Python の _iter_list_of_dicts 相当
    function collectDicts(container) {
        const out = [];
        if (Array.isArray(container)) {
            for (const item of container) {
                if (isPlainObject(item)) {
                    out.push(item);
                }
            }
        } else if (isPlainObject(container)) {
            for (const value of Object.values(container)) {
                if (isPlainObject(value)) {
                    out.push(value);
                }
            }
        }
        return out;
    }

    function sortComments(comments) {
        comments.sort((a, b) => (a.vposMs - b.vposMs) || (a.no - b.no));
    }

    function parseCommentJson(obj) {
        const result = { comments: [], threadId: '', sourceName: '', detectedFormat: '', warnings: [] };
        const data = isPlainObject(obj) ? obj.data : null;

        if (isPlainObject(data) && ('threads' in data || 'thread' in data)) {
            result.detectedFormat = 'nvapi';
            result.threadId = String(data.threadId || data.id || '');
            let threads = data.threads;
            if (threads === undefined && isPlainObject(data.thread)) {
                threads = [data.thread];
            }
            threads = threads || [];

            for (const thread of threads) {
                if (!isPlainObject(thread)) {
                    continue;
                }
                const fork = String(thread.fork || '').toLowerCase();
                const isOwner = fork === 'owner';
                const isEasy = fork === 'easy';
                const list = Array.isArray(thread.comments) ? thread.comments : [];
                for (let idx = 0; idx < list.length; idx++) {
                    const raw = list[idx];
                    if (!isPlainObject(raw)) {
                        continue;
                    }
                    const cmt = commentFromDict(raw, isOwner, isEasy, idx);
                    if (cmt !== null) {
                        result.comments.push(cmt);
                    }
                }
            }
            if (!result.threadId) {
                const first = threads.find((t) => isPlainObject(t));
                if (first) {
                    result.threadId = String(first.id || '');
                }
            }
            for (const thread of threads) {
                if (!isPlainObject(thread)) {
                    continue;
                }
                const count = asInt(thread.commentCount) || 0;
                const got = Array.isArray(thread.comments) ? thread.comments.length : 0;
                if (count && count > got) {
                    result.warnings.push(
                        `スレッド ${thread.id} (${thread.fork}) のコメントは ` +
                        `${count} 件中 ${got} 件のみ含まれています（APIのページ分けが必要）。`
                    );
                }
            }
        } else if (isPlainObject(obj) && ['comments', 'thread', 'threads', 'list'].some((k) => k in obj)) {
            result.detectedFormat = 'list';
            let container = obj.comments;
            if (container === undefined) {
                container = obj.thread !== undefined ? obj.thread
                    : (obj.threads !== undefined ? obj.threads : obj.list);
            }
            const dicts = collectDicts(container);
            dicts.forEach((raw, idx) => {
                const cmt = commentFromDict(raw, false, false, idx);
                if (cmt !== null) {
                    result.comments.push(cmt);
                }
            });
        } else if (Array.isArray(obj)) {
            const first = obj.find((x) => isPlainObject(x));
            if (first !== undefined && Array.isArray(first.comments)) {
                // パターンB: スレッド配列
                result.detectedFormat = 'thread-array';
                for (const thread of obj) {
                    if (!isPlainObject(thread)) {
                        continue;
                    }
                    const fork = String(thread.fork || '').toLowerCase();
                    const isOwner = fork === 'owner';
                    const isEasy = fork === 'easy';
                    const list = Array.isArray(thread.comments) ? thread.comments : [];
                    for (let idx = 0; idx < list.length; idx++) {
                        const raw = list[idx];
                        if (!isPlainObject(raw)) {
                            continue;
                        }
                        const cmt = commentFromDict(raw, isOwner, isEasy, idx);
                        if (cmt !== null) {
                            result.comments.push(cmt);
                        }
                    }
                }
            } else {
                // パターンA: 各要素が直接コメント dict
                result.detectedFormat = 'array';
                for (let idx = 0; idx < obj.length; idx++) {
                    const raw = obj[idx];
                    if (!isPlainObject(raw)) {
                        continue;
                    }
                    const cmt = commentFromDict(raw, false, false, idx);
                    if (cmt !== null) {
                        result.comments.push(cmt);
                    }
                }
            }
        } else {
            throw new CommentParseError(
                "ニコ動のコメントJSONとして認識できませんでした。'data.threads' またはコメント配列が必要です。"
            );
        }

        sortComments(result.comments);
        return result;
    }

    // ------------------------------------------------------------------ XML

    function intColorToHex(value) {
        const r = (value >> 16) & 0xff;
        const g = (value >> 8) & 0xff;
        const b = value & 0xff;
        return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0').toUpperCase()).join('');
    }

    function parseCommentXml(xmlText) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(xmlText, 'application/xml');
        const parseError = doc.getElementsByTagName('parsererror');
        if (parseError && parseError.length > 0) {
            throw new CommentParseError('XMLの形式が不正です: ' + (parseError[0].textContent || '').trim().slice(0, 200));
        }

        const result = { comments: [], threadId: '', sourceName: '', detectedFormat: 'xml', warnings: [] };
        let index = 0;

        // --- <d> タグ（Bilibili互換 / 旧ニコ動形式）---
        for (const elem of Array.from(doc.getElementsByTagName('d'))) {
            let body = cleanBody((elem.textContent || '').trim());
            if (!body.trim()) {
                continue;
            }
            const pAttr = elem.getAttribute('p') || '';
            const pParts = pAttr === '' ? [] : pAttr.split(',');

            let vposMs = null;
            let no = index;
            let colorOverride = null;

            if (pParts.length > 0) {
                const v = toFiniteNumber(pParts[0]);
                if (v !== null) {
                    vposMs = Math.round(v * 1000.0);
                }
                if (pParts.length >= 4) {
                    const colorInt = asInt(pParts[3]);
                    if (colorInt !== null && colorInt !== 16777215) {
                        colorOverride = intColorToHex(colorInt);
                    }
                }
                if (pParts.length >= 8) {
                    const parsedNo = asInt(pParts[7]);
                    if (parsedNo !== null) {
                        no = parsedNo;
                    }
                }
            }
            if (vposMs === null || vposMs < 0) {
                vposMs = 0;
            }

            const mail = elem.getAttribute('mail') || '';
            const commands = mail ? mail.split(/\s+/).filter(Boolean) : [];
            let style = parseCommands(commands);
            if (style.invisible) {
                index += 1;
                continue;
            }
            if (colorOverride !== null && !style.hasColor) {
                style = Object.assign({}, style, { color: colorOverride, hasColor: true });
            }
            result.comments.push(makeComment(no, vposMs, body, style, false, false, ''));
            index += 1;
        }

        // --- <chat> タグ（ニコ動 XML ダウンロード形式、vpos はセンチ秒）---
        for (const elem of Array.from(doc.getElementsByTagName('chat'))) {
            let body = cleanBody((elem.textContent || '').trim());
            if (!body.trim()) {
                continue;
            }
            let vposMs = null;
            const rawVpos = elem.getAttribute('vpos');
            if (rawVpos !== null) {
                const v = toFiniteNumber(rawVpos);
                if (v !== null) {
                    vposMs = Math.trunc(v * 10);
                }
            }
            if (vposMs === null || vposMs < 0) {
                vposMs = 0;
            }

            let no = index;
            const rawNo = elem.getAttribute('no');
            if (rawNo !== null) {
                const parsedNo = asInt(rawNo);
                if (parsedNo !== null) {
                    no = parsedNo;
                }
            }

            const mail = elem.getAttribute('mail') || '';
            const commands = mail ? mail.split(/\s+/).filter(Boolean) : [];
            const style = parseCommands(commands);
            if (style.invisible) {
                index += 1;
                continue;
            }

            const isOwner = elem.getAttribute('fork') === 'owner';
            result.comments.push(makeComment(no, vposMs, body, style, isOwner, false, elem.getAttribute('date') || ''));
            index += 1;
        }

        sortComments(result.comments);
        return result;
    }

    // ------------------------------------------------------------------ 読み込み

    function stripBom(text) {
        return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    }

    function parseCommentText(text, fileName) {
        const name = String(fileName || '');
        const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
        let result;
        if (ext === '.xml') {
            result = parseCommentXml(stripBom(text));
        } else if (ext === '.json') {
            let obj;
            try {
                obj = JSON.parse(stripBom(text));
            } catch (err) {
                throw new CommentParseError('JSONの形式が不正です: ' + err.message);
            }
            result = parseCommentJson(obj);
        } else {
            // 拡張子なし・不明: 先頭文字で判別
            const trimmed = stripBom(text).trimStart();
            if (trimmed.startsWith('<')) {
                result = parseCommentXml(stripBom(text));
            } else {
                let obj;
                try {
                    obj = JSON.parse(stripBom(text));
                } catch (err) {
                    throw new CommentParseError('JSONの形式が不正です: ' + err.message);
                }
                result = parseCommentJson(obj);
            }
        }
        result.sourceName = name;
        if (!result.comments.length) {
            throw new CommentParseError('コメントが1件も見つかりませんでした。');
        }
        return result;
    }

    async function loadCommentFile(file) {
        let text;
        try {
            text = await file.text();
        } catch (err) {
            throw new CommentParseError('ファイルを開けません: ' + err.message);
        }
        return parseCommentText(text, file.name);
    }

    global.NicoParser = {
        CommentParseError: CommentParseError,
        parseCommentJson: parseCommentJson,
        parseCommentXml: parseCommentXml,
        parseCommentText: parseCommentText,
        loadCommentFile: loadCommentFile,
    };
})(window);
