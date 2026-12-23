/* ニコニコ動画のコメント JSON / XML を読み込み、コメント一覧に変換するモジュール。
 * 既存の Python 版 niconico_comments/comment_parser.py を移植したもの。
 *
 * 対応形式:
 *   1. nvapi JSON  (data.threads[].comments[])
 *   2. 配列 / オブジェクト形式  ([{vpos, body, commands}], {comments: [...]})
 *   3. スレッド配列形式  ([{comments: [...], fork: "..."}])
 *   4. XML  (<d p="vpos,type,size,color,...,no" mail="...">本文</d> / <chat vpos="..." mail="...">本文</chat>)
 *      ※ 属性値や本文に未エスケープの '<' '>' '&' '"' 等を含む壊れた XML も緩容パーサーで自動修復して読み込む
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

    // Python の html.unescape 相当（よく使われる名前付き実体 + 数値文字参照）
    const NAMED_ENTITIES = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
        iexcl: '\u00A1', cent: '\u00A2', pound: '\u00A3', curren: '\u00A4', yen: '\u00A5',
        brvbar: '\u00A6', sect: '\u00A7', uml: '\u00A8', copy: '\u00A9', ordf: '\u00AA',
        laquo: '\u00AB', not: '\u00AC', shy: '\u00AD', reg: '\u00AE', macr: '\u00AF',
        deg: '\u00B0', plusmn: '\u00B1', sup2: '\u00B2', sup3: '\u00B3', acute: '\u00B4',
        micro: '\u00B5', para: '\u00B6', middot: '\u00B7', cedil: '\u00B8', sup1: '\u00B9',
        ordm: '\u00BA', raquo: '\u00BB', frac14: '\u00BC', frac12: '\u00BD', frac34: '\u00BE',
        iquest: '\u00BF', times: '\u00D7', divide: '\u00F7',
        OElig: '\u0152', oelig: '\u0153', Scaron: '\u0160', scaron: '\u0161', Yuml: '\u0178',
        circ: '\u02C6', tilde: '\u02DC', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
        zwnj: '\u200C', zwj: '\u200D', lrm: '\u200E', rlm: '\u200F',
        ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201A',
        ldquo: '\u201C', rdquo: '\u201D', bdquo: '\u201E', dagger: '\u2020', Dagger: '\u2021',
        bull: '\u2022', hellip: '\u2026', permil: '\u2030', prime: '\u2032', Prime: '\u2033',
        lsaquo: '\u2039', rsaquo: '\u203A', oline: '\u203E', frasl: '\u2044', euro: '\u20AC',
        trade: '\u2122', larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193',
        harr: '\u2194', crarr: '\u21B5', lArr: '\u21D0', uArr: '\u21D1', rArr: '\u21D2',
        dArr: '\u21D3', hArr: '\u21D4', forall: '\u2200', part: '\u2202', exist: '\u2203',
        empty: '\u2205', nabla: '\u2207', isin: '\u2208', notin: '\u2209', ni: '\u220B',
        prod: '\u220F', sum: '\u2211', minus: '\u2212', lowast: '\u2217', radic: '\u221A',
        prop: '\u221D', infin: '\u221E', ang: '\u2220', and: '\u2227', or: '\u2228',
        cap: '\u2229', cup: '\u222A', int: '\u222B', there4: '\u2234', sim: '\u223C',
        cong: '\u2245', asymp: '\u2248', ne: '\u2260', equiv: '\u2261', le: '\u2264',
        ge: '\u2265', sub: '\u2282', sup: '\u2283', nsub: '\u2284', sube: '\u2286',
        supe: '\u2287', oplus: '\u2295', otimes: '\u2297', perp: '\u22A5', sdot: '\u22C5',
        lceil: '\u2308', rceil: '\u2309', lfloor: '\u230A', rfloor: '\u230B',
        lang: '\u2329', rang: '\u232A', loz: '\u25CA', spades: '\u2660', clubs: '\u2663',
        hearts: '\u2665', diams: '\u2666',
        alpha: '\u03B1', beta: '\u03B2', gamma: '\u03B3', delta: '\u03B4', epsilon: '\u03B5',
        zeta: '\u03B6', eta: '\u03B7', theta: '\u03B8', iota: '\u03B9', kappa: '\u03BA',
        lambda: '\u03BB', mu: '\u03BC', nu: '\u03BD', xi: '\u03BE', omicron: '\u03BF',
        pi: '\u03C0', rho: '\u03C1', sigma: '\u03C3', sigmaf: '\u03C2', tau: '\u03C4',
        upsilon: '\u03C5', phi: '\u03C6', chi: '\u03C7', psi: '\u03C8', omega: '\u03C9',
        Alpha: '\u0391', Beta: '\u0392', Gamma: '\u0393', Delta: '\u0394', Epsilon: '\u0395',
        Zeta: '\u0396', Eta: '\u0397', Theta: '\u0398', Iota: '\u0399', Kappa: '\u039A',
        Lambda: '\u039B', Mu: '\u039C', Nu: '\u039D', Xi: '\u039E', Omicron: '\u039F',
        Pi: '\u03A0', Rho: '\u03A1', Sigma: '\u03A3', Tau: '\u03A4', Upsilon: '\u03A5',
        Phi: '\u03A6', Chi: '\u03A7', Psi: '\u03A8', Omega: '\u03A9',
    };

    // CP1252 の 0x80-0x9F 相当（Python html.unescape と同じ扱い）
    const CP1252_MAP = {
        0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
        0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160',
        0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
        0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
        0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153',
        0x9E: '\u017E', 0x9F: '\u0178',
    };

    function decodeNumericCodePoint(cp) {
        if (cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
            return '\uFFFD';
        }
        if (cp === 0x0D) {
            return '\r';
        }
        if (Object.prototype.hasOwnProperty.call(CP1252_MAP, cp)) {
            return CP1252_MAP[cp];
        }
        if (
            (cp >= 0x01 && cp <= 0x08) ||
            cp === 0x0B ||
            cp === 0x0C ||
            (cp >= 0x0E && cp <= 0x1F) ||
            (cp >= 0x7F && cp <= 0x9F) ||
            (cp >= 0xFDD0 && cp <= 0xFDEF) ||
            (cp & 0xFFFF) === 0xFFFE ||
            (cp & 0xFFFF) === 0xFFFF
        ) {
            return '';
        }
        try {
            return String.fromCodePoint(cp);
        } catch (err) {
            return '\uFFFD';
        }
    }

    function unescapeHtml(text) {
        return String(text === null || text === undefined ? '' : text).replace(
            /&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[A-Za-z][A-Za-z0-9]+);?/g,
            function (match, body) {
                if (body.charAt(0) === '#') {
                    const isHex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
                    const cp = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
                    if (!isFinite(cp)) {
                        return match;
                    }
                    return decodeNumericCodePoint(cp);
                }
                if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) {
                    return NAMED_ENTITIES[body];
                }
                return match;
            }
        );
    }

    function intColorToHex(value) {
        const r = (value >> 16) & 0xff;
        const g = (value >> 8) & 0xff;
        const b = value & 0xff;
        return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0').toUpperCase()).join('');
    }

    // <d> タグの属性と本文から Comment を生成する（Python の _comment_from_d 相当）
    function commentFromD(attrs, rawBody, index) {
        const body = cleanBody(String(rawBody === null || rawBody === undefined ? '' : rawBody).trim());
        if (!body.trim()) {
            return null;
        }

        // p 属性: "vpos,type,size,color,date,pool,userId,no"
        const pAttr = attrs.p || '';
        const pParts = pAttr === '' ? [] : pAttr.split(',');

        let vposMs = null;
        let no = index;
        let colorOverride = null;

        if (pParts.length > 0) {
            // vpos (秒 → ミリ秒)
            const v = toFiniteNumber(pParts[0]);
            if (v !== null) {
                vposMs = Math.round(v * 1000.0);
            }
            // color (10進 RGB 整数)
            if (pParts.length >= 4) {
                const colorInt = asInt(pParts[3]);
                // 16777215 (0xFFFFFF) は白（デフォルト）なので上書きしない
                if (colorInt !== null && colorInt !== 16777215) {
                    colorOverride = intColorToHex(colorInt);
                }
            }
            // no (コメント番号)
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

        // mail 属性がコマンド文字列（スペース区切り）
        const mail = attrs.mail || '';
        const commands = mail ? mail.split(/\s+/).filter(Boolean) : [];
        let style = parseCommands(commands);
        if (style.invisible) {
            return null;
        }
        // p 属性の color が mail のコマンドより優先される場合のみ上書き
        // （mail に色コマンドが既にある場合は mail を優先）
        if (colorOverride !== null && !style.hasColor) {
            style = Object.assign({}, style, { color: colorOverride, hasColor: true });
        }

        return makeComment(no, vposMs, body, style, false, false, '');
    }

    // <chat> タグの属性と本文から Comment を生成する（Python の _comment_from_chat 相当）
    function commentFromChat(attrs, rawBody, index) {
        const body = cleanBody(String(rawBody === null || rawBody === undefined ? '' : rawBody).trim());
        if (!body.trim()) {
            return null;
        }

        // vpos: センチ秒 → ミリ秒 (×10)
        let vposMs = null;
        const rawVpos = Object.prototype.hasOwnProperty.call(attrs, 'vpos') ? attrs.vpos : null;
        if (rawVpos !== null && rawVpos !== undefined) {
            const v = toFiniteNumber(rawVpos);
            if (v !== null) {
                vposMs = Math.trunc(v * 10);
            }
        }
        if (vposMs === null || vposMs < 0) {
            vposMs = 0;
        }

        let no = index;
        const rawNo = Object.prototype.hasOwnProperty.call(attrs, 'no') ? attrs.no : null;
        if (rawNo !== null && rawNo !== undefined) {
            const parsedNo = asInt(rawNo);
            if (parsedNo !== null) {
                no = parsedNo;
            }
        }

        // mail 属性がコマンド文字列
        const mail = attrs.mail || '';
        const commands = mail ? mail.split(/\s+/).filter(Boolean) : [];
        const style = parseCommands(commands);
        if (style.invisible) {
            return null;
        }

        // 投稿者コメント判定 (fork="owner")
        const isOwner = attrs.fork === 'owner';
        return makeComment(no, vposMs, body, style, isOwner, false, attrs.date || '');
    }

    function elementAttrs(elem) {
        const attrs = {};
        const list = elem.attributes || [];
        for (let i = 0; i < list.length; i++) {
            attrs[list[i].name] = list[i].value;
        }
        return attrs;
    }

    // ------------------------------------------------------------------ XML 緩容パーサー

    const INVALID_XML_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
    const ATTR_NAME_RE = /[A-Za-z_][A-Za-z0-9_:-]*/y;
    const NEXT_ATTR_RE = /[A-Za-z_][A-Za-z0-9_:-]*\s*=/y;

    function isTagSpace(ch) {
        return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
    }

    function matchAt(re, text, index) {
        re.lastIndex = index;
        return re.exec(text);
    }

    function countChar(text, ch) {
        let count = 0;
        for (let i = 0; i < text.length; i++) {
            if (text[i] === ch) {
                count += 1;
            }
        }
        return count;
    }

    // 開始タグの属性部を読み取る（Python の _parse_start_tag 相当）。
    // 属性値内の未エスケープ文字に耐える緩容パーサー。
    function parseStartTag(text, pos) {
        const n = text.length;
        const attrs = {};
        let i = pos;

        while (i < n) {
            // 空白をスキップ
            while (i < n && isTagSpace(text[i])) {
                i += 1;
            }
            if (i >= n) {
                return null;
            }
            const ch = text[i];
            if (ch === '>') {
                return { attrs: attrs, afterGt: i + 1, selfClosing: false };
            }
            if (ch === '/' && i + 1 < n && text[i + 1] === '>') {
                return { attrs: attrs, afterGt: i + 2, selfClosing: true };
            }

            const m = matchAt(ATTR_NAME_RE, text, i);
            if (m === null) {
                // 想定外の文字が属性間にある場合は次の '>' まで読み飛ばす
                const gt = text.indexOf('>', i);
                if (gt < 0) {
                    return null;
                }
                return { attrs: attrs, afterGt: gt + 1, selfClosing: gt > i ? text[gt - 1] === '/' : false };
            }
            const name = m[0];
            i = ATTR_NAME_RE.lastIndex;

            while (i < n && isTagSpace(text[i])) {
                i += 1;
            }
            if (i >= n || text[i] !== '=') {
                attrs[name] = '';
                continue;
            }
            i += 1;
            while (i < n && isTagSpace(text[i])) {
                i += 1;
            }
            if (i >= n) {
                return null;
            }

            const quote = text[i];
            if (quote === '"' || quote === "'") {
                i += 1;
                const valStart = i;
                let closed = false;
                while (i < n) {
                    const qPos = text.indexOf(quote, i);
                    if (qPos < 0) {
                        return null;
                    }
                    // 閉じクォートの後がタグ終端か次の属性か判定する
                    let j = qPos + 1;
                    while (j < n && isTagSpace(text[j])) {
                        j += 1;
                    }
                    if (j >= n) {
                        return null;
                    }
                    const valSoFar = text.slice(valStart, qPos);
                    if (text[j] === '/' && j + 1 < n && text[j + 1] === '>') {
                        attrs[name] = unescapeHtml(valSoFar);
                        i = qPos + 1;
                        closed = true;
                        break;
                    }
                    if (text[j] === '>') {
                        // mail="cyan <font size="5">" のように未閉鎖の '<' がある場合は値の一部
                        if (countChar(valSoFar, '<') > countChar(valSoFar, '>')) {
                            i = qPos + 1;
                            continue;
                        }
                        attrs[name] = unescapeHtml(valSoFar);
                        i = qPos + 1;
                        closed = true;
                        break;
                    }
                    // 次の属性らしき並びか（例: ` date="123"`）
                    if (isTagSpace(text[qPos + 1]) && matchAt(NEXT_ATTR_RE, text, j) !== null) {
                        // mail="cyan size="70%" foo="bar"" のように内部の引用符が奇数なら続行
                        if (countChar(valSoFar, quote) % 2 === 0) {
                            attrs[name] = unescapeHtml(valSoFar);
                            i = qPos + 1;
                            closed = true;
                            break;
                        }
                    }
                    i = qPos + 1;
                }
                if (!closed) {
                    return null;
                }
            } else {
                // クォート無しの属性値
                const valStart = i;
                while (i < n && !isTagSpace(text[i]) && text[i] !== '/' && text[i] !== '>') {
                    i += 1;
                }
                attrs[name] = unescapeHtml(text.slice(valStart, i));
            }
        }
        return null;
    }

    // 属性値や本文に未エスケープの '<', '>', '&', '"' 等を含む XML を緩容に読み込む。
    function parseCommentXmlLenient(xmlText) {
        const text = String(xmlText === null || xmlText === undefined ? '' : xmlText).replace(INVALID_XML_CHAR_RE, '');
        const result = { comments: [], threadId: '', sourceName: '', detectedFormat: 'xml', warnings: [] };
        const tagOpenRe = /<(chat|d)(?=[\s/>])/g;
        let index = 0;
        let pos = 0;
        const n = text.length;

        while (pos < n) {
            tagOpenRe.lastIndex = pos;
            const m = tagOpenRe.exec(text);
            if (m === null) {
                break;
            }
            const tag = m[1];
            const afterName = m.index + m[0].length;
            const parsed = parseStartTag(text, afterName);
            if (parsed === null) {
                pos = afterName;
                continue;
            }
            const attrs = parsed.attrs;
            const afterGt = parsed.afterGt;
            if (parsed.selfClosing) {
                pos = afterGt;
                continue;
            }
            const closeTag = '</' + tag + '>';
            const closePos = text.indexOf(closeTag, afterGt);
            if (closePos < 0) {
                break;
            }
            const rawBody = unescapeHtml(text.slice(afterGt, closePos));
            pos = closePos + closeTag.length;

            const cmt = tag === 'd'
                ? commentFromD(attrs, rawBody, index)
                : commentFromChat(attrs, rawBody, index);
            index += 1;
            if (cmt !== null) {
                result.comments.push(cmt);
            }
        }

        sortComments(result.comments);
        return result;
    }

    function parseCommentXml(xmlText) {
        const text = stripBom(xmlText === null || xmlText === undefined ? '' : String(xmlText));

        if (typeof DOMParser === 'undefined') {
            const recovered = parseCommentXmlLenient(text);
            if (!recovered.comments.length) {
                throw new CommentParseError('XMLの形式が不正です: XMLパーサーを利用できません。');
            }
            return recovered;
        }

        let doc = null;
        let parseErrorMessage = '';
        try {
            const parser = new DOMParser();
            doc = parser.parseFromString(text, 'application/xml');
            const parseErrors = doc.getElementsByTagName('parsererror');
            if (parseErrors && parseErrors.length > 0) {
                parseErrorMessage = (parseErrors[0].textContent || '').trim().slice(0, 200);
            } else if (doc.documentElement && String(doc.documentElement.nodeName).toLowerCase() === 'parsererror') {
                parseErrorMessage = (doc.documentElement.textContent || '').trim().slice(0, 200);
            }
        } catch (err) {
            parseErrorMessage = err && err.message ? String(err.message) : String(err);
            doc = null;
        }

        if (doc === null || parseErrorMessage !== '') {
            // 標準パーサーで失敗 → 緩容パーサーでフォールバック読み込み
            const recovered = parseCommentXmlLenient(text);
            if (!recovered.comments.length) {
                throw new CommentParseError(
                    'XMLの形式が不正です: ' + (parseErrorMessage || 'XMLを解析できませんでした')
                );
            }
            recovered.warnings.push(
                `XMLの一部に不正な表記があったため自動修復して読み込みました (${parseErrorMessage || 'XMLを解析できませんでした'})。`
            );
            return recovered;
        }

        const result = { comments: [], threadId: '', sourceName: '', detectedFormat: 'xml', warnings: [] };
        let index = 0;

        // --- <d> タグ（Bilibili互換 / 旧ニコ動形式）---
        for (const elem of Array.from(doc.getElementsByTagName('d'))) {
            const cmt = commentFromD(elementAttrs(elem), elem.textContent || '', index);
            index += 1;
            if (cmt !== null) {
                result.comments.push(cmt);
            }
        }

        // --- <chat> タグ（ニコ動 XML ダウンロード形式、vpos はセンチ秒）---
        for (const elem of Array.from(doc.getElementsByTagName('chat'))) {
            const cmt = commentFromChat(elementAttrs(elem), elem.textContent || '', index);
            index += 1;
            if (cmt !== null) {
                result.comments.push(cmt);
            }
        }

        sortComments(result.comments);
        return result;
    }

    // ------------------------------------------------------------------ 読み込み

    function stripBom(text) {
        return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    }

    async function readFileTextWithFallback(file) {
        // Python 版と同じく UTF-8 (BOM可) を優先し、失敗時は Shift_JIS (cp932) → 置換付き UTF-8
        const TextDecoderCtor = typeof TextDecoder !== 'undefined' ? TextDecoder : (global.TextDecoder || null);
        if (file && typeof file.arrayBuffer === 'function' && TextDecoderCtor) {
            const raw = await file.arrayBuffer();
            const bytes = new Uint8Array(raw);
            for (const enc of ['utf-8', 'shift_jis']) {
                try {
                    return new TextDecoderCtor(enc, { fatal: true }).decode(bytes);
                } catch (err) {
                    /* この文字コードでは読めなかった → 次を試す */
                }
            }
            return new TextDecoderCtor('utf-8').decode(bytes);
        }
        return await file.text();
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
            text = await readFileTextWithFallback(file);
        } catch (err) {
            throw new CommentParseError('ファイルを開けません: ' + (err && err.message ? err.message : String(err)));
        }
        return parseCommentText(text, file.name);
    }

    global.NicoParser = {
        CommentParseError: CommentParseError,
        parseCommentJson: parseCommentJson,
        parseCommentXml: parseCommentXml,
        parseCommentXmlLenient: parseCommentXmlLenient,
        parseCommentText: parseCommentText,
        loadCommentFile: loadCommentFile,
    };
})(window);
