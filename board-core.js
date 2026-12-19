/*
 * 提出ボード（Kizashi Board）の計算部分（画面に触らない・純粋な関数と保存だけ）
 *
 * - 同じファイルを、Kizashi Board（WKWebView・iPadOS 15）と Web 版（Safari のホーム画面に追加・PWA）の両方で使う。
 *   iOS 15 の Safari で動く書き方だけにする（var・function。?.・??・Array.prototype.at・structuredClone などは使わない。
 *   tests/board-compat.test.js が見張る）。
 * - 持つデータ: 名簿（studentId・氏名・出席番号・掲示除外）と申告ログ（日付・studentId・時刻・取り消し）、おやすみ、設定だけ。
 *   成績・記録は持たない。サーバーへは何も送らない。
 * - localStorage のキーはすべて kzboard_ で始める（Web 版では classroom-app と同じ origin になるため、spa_ などと混ぜない。
 *   classroom-app のキーは読まない）。
 * - node からも読める（tests/board-core.test.js）。
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.KzBoardCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var VERSION = '0.2.0';
    var KEYS = {
        roster: 'kzboard_roster',
        log: 'kzboard_log',
        rest: 'kzboard_rest',
        settings: 'kzboard_settings',
        cheer: 'kzboard_cheer'          // 「きょうは全員咲いた！」を出した日付（1 日 1 回だけ出すため）
    };
    var ROSTER_FORMAT = 'kizashi-board-roster';
    var ROSTER_VERSION = 1;
    var MAX_STUDENTS = 60;
    var MESSAGE_MAX = 40;
    var LOG_KEEP_DAYS = 120;
    var TIME_KEYS = ['morning', 'preBreak', 'breakStart', 'breakEnd', 'home'];
    var TIME_LABELS = { morning: '朝', preBreak: '中休み前', breakStart: '中休みの始まり', breakEnd: '中休みの終わり', home: '帰り' };

    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    function dateKey(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
    function timeText(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); }
    function minutesOf(hhmm) {
        var m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm == null ? '' : hhmm));
        return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    }
    function copyEntries(log) { return (log && log.entries ? log.entries : []).map(function (e) { var c = {}; for (var k in e) if (Object.prototype.hasOwnProperty.call(e, k)) c[k] = e[k]; return c; }); }

    // ---- 設定 ----
    function defaultSettings() {
        return {
            times: { morning: '08:00', preBreak: '10:10', breakStart: '10:15', breakEnd: '10:35', home: '15:30' },
            messages: {
                morning: '提出物を出したら、自分の名前をタップしよう',
                preBreak: 'つぼみの人は、中休みにチャレンジしよう',
                break: 'できたら、自分の名前をタップしよう',
                home: 'きょうの結果',
                homeNote: 'まだの人は、家で取り組んでみよう'
            }
        };
    }
    function validateTimes(times) {
        if (!times || typeof times !== 'object') return { ok: false, error: '時刻がありません' };
        var prev = null, prevKey = null;
        for (var i = 0; i < TIME_KEYS.length; i++) {
            var k = TIME_KEYS[i], m = minutesOf(times[k]);
            if (m === null) return { ok: false, error: TIME_LABELS[k] + 'の時刻を「08:00」の形で入れてください' };
            if (prev !== null && m <= prev) return { ok: false, error: TIME_LABELS[k] + 'は' + TIME_LABELS[prevKey] + 'より後の時刻にしてください' };
            prev = m; prevKey = k;
        }
        return { ok: true };
    }
    function normalizeSettings(obj) {
        var d = defaultSettings(), out = defaultSettings();
        if (!obj || typeof obj !== 'object') return out;
        if (obj.times && typeof obj.times === 'object') {
            var t = {};
            TIME_KEYS.forEach(function (k) { t[k] = obj.times[k] !== undefined ? String(obj.times[k]) : d.times[k]; });
            if (validateTimes(t).ok) out.times = t;
        }
        if (obj.messages && typeof obj.messages === 'object') {
            Object.keys(d.messages).forEach(function (k) {
                var v = obj.messages[k];
                v = (typeof v === 'string') ? v.replace(/\s+/g, ' ').trim() : '';
                out.messages[k] = v ? v.slice(0, MESSAGE_MAX) : d.messages[k];
            });
        }
        return out;
    }

    // ---- 時間帯 ----
    // morning: 朝（朝の時刻より前も含む）／preBreak: 中休み前／break: 中休み／day: 中休みのあと〜帰りの前／home: 帰り
    function atMinutes(now, minutes) { var d = new Date(now.getTime()); d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0); return d; }
    function phaseAt(now, settings) {
        var s = normalizeSettings(settings), t = s.times;
        var m = now.getHours() * 60 + now.getMinutes();
        var pre = minutesOf(t.preBreak), bs = minutesOf(t.breakStart), be = minutesOf(t.breakEnd), home = minutesOf(t.home);
        if (m >= home) return { id: 'home', countdownTo: null };
        if (m >= be) return { id: 'day', countdownTo: null };
        if (m >= bs) return { id: 'break', countdownTo: atMinutes(now, be) };
        if (m >= pre) return { id: 'preBreak', countdownTo: atMinutes(now, bs) };
        return { id: 'morning', countdownTo: null };
    }
    function countdownText(now, to) {
        var sec = Math.max(0, Math.ceil((to.getTime() - now.getTime()) / 1000));
        return pad2(Math.floor(sec / 60)) + ':' + pad2(sec % 60);
    }
    // 見出しのカウントダウンの文。lead（前の言葉）・num（大きく出す部分）・tail（後ろの言葉）。出さない時間帯は null
    // - 中休み前: 「中休みまで あと m分」（分は切り捨て。1分未満は「中休みまで まもなく」）
    // - 中休み中: 「中休みが終わるまで mm:ss」
    function countdownLabel(now, phase) {
        if (!phase || !phase.countdownTo) return null;
        if (phase.id === 'preBreak') {
            var sec = Math.max(0, Math.ceil((phase.countdownTo.getTime() - now.getTime()) / 1000));
            if (sec < 60) return { lead: '中休みまで', num: 'まもなく', tail: '' };
            return { lead: '中休みまで あと', num: String(Math.floor(sec / 60)), tail: '分' };
        }
        if (phase.id === 'break') return { lead: '中休みが終わるまで', num: countdownText(now, phase.countdownTo), tail: '' };
        return null;
    }

    // ---- 名簿 ----
    function sortStudents(list) {
        return list.slice().sort(function (a, b) {
            var an = a.number == null ? Infinity : a.number, bn = b.number == null ? Infinity : b.number;
            if (an !== bn) return an < bn ? -1 : 1;
            return 0;
        });
    }
    function parseRoster(text) {
        var obj;
        try { obj = JSON.parse(String(text)); } catch (e) { return { ok: false, error: 'ファイルを読めませんでした（ボード用の名簿のファイルを選んでください）' }; }
        if (!obj || typeof obj !== 'object' || obj.format !== ROSTER_FORMAT) return { ok: false, error: 'ボード用の名簿のファイルではありません（Kizashi の名簿の画面の「ボード用名簿の書き出し」で作ったファイルを選んでください）' };
        if (typeof obj.version !== 'number' || obj.version > ROSTER_VERSION) return { ok: false, error: 'このボードより新しい形の名簿です（ボードを新しくしてください）' };
        if (!Array.isArray(obj.students) || obj.students.length === 0) return { ok: false, error: '名簿に児童がいません' };
        if (obj.students.length > MAX_STUDENTS) return { ok: false, error: '名簿の人数が多すぎます（' + MAX_STUDENTS + '人まで）' };
        var seen = {}, out = [];
        for (var i = 0; i < obj.students.length; i++) {
            var s = obj.students[i] || {};
            var id = typeof s.studentId === 'string' ? s.studentId.trim() : '';
            var name = typeof s.name === 'string' ? s.name.replace(/\s+/g, ' ').trim() : '';
            if (!id) return { ok: false, error: (i + 1) + '人目の児童に ID がありません' };
            if (!name) return { ok: false, error: (i + 1) + '人目の児童の氏名が空です' };
            if (seen[id]) return { ok: false, error: '同じ ID の児童が2人います' };
            seen[id] = true;
            var num = (typeof s.number === 'number' && isFinite(s.number)) ? s.number : null;
            var st = { studentId: id, name: name, number: num };
            if (s.boardSkip === true) st.boardSkip = true;
            out.push(st);
        }
        var roster = { version: ROSTER_VERSION, importedAt: new Date().toISOString(), students: sortStudents(out) };
        var shown = roster.students.filter(function (x) { return x.boardSkip !== true; }).length;
        if (shown === 0) return { ok: false, error: 'ボードに出す児童がいません（全員が「提出ボードに出さない」になっています）' };
        return { ok: true, roster: roster, total: roster.students.length, shown: shown };
    }
    function visibleStudents(roster) {
        if (!roster || !Array.isArray(roster.students)) return [];
        return sortStudents(roster.students.filter(function (s) { return s && s.boardSkip !== true; }));
    }
    function isVisible(roster, id) {
        return visibleStudents(roster).some(function (s) { return s.studentId === id; });
    }

    // ---- おやすみ ----
    function emptyRest() { return { date: '', ids: [] }; }
    function restIds(rest, day) { return (rest && rest.date === day && Array.isArray(rest.ids)) ? rest.ids.slice() : []; }
    function setRest(rest, day, id, on) {
        var ids = restIds(rest, day).filter(function (x) { return x !== id; });
        if (on) ids.push(id);
        return { date: day, ids: ids };
    }

    // ---- 申告ログ ----
    function emptyLog() { return { version: 1, entries: [] }; }
    function activeIndex(entries, day, id) {
        for (var i = entries.length - 1; i >= 0; i--) {
            var e = entries[i];
            if (e.date === day && e.studentId === id && !e.cancelledAt) return i;
        }
        return -1;
    }
    // roster・rest を渡したときは、名簿にいない子・掲示除外・おやすみの子は申告できない（ログは同じものを返す）
    function bloom(log, id, now, roster, rest) {
        var day = dateKey(now);
        if (roster && !isVisible(roster, id)) return log;
        if (rest && restIds(rest, day).indexOf(id) >= 0) return log;
        var entries = copyEntries(log);
        if (activeIndex(entries, day, id) >= 0) return log;
        entries.push({ date: day, studentId: id, time: timeText(now) });
        return { version: 1, entries: entries };
    }
    function cancel(log, id, now) {
        var day = dateKey(now), entries = copyEntries(log), i = activeIndex(entries, day, id);
        if (i < 0) return log;
        entries[i].cancelledAt = timeText(now);
        return { version: 1, entries: entries };
    }
    function resetDay(log, now) {
        var day = dateKey(now), t = timeText(now), entries = copyEntries(log);
        entries.forEach(function (e) { if (e.date === day && !e.cancelledAt) { e.cancelledAt = t; e.reason = 'reset'; } });
        return { version: 1, entries: entries };
    }
    function pruneLog(log, today, keepDays) {
        var parts = String(today).split('-');
        var limit = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]) - (keepDays || LOG_KEEP_DAYS));
        var lim = dateKey(limit);
        return { version: 1, entries: copyEntries(log).filter(function (e) { return e.date >= lim; }) };
    }

    // ---- 状態 ----
    function statusMap(roster, log, rest, day) {
        var out = {}, entries = (log && log.entries) || [], resting = restIds(rest, day);
        visibleStudents(roster).forEach(function (s) {
            if (resting.indexOf(s.studentId) >= 0) out[s.studentId] = 'rest';
            else out[s.studentId] = activeIndex(entries, day, s.studentId) >= 0 ? 'bloom' : 'bud';
        });
        return out;
    }
    function bloomCount(map) {
        var n = 0;
        for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k) && map[k] === 'bloom') n++;
        return n;
    }
    // 花の数の母数（おやすみを除いた、ボードに出ている人数）
    function targetCount(map) {
        var n = 0;
        for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k) && map[k] !== 'rest') n++;
        return n;
    }
    // おやすみ以外の全員が開花したか（1 人もいなければ false）
    function allBloomed(map) {
        var t = targetCount(map);
        return t > 0 && bloomCount(map) === t;
    }

    // ---- 保存 ----
    function createStore(storage) {
        function read(key) {
            try { var v = storage.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
        }
        function write(key, value) {
            try { storage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
        }
        return {
            load: function () {
                var roster = read(KEYS.roster), log = read(KEYS.log), rest = read(KEYS.rest);
                if (!roster || !Array.isArray(roster.students)) roster = null;
                if (!log || !Array.isArray(log.entries)) log = emptyLog();
                if (!rest || !Array.isArray(rest.ids)) rest = emptyRest();
                var cheer = read(KEYS.cheer);
                return { roster: roster, log: log, rest: rest, settings: normalizeSettings(read(KEYS.settings)), cheer: typeof cheer === 'string' ? cheer : '' };
            },
            saveRoster: function (r) { return write(KEYS.roster, r); },
            saveLog: function (l) { return write(KEYS.log, l); },
            saveRest: function (r) { return write(KEYS.rest, r); },
            saveSettings: function (s) { return write(KEYS.settings, s); },
            saveCheer: function (day) { return write(KEYS.cheer, day); }
        };
    }

    return {
        VERSION: VERSION, KEYS: KEYS, ROSTER_FORMAT: ROSTER_FORMAT, ROSTER_VERSION: ROSTER_VERSION,
        MESSAGE_MAX: MESSAGE_MAX, LOG_KEEP_DAYS: LOG_KEEP_DAYS, TIME_KEYS: TIME_KEYS, TIME_LABELS: TIME_LABELS,
        dateKey: dateKey, timeText: timeText, minutesOf: minutesOf,
        defaultSettings: defaultSettings, validateTimes: validateTimes, normalizeSettings: normalizeSettings,
        phaseAt: phaseAt, countdownText: countdownText, countdownLabel: countdownLabel,
        parseRoster: parseRoster, visibleStudents: visibleStudents,
        emptyRest: emptyRest, restIds: restIds, setRest: setRest,
        emptyLog: emptyLog, bloom: bloom, cancel: cancel, resetDay: resetDay, pruneLog: pruneLog,
        statusMap: statusMap, bloomCount: bloomCount, targetCount: targetCount, allBloomed: allBloomed, createStore: createStore
    };
});
