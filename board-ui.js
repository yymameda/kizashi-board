/*
 * 提出ボードの画面（board-core.js の計算を使って描く・操作を受ける）
 * - iOS 15 の Safari・WKWebView で動く書き方だけ（tests/board-compat.test.js）
 * - 時計は 1 秒ごと（中休み前・中休みのカウントダウン中）か 20 秒ごとに見直すだけ。アニメーションのループはしない
 * - テスト用: window.__kzBoardNow（ミリ秒）を置くと、その時刻として動く。KzBoardUI.tick() で見直す
 */
(function () {
    'use strict';
    var KB = window.KzBoardCore;
    var HOLD_MS = 3000;          // 取り消しの長押し
    var HINT_MS = 3000;          // 見出しの 2 行目に出す案内の長さ
    var CHEER_MS = 5000;         // 「きょうは全員咲いた！」を出しておく長さ
    var MENU_HOLD_MS = 3000;     // 先生用メニューの長押し（左上）
    var MOVE_LIMIT = 14;         // これ以上指が動いたらタップとみなさない

    var store = KB.createStore(window.localStorage);
    var data = store.load();     // { roster, log, rest, settings }
    var shownDay = '';           // 描いている日付
    var shownPhase = '';
    var lastStates = {};         // studentId → 状態（前回描いたもの）
    var tickTimer = null;
    var pendingRoster = null;    // 取り込む前の名簿（確かめ中）
    var resetArmed = null;       // 全リセットの 1 回目を押した時刻のタイマー
    var garden = { count: 0, total: 0 };   // 花畑に描いている数（画面の大きさが変わったら並べ直す）

    function now() { return typeof window.__kzBoardNow === 'number' ? new Date(window.__kzBoardNow) : new Date(); }
    function today() { return KB.dateKey(now()); }
    function $(id) { return document.getElementById(id); }
    function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

    // ---- 絵（つぼみ・咲いた花・おやすみ）。v0.3.0: 3 つの状態を地の明るさ・絵・文字・枠で変える ----
    // 赤は使わない。赤と緑を並べない（つぼみの茎は青みの緑・ふくらみは黄、咲いた花はクリームと橙）
    // おやすみは絵を置かず、大きな「休」の字だけ
    var ICON = {
        bud: '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 60 V30" stroke="#2F7A78" stroke-width="5" stroke-linecap="round" fill="none"/>'
            + '<path d="M32 48 C22 48 16 41 15 35 C24 34 30 40 32 48 Z" fill="#2F7A78"/>'
            + '<path d="M32 6 C41 13 43 24 39 31 C37 34 34 36 32 36 C30 36 27 34 25 31 C21 24 23 13 32 6 Z" fill="#F2C94C" stroke="#8A6A00" stroke-width="2"/></svg>',
        // カードいっぱいの大きな花（名前の後ろに置く。花びらは明るいクリーム・まん中は淡い橙。線を引かないので、濃い字がどこでも読める）
        bloom: '<svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid meet" aria-hidden="true">'
            + '<g fill="#FFE3A0"><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(0 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(45 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(90 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(135 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(180 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(225 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(270 50 50)"/><ellipse cx="50" cy="22" rx="15" ry="22" transform="rotate(315 50 50)"/></g>'
            + '<circle cx="50" cy="50" r="17" fill="#FFC24D"/></svg>',
        rest: '<span class="kb-rest-glyph">休</span>',
        gflower: '<svg viewBox="0 0 26 34" aria-hidden="true"><path d="M13 34 V18" stroke="#2F7A78" stroke-width="2.5" fill="none"/>'
            + '<g fill="#FFC94A" stroke="#B86A00" stroke-width="0.8"><circle cx="13" cy="5" r="4.5"/><circle cx="21" cy="10" r="4.5"/><circle cx="18" cy="18" r="4.5"/><circle cx="8" cy="18" r="4.5"/><circle cx="5" cy="10" r="4.5"/></g>'
            + '<circle cx="13" cy="12" r="4" fill="#F7931E"/></svg>'
    };
    var WORD = { bud: 'チャレンジ中', bloom: 'できた！', rest: 'おやすみ' };

    // ---- 高さ（iOS 15 の 100vh のずれを避ける） ----
    function fitAppHeight() { document.documentElement.style.setProperty('--kb-app-h', window.innerHeight + 'px'); }

    // ---- お知らせ ----
    var toastTimer = null;
    function toast(msg) {
        var el = $('kbToast');
        el.textContent = msg;
        el.className = 'kb-toast kb-show';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.className = 'kb-toast'; }, 2600);
    }

    // ---- 見出しの 2 行目の案内（取り消しの案内など。カードには重ねない） ----
    var hintTimer = null;
    function hint(msg) {
        var el = $('kbHint');
        el.textContent = msg;
        el.hidden = false;
        $('kbSub').hidden = true;
        clearTimeout(hintTimer);
        hintTimer = setTimeout(function () {
            hintTimer = null;
            el.hidden = true; el.textContent = '';
            renderHeader();
        }, HINT_MS);
    }

    // ---- 全員咲いた（1 日 1 回だけ） ----
    var cheerTimer = null;
    function showCheer() {
        var el = $('kbCheer');
        clearTimeout(cheerTimer);
        el.className = 'kb-cheer';
        el.hidden = false;
        cheerTimer = setTimeout(function () {
            el.className = 'kb-cheer kb-out';
            cheerTimer = setTimeout(function () { el.hidden = true; el.className = 'kb-cheer'; }, 600);
        }, CHEER_MS);
    }
    function checkCheer(map) {
        var day = today();
        if (data.cheer === day || !KB.allBloomed(map)) return;
        data.cheer = day;
        store.saveCheer(day);
        showCheer();
    }

    // ---- 見出し ----
    function renderHeader() {
        var n = now(), ph = KB.phaseAt(n, data.settings), m = data.settings.messages;
        var msg = ph.id === 'preBreak' ? m.preBreak : ph.id === 'break' ? m.break : ph.id === 'home' ? m.home : m.morning;
        if ($('kbMessage').textContent !== msg) $('kbMessage').textContent = msg;
        var sub = $('kbSub');
        if (ph.id === 'home') { sub.textContent = m.homeNote; sub.hidden = hintTimer !== null; } else { sub.hidden = true; sub.textContent = ''; }
        $('kbClock').textContent = KB.timeText(n).slice(0, 5);
        var cd = $('kbCountdown'), lab = KB.countdownLabel(n, ph);
        if (lab) {
            var html = esc(lab.lead) + ' <span class="kb-cd-num">' + esc(lab.num) + '</span>' + esc(lab.tail);
            if (cd.innerHTML !== html) cd.innerHTML = html;
            cd.hidden = false;
        } else { cd.hidden = true; cd.textContent = ''; }
        shownPhase = ph.id;
        return ph;
    }

    // ---- カード ----
    function columnsFor(n) { return n <= 12 ? 4 : n <= 20 ? 5 : n <= 30 ? 6 : n <= 42 ? 7 : 8; }
    function renderGrid() {
        var grid = $('kbGrid'), list = KB.visibleStudents(data.roster);
        lastStates = {};
        if (!list.length) {
            grid.style.gridTemplateColumns = '';
            grid.style.gridTemplateRows = '';
            grid.innerHTML = '<p class="kb-empty">名簿がまだありません。<br>先生用メニュー（左上を3秒おす）で、名簿のファイルを取り込んでください。</p>';
            renderGarden(0, 0, false);
            return;
        }
        var cols = columnsFor(list.length), rows = Math.ceil(list.length / cols);
        grid.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
        grid.style.gridTemplateRows = 'repeat(' + rows + ', minmax(0, 1fr))';
        var html = '';
        list.forEach(function (s) {
            html += '<div class="kb-card" data-id="' + esc(s.studentId) + '" data-state="bud" role="button">'
                + '<span class="kb-state"><span class="kb-icon">' + ICON.bud + '</span><span class="kb-word">' + WORD.bud + '</span></span>'
                + '<span class="kb-name">' + esc(s.name) + '</span>'
                + '<span class="kb-hold"></span></div>';
        });
        grid.innerHTML = html;
        fitNames();
        updateStates(false);
    }
    // 名前をカードの幅に収める（1 行。長い名前だけ小さく）
    var nameBase = 30;
    function fitNames() {
        var names = document.querySelectorAll('.kb-card .kb-name');
        if (!names.length) return;
        var card = names[0].parentNode, h = card.offsetHeight;
        // 名前はカードの高さの 4 割弱（教室の後ろから読める大きさ）
        nameBase = Math.max(18, Math.min(48, Math.floor(h * 0.38)));
        // つぼみは小さく（高さの 3 割）、「休」は大きく（高さの 4 割強）。咲いた花はカードいっぱい（CSS）
        $('kbGrid').style.setProperty('--kb-icon', Math.max(20, Math.min(48, Math.floor(h * 0.3))) + 'px');
        $('kbGrid').style.setProperty('--kb-rest', Math.max(24, Math.min(64, Math.floor(h * 0.44))) + 'px');
        for (var i = 0; i < names.length; i++) fitName(names[i]);
    }
    // 1 行に収める（長い名前だけ小さく）。咲いたカードは枠が太く字も太いので、状態が変わるたびに測り直す
    function fitName(el) {
        var size = nameBase;
        el.style.fontSize = size + 'px';
        while (el.scrollWidth > el.clientWidth + 1 && size > 16) { size -= 2; el.style.fontSize = size + 'px'; }
    }
    function updateStates(animate) {
        var day = today(), map = KB.statusMap(data.roster, data.log, data.rest, day);
        var cards = document.querySelectorAll('.kb-card');
        for (var i = 0; i < cards.length; i++) {
            var c = cards[i], id = c.getAttribute('data-id'), st = map[id] || 'bud';
            if (lastStates[id] === st) continue;
            var popped = animate && st === 'bloom' && lastStates[id] === 'bud';
            c.setAttribute('data-state', st);
            c.querySelector('.kb-icon').innerHTML = ICON[st];
            c.querySelector('.kb-word').textContent = WORD[st];
            c.classList.remove('kb-pop');
            fitName(c.querySelector('.kb-name'));
            if (popped) { void c.offsetWidth; c.classList.add('kb-pop'); }
            c.setAttribute('aria-label', c.querySelector('.kb-name').textContent + '：' + WORD[st]);
            lastStates[id] = st;
        }
        renderGarden(KB.bloomCount(map), KB.targetCount(map), animate);
        checkCheer(map);
    }
    // 花畑: 咲いた数だけ花を置く。おやすみを除いた人数で帯を等分し、左から並べる（全員咲くと右端まで届く）
    function renderGarden(count, total, animate) {
        garden = { count: count, total: total };
        $('kbGardenCount').textContent = String(count);
        var g = $('kbGarden');
        while (g.children.length > count) g.removeChild(g.lastChild);
        for (var i = g.children.length; i < count; i++) {
            var f = document.createElement('span');
            f.className = 'kb-gflower' + (animate ? ' kb-gnew' : '');
            f.innerHTML = ICON.gflower;
            g.appendChild(f);
        }
        layoutGarden();
    }
    function layoutGarden() {
        var g = $('kbGarden'), n = Math.max(garden.total, garden.count, 1);
        var gw = g.clientWidth, gh = g.clientHeight;
        if (!gw || !gh) return;
        var w = Math.max(14, Math.min(Math.floor(gh * 26 / 34), Math.floor(gw / n * 1.5)));
        var h = Math.floor(w * 34 / 26), step = n > 1 ? (gw - w) / (n - 1) : 0;
        for (var i = 0; i < g.children.length; i++) {
            var st = g.children[i].style;
            st.width = w + 'px'; st.height = h + 'px';
            st.left = Math.round(i * step) + 'px';
        }
    }

    // ---- 保存 ----
    function saveLog() {
        data.log = KB.pruneLog(data.log, today(), KB.LOG_KEEP_DAYS);
        if (!store.saveLog(data.log)) toast('保存できませんでした（先生に知らせてください）');
    }

    // ---- カードの操作（タップで開花・3 秒長押しで取り消し） ----
    var press = null;   // { card, id, x, y, timer, fired }
    function cardOf(target) {
        while (target && target !== document) { if (target.classList && target.classList.contains('kb-card')) return target; target = target.parentNode; }
        return null;
    }
    function endPress() {
        if (!press) return;
        clearTimeout(press.timer);
        press.card.classList.remove('kb-holding');
        press = null;
    }
    function onCardDown(e) {
        var card = cardOf(e.target);
        if (!card || !$('kbMenu').hidden) return;
        endPress();
        press = { card: card, id: card.getAttribute('data-id'), x: e.clientX, y: e.clientY, timer: null, fired: false };
        if (card.getAttribute('data-state') === 'bloom') {
            card.classList.add('kb-holding');
            var p = press;
            p.timer = setTimeout(function () {
                p.fired = true;
                p.card.classList.remove('kb-holding');
                data.log = KB.cancel(data.log, p.id, now());
                saveLog();
                updateStates(false);
                hint('取り消しました');
            }, HOLD_MS);
        }
    }
    function onCardMove(e) {
        if (press && (Math.abs(e.clientX - press.x) > MOVE_LIMIT || Math.abs(e.clientY - press.y) > MOVE_LIMIT)) endPress();
    }
    function onCardUp(e) {
        if (!press) return;
        var p = press, card = cardOf(e.target);
        endPress();
        if (p.fired || card !== p.card) return;
        var st = card.getAttribute('data-state');
        if (st === 'bud') {
            var next = KB.bloom(data.log, p.id, now(), data.roster, data.rest);
            if (next !== data.log) { data.log = next; saveLog(); updateStates(true); }
        } else if (st === 'bloom') {
            hint('取り消すときは、3秒おし続けよう');
        }
    }

    // ---- 先生用メニュー ----
    var menuPress = null;
    function onHotspotDown(e) {
        e.preventDefault();
        clearTimeout(menuPress);
        menuPress = setTimeout(function () { menuPress = null; openMenu(); }, MENU_HOLD_MS);
    }
    function onHotspotUp() { clearTimeout(menuPress); menuPress = null; }

    function openMenu() {
        endPress();
        pendingRoster = null;
        $('kbRosterMsg').textContent = '';
        $('kbRosterApply').hidden = true; $('kbRosterCancel').hidden = true;
        $('kbTimesMsg').textContent = ''; $('kbMessagesMsg').textContent = '';
        disarmReset();
        renderRestList();
        renderRosterInfo();
        KB.TIME_KEYS.forEach(function (k) { $('kbTime_' + k).value = data.settings.times[k]; });
        Object.keys(data.settings.messages).forEach(function (k) { $('kbMsg_' + k).value = data.settings.messages[k]; });
        $('kbVersion').textContent = '提出ボード v' + KB.VERSION;
        $('kbMenu').hidden = false;
        $('kbMenu').scrollTop = 0;
    }
    function closeMenu() {
        $('kbMenu').hidden = true;
        disarmReset();
        tick(true);
    }
    function renderRosterInfo() {
        var r = data.roster;
        if (!r) { $('kbRosterInfo').textContent = 'まだ名簿がありません。Kizashi の名簿の画面で「ボード用名簿の書き出し」をして、そのファイルを選んでください。'; return; }
        var all = r.students.length, shown = KB.visibleStudents(r).length;
        var when = r.importedAt ? new Date(r.importedAt) : null;
        $('kbRosterInfo').textContent = 'いまの名簿: ' + all + '人（ボードに出す ' + shown + '人）'
            + (when && !isNaN(when.getTime()) ? '・' + (when.getMonth() + 1) + '/' + when.getDate() + ' に取り込み' : '');
    }
    function renderRestList() {
        var day = today(), ids = KB.restIds(data.rest, day), html = '';
        KB.visibleStudents(data.roster).forEach(function (s) {
            var on = ids.indexOf(s.studentId) >= 0;
            html += '<button type="button" class="kb-btn kb-rest-btn' + (on ? ' kb-on' : '') + '" data-id="' + esc(s.studentId) + '" aria-pressed="' + on + '">'
                + (on ? '<span class="kb-rest-mark">🌙</span>' : '') + esc(s.name) + '</button>';
        });
        $('kbRestList').innerHTML = html || '<p class="kb-note">名簿を取り込むと、ここに名前が出ます。</p>';
    }
    function onRestClick(e) {
        var b = e.target;
        while (b && b !== this && !(b.classList && b.classList.contains('kb-rest-btn'))) b = b.parentNode;
        if (!b || b === this) return;
        var id = b.getAttribute('data-id'), day = today();
        var on = KB.restIds(data.rest, day).indexOf(id) < 0;
        data.rest = KB.setRest(data.rest, day, id, on);
        if (!store.saveRest(data.rest)) toast('保存できませんでした');
        renderRestList();
    }
    function onRosterFile() {
        var input = $('kbRosterFile'), f = input.files && input.files[0];
        pendingRoster = null;
        $('kbRosterApply').hidden = true; $('kbRosterCancel').hidden = true;
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () {
            var r = KB.parseRoster(reader.result);
            input.value = '';
            if (!r.ok) { $('kbRosterMsg').textContent = r.error; return; }
            pendingRoster = r.roster;
            $('kbRosterMsg').textContent = r.total + '人の名簿です（ボードに出す ' + r.shown + '人）。取り込むと、いまの名簿と入れかわります。きょうの申告はそのまま残ります。';
            $('kbRosterApply').hidden = false; $('kbRosterCancel').hidden = false;
        };
        reader.onerror = function () { input.value = ''; $('kbRosterMsg').textContent = 'ファイルを読めませんでした'; };
        reader.readAsText(f);
    }
    function applyRoster() {
        if (!pendingRoster) return;
        if (!store.saveRoster(pendingRoster)) { $('kbRosterMsg').textContent = '保存できませんでした（名簿は前のままです）'; return; }
        data.roster = pendingRoster;
        pendingRoster = null;
        $('kbRosterApply').hidden = true; $('kbRosterCancel').hidden = true;
        $('kbRosterMsg').textContent = '名簿を取り込みました';
        renderRosterInfo(); renderRestList(); renderGrid();
    }
    function cancelRoster() {
        pendingRoster = null;
        $('kbRosterApply').hidden = true; $('kbRosterCancel').hidden = true;
        $('kbRosterMsg').textContent = '取り込みをやめました';
    }
    function saveTimes() {
        var t = {};
        KB.TIME_KEYS.forEach(function (k) { t[k] = $('kbTime_' + k).value; });
        var v = KB.validateTimes(t);
        if (!v.ok) { $('kbTimesMsg').textContent = v.error; return; }
        var next = KB.normalizeSettings({ times: t, messages: data.settings.messages });
        if (!store.saveSettings(next)) { $('kbTimesMsg').textContent = '保存できませんでした'; return; }
        data.settings = next;
        $('kbTimesMsg').textContent = '時刻を保存しました';
    }
    function saveMessages(useDefault) {
        var m = {};
        Object.keys(data.settings.messages).forEach(function (k) { m[k] = useDefault ? '' : $('kbMsg_' + k).value; });
        var next = KB.normalizeSettings({ times: data.settings.times, messages: m });
        if (!store.saveSettings(next)) { $('kbMessagesMsg').textContent = '保存できませんでした'; return; }
        data.settings = next;
        Object.keys(next.messages).forEach(function (k) { $('kbMsg_' + k).value = next.messages[k]; });
        $('kbMessagesMsg').textContent = useDefault ? 'はじめの文に戻しました' : '呼びかけ文を保存しました';
    }
    function disarmReset() {
        clearTimeout(resetArmed); resetArmed = null;
        $('kbResetBtn').textContent = 'きょうの申告をすべてつぼみに戻す';
    }
    function onReset() {
        if (!resetArmed) {
            $('kbResetBtn').textContent = 'もう一度押すと、すべてつぼみに戻します';
            resetArmed = setTimeout(disarmReset, 5000);
            return;
        }
        disarmReset();
        data.log = KB.resetDay(data.log, now());
        saveLog();
        data.cheer = '';           // やり直したら、全員咲いたときにもう一度出す
        store.saveCheer('');
        lastStates = {};
        updateStates(false);
        $('kbResetBtn').textContent = 'すべてつぼみに戻しました';
    }

    // ---- 時計 ----
    function tick(force) {
        clearTimeout(tickTimer);
        var day = today();
        if (force === true || day !== shownDay) {
            shownDay = day;
            if (KB.restIds(data.rest, day).length === 0 && data.rest.date && data.rest.date !== day) data.rest = KB.emptyRest();
            renderGrid();
        } else {
            updateStates(false);
        }
        var ph = renderHeader();
        if (window.__kzBoardNow === undefined) tickTimer = setTimeout(tick, ph.countdownTo ? 1000 : 20000);
    }

    function init() {
        fitAppHeight();
        var grid = $('kbGrid');
        grid.addEventListener('pointerdown', onCardDown);
        grid.addEventListener('pointermove', onCardMove);
        grid.addEventListener('pointerup', onCardUp);
        grid.addEventListener('pointercancel', endPress);
        grid.addEventListener('pointerleave', endPress);
        grid.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        var hot = $('kbMenuHotspot');
        hot.addEventListener('pointerdown', onHotspotDown);
        hot.addEventListener('pointerup', onHotspotUp);
        hot.addEventListener('pointercancel', onHotspotUp);
        hot.addEventListener('pointerleave', onHotspotUp);
        $('kbMenuClose').addEventListener('click', closeMenu);
        $('kbRestList').addEventListener('click', onRestClick);
        $('kbRosterFile').addEventListener('change', onRosterFile);
        $('kbRosterApply').addEventListener('click', applyRoster);
        $('kbRosterCancel').addEventListener('click', cancelRoster);
        $('kbTimesSave').addEventListener('click', saveTimes);
        $('kbMessagesSave').addEventListener('click', function () { saveMessages(false); });
        $('kbMessagesDefault').addEventListener('click', function () { saveMessages(true); });
        $('kbResetBtn').addEventListener('click', onReset);
        window.addEventListener('resize', function () { fitAppHeight(); fitNames(); layoutGarden(); });
        document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
        tick(true);
        registerServiceWorker();
    }

    // Web 版（https）でホーム画面に追加したときだけ、オフラインで開けるように Service Worker を登録する。
    // Kizashi Board（app:// の WKWebView）では登録しない
    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;
        if (location.protocol !== 'https:') return;   // テスト（http://localhost）でも登録しない（古いファイルがキャッシュから出るのを避ける）
        navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function () {});
    }

    window.KzBoardUI = { tick: function () { tick(); }, reload: function () { data = store.load(); tick(true); } };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
