/* 狼人杀面杀助手 —— 手机端
 *
 * 服务器把「这台手机现在该看到什么」整个推过来（V），这里只负责画出来、把点击发回去。
 * 房主的手机还多一件事：按顺序播放语音，每播完一条告诉服务器，服务器才会往下走。
 */
(function () {
  'use strict';

  var qs = new URLSearchParams(location.search);
  var DEV = qs.get('dev') || '';                 // ?dev=xx 让同一个浏览器能开多个身份，方便测试
  var KEY = 'lrs' + (DEV ? ':' + DEV : '');
  var KEEP_AUDIO = qs.get('ka') !== '0';
  // 测试模式（?dev=名字）下记下最近的触摸、点击和报错，随心跳报给服务器，方便在看不到手机控制台时排查
  var trace = [];
  function tr(s) { if (!DEV) return; trace.push((Math.round(Date.now() / 100) % 10000) + ' ' + s); if (trace.length > 16) trace.shift(); }
  window.addEventListener('error', function (e) { tr('ERR ' + (e && e.message)); });         // ?ka=0 关掉房主手机的「静音保活」，只用来做对比测试

  var app = document.getElementById('app');
  var sheetEl = document.getElementById('sheet');
  var peekEl = document.getElementById('peek');
  var toastEl = document.getElementById('toast');

  var saved = load();
  var cred = null;                               // {code, pid, token, name}
  var V = null;                                  // 服务器推来的当前画面数据
  var info = { lan: null, presets: [], roles: [] };
  var ROLE = {};                                 // 角色表，从服务器取
  var live = false;
  var ui = {
    name: saved.name || '', code: (qs.get('room') || '').replace(/\D/g, '').slice(0, 4),
    picks: [], mode: null, shot: null, sheet: null, peek: false, peeked: false, claim: null,
    ctx: '', busy: false
  };
  var fromLink = ui.code.length === 4;           // 是扫码/点链接进来的，默认动作是「加入」
  var lastHtml = '', lastSheet = '', lastPeek = '';

  // ------------------------------------------------------------ 小工具

  function load() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; }
  }
  function save(o) {
    try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { /* 无痕模式下存不了也能玩 */ }
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function nums(a) { return a.map(function (n) { return n + '号'; }).join('、'); }
  function seatOf(n) { return V.seats[n - 1] || {}; }
  function role(id) { return ROLE[id] || { name: id || '', team: 'good', kind: 'god', desc: '' }; }
  function has(arr, x) { return (arr || []).indexOf(x) >= 0; }
  // 角色头像（public/avatars/<角色>.svg）和界面小图（public/art/*.svg）都是 tools/sketch 画出来的手绘线稿
  function avSrc(id) { return 'avatars/' + id + '.svg'; }
  function art(name, cls) { return '<img class="art-' + (cls || name) + '" src="art/' + name + '.svg" alt="" draggable="false">'; }
  function roleIdByName(nm) {
    var hit = '';
    Object.keys(ROLE).forEach(function (id) { if (ROLE[id].name === nm) hit = id; });
    return hit;
  }
  function av(id, cls) {
    return id ? '<img class="av' + (cls ? ' ' + cls : '') + '" src="' + avSrc(id) + '" alt="" draggable="false">' : '';
  }
  // 大头像：镶在一枚圆牌里
  function medal(id) { return id ? '<span class="medal">' + av(id) + '</span>' : ''; }

  var toastT = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(function () { toastEl.hidden = true; }, 2400);
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.error) {
          var e = new Error(j.error || '请求失败');
          e.status = r.status;
          throw e;
        }
        return j;
      });
    }, function () {
      throw new Error('网络不通，请稍后再试');
    });
  }

  function act(type, data, quiet) {
    if (!cred) return Promise.resolve(false);
    return post('/api/act', { code: cred.code, pid: cred.pid, token: cred.token, type: type, data: data || {} })
      .then(function () {
        if (polling) pollNow(); else expectNews();           // 轮询时不等下一轮，马上取一次
        return true;
      }, function (e) {
        if (!quiet) toast(e.message);
        return false;
      });
  }

  // ------------------------------------------------------------ 进房间 / 连接

  function setCred(j) {
    if (!cred || cred.code !== j.code || cred.pid !== j.pid) Speaker.reset();    // 进了另一个房间
    cred = { code: j.code, pid: j.pid, token: j.token, name: j.name };
    saved = cred;
    save(cred);
    ui.claim = null;
    var u = '?room=' + cred.code + (DEV ? '&dev=' + encodeURIComponent(DEV) : '');
    try { history.replaceState(null, '', u); } catch (e) { /* 不影响使用 */ }
    connect();
  }

  // 服务器用一条长连接把画面推过来。手机上这条连接很容易「假活着」：锁屏、切到别的 App、换网络之后，
  // 浏览器以为它还通着，其实什么都收不到，画面就停在旧的一页（比如已经轮到你了，还显示「天黑请闭眼」）。
  // 所以：
  //   - 服务器每 5 秒发一次心跳。超过 STALE_MS 什么都没听到，就认定这条连接坏了，自己重连；
  //   - 听到心跳就回应一下（/api/beat），服务器据此知道这台手机的页面还醒着，否则把它标成掉线；
  //   - 回到前台、网络恢复时马上检查一次，不等定时器；
  //   - 连续两次连上去都什么也听不到（有的网络不让长连接通过），就改成每隔一会儿主动去取一次画面。
  var PING_MS = 5000, STALE_MS = 12000, POLL_MS = 1500, RETRY_SSE_MS = 120000;
  var es = null, retryT = null, pollT = null, polling = false;
  var connAt = 0, heardAt = 0, dataAt = 0, beatAt = 0, deaf = 0, refused = 0, pollSince = 0, pollSeq = 0, expectT = {};

  function credQs() { return 'code=' + cred.code + '&pid=' + cred.pid + '&token=' + cred.token; }

  function heard() {
    heardAt = Date.now();
    deaf = 0;
    refused = 0;
    if (!live) { live = true; paint(); }
    if (cred && heardAt - beatAt >= PING_MS - 1000) {
      beatAt = heardAt;
      var beat = { code: cred.code, pid: cred.pid, token: cred.token };
      if (DEV) beat.d = diag();                  // 测试用：顺便报告这台手机的状态（服务器只在开发模式下保存）
      post('/api/beat', beat).catch(function (e) {
        if (e.status === 403) recheck();
      });
    }
  }

  function diag() {
    var el = Speaker.el;
    return {
      vis: document.visibilityState === 'visible' ? 1 : 0,
      wake: !navigator.wakeLock ? 0 : (wake && !wake.released) ? 2 : 1,     // 0 不支持 1 支持但没拿到 2 屏幕常亮中
      unlocked: Speaker.unlocked ? 1 : 0,
      audio: (Speaker.busy ? 'cue' : Speaker.idling ? 'idle' : 'off') + (el && !el.paused ? '+playing' : '+paused'),
      done: Speaker.done, poll: polling ? 1 : 0, deaf: deaf, focus: document.hasFocus ? (document.hasFocus() ? 1 : 0) : -1,
      t: trace.join(' | ')
    };
  }

  function connect() {
    stopPoll();
    if (es) { es.close(); es = null; }
    clearTimeout(retryT);
    if (!cred) return;
    connAt = Date.now();
    if (!window.EventSource) return startPoll();           // 很老的浏览器没有长连接
    // 长连接连着两次被直接拒绝（身份没问题，是网络 / 代理不让这种连接通过）：别再一秒一次地重试，改成定时取画面
    if (refused >= 2) { refused = 0; return startPoll(); }
    es = new EventSource('/api/events?hb=1&' + credQs());
    es.onmessage = function (e) {
      V = JSON.parse(e.data);
      dataAt = Date.now();
      heard();
      onView();
    };
    es.addEventListener('ping', heard);
    es.onerror = function () {
      if (live) { live = false; paint(); }
      if (es && es.readyState === 2) {           // 服务器明确拒绝了：检查身份是否还有效
        es = null;
        refused++;
        clearTimeout(retryT);
        retryT = setTimeout(recheck, 1200);
      }
    };
    expectNews(true);
  }

  // 有两种时候，服务器一定会马上推来画面：刚做完一个操作（点了按钮、播完一句话），和刚连上一条新连接。
  // 几秒还没等到，就主动去取一次。取回来的和手上的不一样（或者是新连接却一个字都没收到），
  // 说明这条连接不可信：换一条；连着两次都这样，就改成定时主动取（见 startPoll）。
  // 这样即使连接「假活着」、甚至长连接在这个网络下根本不通，也只会愣几秒，而不是一直停在旧画面上。
  function expectNews(fresh) {
    // 两种等待各记各的：刚连上时的那一次，不能把紧接着的「操作之后」这一次挡掉
    var k = fresh ? 'fresh' : 'act';
    if (!fresh && expectT.act) return;           // 已经在等了（补发回报时会反复走到这里，不能每次都重新计时）
    clearTimeout(expectT[k]);
    var at = Date.now();
    expectT[k] = setTimeout(function () {
      expectT[k] = null;
      if (!cred || polling || dataAt >= at) return;
      var mine = cred;
      fetch('/api/view?' + credQs(), { cache: 'no-store' }).then(function (r) {
        return r.ok ? r.json() : null;
      }).then(function (j) {
        if (!j || cred !== mine || polling || dataAt >= at) return;
        var same = JSON.stringify(j) === JSON.stringify(V);
        if (!same) {
          live = true;                           // 取得到画面，网络是通的
          V = j;
          onView();
        }
        if (same && !fresh) return;              // 画面没变：什么都没漏
        deaf++;
        if (deaf >= 2) startPoll(); else connect();
      }).catch(function () { /* 断网的情况由下面的定时检查处理 */ });
    }, fresh ? 4000 : 2500);
  }

  // 每秒看一眼：连接是不是已经哑了
  function checkConn() {
    if (!cred) return;
    var now = Date.now();
    if (polling) {
      if (now - pollSince > RETRY_SSE_MS) { deaf = 1; refused = 0; connect(); }     // 隔一阵再试试长连接
      return;
    }
    if (!es) return;                             // 正在重新确认身份（recheck）
    if (now - Math.max(heardAt, connAt) < STALE_MS) return;
    if (heardAt < connAt) deaf++;                // 这条连接从头到尾什么都没听到
    if (live) { live = false; paint(); }
    if (deaf >= 2) startPoll(); else connect();
  }
  setInterval(checkConn, 1000);

  // 回到前台 / 网络恢复：连接只要有一点可疑就立刻重连，不等上面的定时检查
  // 从后台回到前台：强制整页重新排版一次（保留滚动位置），以防有的 iOS 版本回来以后画面停在旧的一帧。
  // 正在输入（房间号、名字）时不做，免得键盘被收起来
  function repaint() {
    try {
      var f = document.activeElement;
      if (f && (f.tagName === 'INPUT' || f.tagName === 'TEXTAREA')) return;
      var m = app.querySelector('.main'), top = m ? m.scrollTop : 0, b = document.body;
      b.style.display = 'none';
      void b.offsetHeight;
      b.style.display = '';
      if (m) m.scrollTop = top;
      tr('repaint');
    } catch (e) { /* 不影响使用 */ }
  }

  function wakeUp() {
    repaint();
    keepAwake();
    Speaker.nudge();
    if (!cred) return;
    if (polling) return pollNow();
    if (!es || es.readyState !== 1 || Date.now() - Math.max(heardAt, connAt) > PING_MS + 2500) connect();
  }

  function startPoll() {
    if (es) { es.close(); es = null; }
    polling = true;
    pollSince = Date.now();
    pollNow();
  }
  function stopPoll() { polling = false; clearTimeout(pollT); }
  function pollNow() {
    clearTimeout(pollT);
    if (!polling || !cred) return;
    var mine = cred, seq = ++pollSeq;            // 同时只留一条轮询链：后发起的这次作数，之前还在路上的那次作废
    fetch('/api/view?' + credQs(), { cache: 'no-store' }).then(function (r) {
      if (seq !== pollSeq || !polling || cred !== mine) return null;
      if (r.status === 404) { stopPoll(); recheck(); return null; }
      if (!r.ok) throw new Error('bad');
      return r.json();
    }).then(function (j) {
      if (!j || seq !== pollSeq || !polling || cred !== mine) return;
      live = true;
      V = j;
      onView();
      pollT = setTimeout(pollNow, POLL_MS);
    }).catch(function () {
      if (seq !== pollSeq || !polling || cred !== mine) return;
      if (live) { live = false; paint(); }
      pollT = setTimeout(pollNow, 2500);
    });
  }

  function recheck() {
    if (!cred) return;
    var mine = cred;
    post('/api/join', cred).then(function (j) {
      if (cred !== mine) return;                 // 等答复的这段时间里已经离开 / 换了房间：这是过时的答复
      if (j.pid) setCred(j);
      else {
        leave(); ui.code = j.code || ''; ui.claim = j; paint();
        toast('这台手机上的身份已经失效了，可能在另一台手机上登录过');
      }
    }, function (e) {
      if (cred !== mine) return;
      if (e.status === 404) { leave(); toast('房间已经不存在了'); } else retryT = setTimeout(recheck, 2500);
    });
  }

  function leave() {
    if (es) { es.close(); es = null; }
    stopPoll();
    clearTimeout(retryT);
    clearTimeout(claimT);
    cred = null; V = null; live = false;
    Speaker.reset();                             // 放在清空画面之后：不然它会接着把这一句又播一遍
    ui.sheet = null; ui.claim = null; ui.picks = []; ui.mode = null;
    save({ name: ui.name });
    try { history.replaceState(null, '', location.pathname + (DEV ? '?dev=' + encodeURIComponent(DEV) : '')); } catch (e) { /* ok */ }
    paint();
  }

  function wantName() {
    var n = (ui.name || '').trim();
    if (!n) { toast('先填一个昵称，让大家认得出你'); return null; }
    return n.slice(0, 8);
  }

  function doCreate() {
    var name = wantName();
    if (!name || ui.busy) return;
    ui.busy = true;
    post('/api/create', { name: name }).then(setCred, function (e) { toast(e.message); })
      .then(function () { ui.busy = false; });
  }

  function doJoin() {
    var name = wantName();
    if (!name || ui.busy) return;
    if (!/^\d{4}$/.test(ui.code)) { toast('房间号是 4 位数字'); return; }
    ui.busy = true;
    var old = saved.code === ui.code ? saved : {};
    post('/api/join', { code: ui.code, name: name, pid: old.pid, token: old.token }).then(function (j) {
      if (j.pid) setCred(j);
      else { ui.claim = j; paint(); }
    }, function (e) { toast(e.message); }).then(function () { ui.busy = false; });
  }

  // 换了手机的人申请回到自己掉线的座位：提交以后等房主同意（房主手机上会弹出申请），同意了才进得去
  var claimT = null;
  function doClaim(seat) {
    var c = ui.claim;
    if (!c || c.sending || c.wait) return;        // 手快点了两下：只发一个申请
    c.sending = true;
    post('/api/claim', { code: c.code, seat: seat, name: (ui.name || '').trim() }).then(function (j) {
      c.sending = false;
      if (j.pid) return setCred(j);
      if (ui.claim !== c) return;
      c.wait = { rid: j.rid, seat: seat };
      paint();
      claimT = setTimeout(pollClaim, 2000);
    }, function (e) { c.sending = false; toast(e.message); });
  }
  function pollClaim() {
    clearTimeout(claimT);
    var c = ui.claim, w = c && c.wait;
    if (!w) return;
    post('/api/claim', { code: c.code, rid: w.rid }).then(function (j) {
      if (ui.claim !== c || c.wait !== w) return;            // 已经取消了
      if (j.pid) { toast('房主同意了'); return setCred(j); }
      if (j.state === 'wait') { claimT = setTimeout(pollClaim, 2000); return; }
      c.wait = null;
      toast(j.state === 'no' ? '房主没有同意，或者那个座位的人回来了' : '申请过期了，请重新选一次');
      refreshClaim();
    }, function (e) {
      if (ui.claim !== c || c.wait !== w) return;
      if (e.status === 404) { ui.claim = null; paint(); return toast('房间已经不存在了'); }
      claimT = setTimeout(pollClaim, 3000);
    });
  }
  function cancelClaim() {
    var c = ui.claim, w = c && c.wait;
    clearTimeout(claimT);
    if (!w) return;
    c.wait = null;
    paint();
    post('/api/claim', { code: c.code, rid: w.rid, cancel: true }).then(function (j) {
      if (j.pid) { toast('房主已经同意了'); setCred(j); }   // 撤回之前房主刚好同意了：座位已经交给这台手机，就别浪费
    }, function () { /* 过一会儿自己会过期 */ });
  }
  function refreshClaim() {                       // 重新拿一次掉线座位的名单（也可能这局已经结束、回到大厅了）
    var c = ui.claim;
    post('/api/join', { code: c.code, name: (ui.name || '').trim() || '玩家' }).then(function (j) {
      if (ui.claim !== c) return;
      if (j.pid) setCred(j); else { ui.claim = j; paint(); }
    }, function () { paint(); });
  }

  // ------------------------------------------------------------ 语音播报（只有房主的手机会真的出声）

  var Speaker = {
    el: null, unlocked: false, busy: false, done: 0, text: '', urls: {}, dur: {}, loading: false,
    idling: false, silence: '', gen: 0, stop: null, failed: 0,

    init: function () {
      this.el = new Audio();
      this.el.preload = 'auto';
      this.el.setAttribute('playsinline', '');
    },

    // 手机浏览器规定：必须在用户点击的那一刻播放过一次，之后才允许程序自己播放。
    unlock: function () {
      var self = this;
      if (self.unlocked || self.busy) return;
      try {
        self.el.loop = false;
        self.el.src = silentWav();
        var p = self.el.play();
        var ok = function () { self.unlocked = true; self.pump(); paint(); };
        if (p && p.then) p.then(ok, function () { /* 下次点击再试 */ }); else ok();
      } catch (e) { /* 下次点击再试 */ }
    },

    preload: function () {
      var self = this;
      if (self.loading) return;
      self.loading = true;
      fetch('audio/manifest.json').then(function (r) { return r.json(); }).then(function (m) {
        self.dur = m;
        // 一次只下几个：一百多个文件同时下，网络差一点的手机会有一批失败
        var ids = Object.keys(m), i = 0;
        function next() {
          if (i >= ids.length) return;
          var id = ids[i++];
          fetch('audio/' + id + '.m4a').then(function (r) {
            if (!r.ok) throw new Error('bad');
            return r.blob();
          }).then(function (b) {
            self.urls[id] = URL.createObjectURL(b);
          }).catch(function () { /* 用到时再直接从网络播 */ }).then(next);
        }
        for (var k = 0; k < 6; k++) next();
      }).catch(function () { self.loading = false; });
    },

    // 没有话要播的时候循环播一段静音。音频一直不断，手机锁屏或切到别的 App 以后，
    // 系统才不会把这个页面冻住；否则两句播报之间一有空档，页面就被暂停，后面的话就播不出来了。
    idle: function () {
      var self = this;
      if (!KEEP_AUDIO || !self.unlocked || self.busy || self.idling) return;
      self.idling = true;
      try {
        self.el.loop = true;
        self.el.src = self.silence || (self.silence = silentWav(40000));
        var p = self.el.play();
        if (p && p.catch) p.catch(function () { /* 下次点击时 nudge 会再试 */ });
      } catch (e) { /* 不影响播报 */ }
    },

    rest: function () {
      if (!this.idling) return;
      this.idling = false;
      try { this.el.loop = false; this.el.pause(); } catch (e) { /* ok */ }
    },

    // 换了房间 / 离开房间：「播到第几句了」是上一个房间的事，必须清零。
    // 每个房间的语音都从 1 号开始编号；不清零的话，新房间里编号不大于旧进度的语音会被当成
    // 「已经播过」直接回报给服务器——结果就是没有声音，流程却自己往下跑。
    reset: function () {
      this.gen++;                                // 正在播的那一句作废（见 pump）
      this.done = 0;
      this.failed = 0;
      this.text = '';
      if (this.stop) this.stop();
      this.rest();
      try { if (this.el) this.el.pause(); } catch (e) { /* ok */ }
    },

    // 用户点了一下屏幕，或者页面回到前台：如果声音被系统暂停了（来电、别的 App 抢了声音），趁机恢复
    nudge: function () {
      var el = this.el;
      if (!el || !(this.busy || this.idling) || !el.paused) return;
      try {
        var p = el.play();
        if (p && p.catch) p.catch(function () { /* 还不行就等下一次 */ });
      } catch (e) { /* ok */ }
    },

    pump: function () {
      var self = this;
      if (!V || !V.you.host) {                   // 播报交给别的手机了（或者已经离开房间）
        if (self.busy) return self.reset();      // 正在播的那句马上停：不能和新房主的手机一起说
        self.rest();
        if (self.text) { self.text = ''; paint(); }
        return;
      }
      if (self.busy) return;
      var cue = null;
      (V.cues || []).forEach(function (c) { if (!cue && c.id > self.done) cue = c; });
      if (!cue) {
        if (self.text) { self.text = ''; paint(); }
        self.idle();
        return;
      }
      if (!self.unlocked) { paint(); return; }   // 等房主点一下屏幕
      self.idling = false;
      self.busy = true;
      self.text = cue.text;
      paint();
      var gen = self.gen;
      self.playAll(cue.clips, 0, gen, function (res) {
        self.busy = false;
        if (gen !== self.gen) {                  // 播到一半换了房间 / 不再是房主：这一句不算，也不回报
          setTimeout(function () { self.pump(); }, 0);
          return;
        }
        if (res === 'blocked') { self.unlocked = false; paint(); return; }
        if (res === 'failed') {
          // 试了几次都没播出来（来电、别的 App 占着声音、断网、文件坏了）。不能当成播完了：
          // 那样流程会在没有声音的情况下自己往下走。先不回报——房主点一下屏幕就整句重播；
          // 房主一直没反应，其他人那边过一会儿会出现「播报停了 / 用我的手机播报」。
          if (self.failed !== cue.id) { self.failed = cue.id; self.unlocked = false; paint(); return; }
          toast('有一句语音怎么都播不出来，跳过了');   // 点了以后又失败一轮：多半是文件本身坏了，跳过它，免得整局卡住
        }
        self.failed = 0;
        self.done = cue.id;
        act('ack', { id: cue.id }, true);
        self.pump();
      });
    },

    playAll: function (clips, i, gen, cb) {
      var self = this;
      if (i >= clips.length || gen !== self.gen) return cb('ok');
      self.playOne(clips[i], function (res) {
        if (res !== 'ok') cb(res); else self.playAll(clips, i + 1, gen, cb);
      });
    },

    // 播一个片段。尽量保证真的播完了才算数：
    //   - 加载失败：换成直接从网络取，再试两次，实在不行才跳过；
    //   - 播到一半被系统暂停（来电、通知、别的 App 抢了声音）：自己接着播；
    //   - 浏览器不许出声（需要用户再点一下）：回报 blocked，等房主点屏幕后整句重播。
    // 播一个片段，结果是 'ok'（真的播完了）、'blocked'（浏览器不让出声）或 'failed'（试了几次都没播出来）。
    //   - 加载失败：换成直接从网络取，再试，实在不行才算 failed；断网时不算失败，一直等到网回来；
    //   - 播到一半被系统暂停（来电、通知、别的 App 抢了声音）：自己接着播；
    //   - 页面被冻住（锁屏、切后台）的时间不算：只数真正检查过的次数，醒过来以后接着播，不会直接算播完。
    playOne: function (id, cb) {
      var self = this, el = self.el, fin = false, tries = 0, lastT = -1, still = 0, ticks = 0, again = false;
      var limit = Math.round(((self.dur[id] || 4) * 2 + 25) * 2);      // 最多检查这么多次（每次半秒）
      function end(res) {
        if (fin) return;
        fin = true;
        clearInterval(tick);
        el.onended = el.onerror = null;
        self.stop = null;
        cb(res);
      }
      self.stop = function () { end('stopped'); };
      function go() {
        try {
          var p = el.play();
          if (p && p.catch) {
            p.catch(function (e) {
              if (!fin && e && e.name === 'NotAllowedError') end('blocked');     // 还没被允许出声
              // 其它情况（加载失败、被打断）由 onerror 和下面的定时检查处理
            });
          }
        } catch (e) { end('blocked'); }
      }
      function offline() { return navigator.onLine === false; }
      function load() {
        tries++;
        lastT = -1;
        still = 0;
        el.loop = false;
        // 第一次用预先下好的；失败了改成直接从网络取（加个参数绕开可能坏掉的缓存）。断网时只能用下好的那份
        var blob = self.urls[id];
        el.src = blob && (tries === 1 || offline()) ? blob : 'audio/' + id + '.m4a' + (tries > 2 ? '?r=' + tries : '');
        go();
      }
      function fail() {
        if (fin || again) return;
        if (offline()) tries = Math.min(tries, 1);       // 断网不算失败
        if (tries >= 3) return end('failed');
        again = true;
        setTimeout(function () { again = false; if (!fin) load(); }, offline() ? 1500 : 400);
      }
      el.onended = function () { end('ok'); };
      el.onerror = fail;
      var tick = setInterval(function () {
        if (fin) return;
        var d = isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
        if (el.ended || (d && el.paused && el.currentTime >= d - 0.05)) return end('ok');   // 播完了（有的浏览器不发 ended）
        if (++ticks > limit) { ticks = 0; return fail(); }
        if (el.currentTime !== lastT) { lastT = el.currentTime; still = 0; return; }
        still++;
        if (still % 4 === 0 && el.paused) go();          // 两秒没动而且是暂停状态：接着播
        if (still >= 16) fail();                         // 八秒都没动：重新加载
      }, 500);
      load();
    }
  };

  function silentWav(n) {
    n = n || 800;
    var buf = new ArrayBuffer(44 + n), v = new DataView(buf);
    function str(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
    str(36, 'data'); v.setUint32(40, n, true);
    for (var i = 0; i < n; i++) v.setUint8(44 + i, 128);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  // 回报丢了就补发，否则游戏会卡住
  setInterval(function () {
    if (!V || !V.you.host || !Speaker.done) return;
    var stale = (V.cues || []).some(function (c) { return c.id <= Speaker.done; });
    if (stale) act('ack', { id: Speaker.done }, true);
  }, 1500);

  // 保活：免费的托管平台 15 分钟收不到新请求就让服务器休眠，一休眠所有房间都没了。
  // 实时推送是服务器单向发过来的，不算「请求」，所以发言时间一长、没人点手机就可能中招。
  // 只要有一台手机开着房间页面，每 4 分钟发一个很小的请求，服务器就不会睡。
  var KEEPALIVE_MS = 4 * 60 * 1000;
  setInterval(function () {
    if (cred) fetch('/healthz', { cache: 'no-store' }).catch(function () { /* 断网时下次再试 */ });
  }, KEEPALIVE_MS);

  // 屏幕常亮：夜里手机放在桌上不能自己锁屏
  var wake = null, wakeBusy = false;
  function keepAwake() {
    try {
      if (!navigator.wakeLock || document.visibilityState !== 'visible' || wakeBusy || (wake && !wake.released)) return;
      wakeBusy = true;
      navigator.wakeLock.request('screen').then(function (w) {
        wakeBusy = false;
        wake = w;
        w.addEventListener('release', function () { setTimeout(keepAwake, 500); });   // 被系统收回了就再要一次
      }, function () { wakeBusy = false; /* 不支持或暂时不给，稍后再试 */ });
    } catch (e) { wakeBusy = false; }
  }
  setInterval(function () { if (cred) { keepAwake(); Speaker.nudge(); } }, 15000);

  // ------------------------------------------------------------ 收到新画面

  function ctxKey() {
    if (!V) return '';
    if (V.phase === 'night') {
      var p = V.night.prompt;
      return 'n' + V.night_no + (p ? p.type + p.ui : '');
    }
    if (V.phase === 'day') {
      var d = V.day;
      return 'd' + d.no + d.stage + (d.vote ? d.vote.round : '') + (d.settle && d.settle.mine ? 'm' : '') +
        (d.elect ? (d.elect.mine || '') + (d.elect.vote ? d.elect.vote.round : '') : '');
    }
    return V.phase;
  }

  function onView() {
    var k = ctxKey();
    if (k !== ui.ctx) {                          // 换了环节：清掉上一环节选中的东西
      if (V.phase === 'deal' && ui.ctx !== 'deal') ui.peeked = false;
      ui.ctx = k;
      ui.picks = [];
      ui.mode = null;
      ui.shot = null;
      if (ui.sheet && ui.sheet.type === 'confirm') ui.sheet = null;
      if (ui.sheet && ui.sheet.type === 'config' && V.phase !== 'lobby') ui.sheet = null;
    }
    // 有的确认框只对点开时的情况有效（跳过某个环节、不等某几个人）：情况变了就收起来，别的确认框不受影响
    if (ui.sheet && ui.sheet.valid && !ui.sheet.valid()) ui.sheet = null;
    if (V.you.host) Speaker.preload();
    clockSync();
    paint();
    Speaker.pump();
  }

  // ------------------------------------------------------------ 画面

  function screenHtml() {
    if (!cred || !V) return ui.claim ? claimScreen() : homeScreen();
    if (V.phase === 'lobby') return lobbyScreen();
    if (V.phase === 'deal') return dealScreen();
    if (V.phase === 'night') return nightScreen();
    if (V.phase === 'day') return dayScreen();
    return overScreen();
  }
  function paint() {
    var html = screenHtml();
    if (html !== lastHtml) {
      put(html);
      // 圆桌能占多高要看它上面实际有多少东西（标题、汇总、投票结果……）：画完量一下，
      // 和刚才按估计算的差得多，就按量到的再画一次（都在同一帧里，看不到第一次的样子）
      if (measureRing()) {
        html = screenHtml();
        if (html !== lastHtml) put(html);
      }
      var a = document.getElementById('in-name'), b = document.getElementById('in-code');
      if (a && a.value !== ui.name) a.value = ui.name;
      if (b && b.value !== ui.code) b.value = ui.code;
    }
    paintSheet();
    paintPeek();
    paintSky();
  }

  function put(html) {
    var m = app.querySelector('.main');
    var keep = m ? m.getAttribute('data-k') : null;
    var tpl = document.createElement('div');
    tpl.innerHTML = html;
    morph(app, tpl);
    lastHtml = html;
    var m2 = app.querySelector('.main');
    if (m2 && m2.getAttribute('data-k') !== keep) m2.scrollTop = 0;
  }
  // 量一下圆桌（从它上面留的空开始）到第一屏底边还有多高，记在 ringRoom 里给 grid 用。变了就返回 true。
  // 房主手机底部的「播报中」那一行一会儿出现一会儿消失，按它不在来算：开始、结束播报时座位不挪
  // （播报的那两三秒里最底下可能被它挡住一点，往上滑就看得到）
  var ringRoom = 0;
  function measureRing() {
    var ring = app.querySelector('.ring'), main = app.querySelector('.main'), say = app.querySelector('.bar .say');
    if (!ring || !main || !ring.getBoundingClientRect) return false;
    var sz = parseFloat(ring.style.getPropertyValue('--sz')) || 0;
    var top = ring.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop - sz / 2 - 12;
    var room = Math.floor(main.clientHeight - top + (say && !say.hidden ? say.offsetHeight + 4 : 0));
    if (!(room > 0) || Math.abs(room - ringRoom) <= 3) return false;
    ringRoom = room;
    return true;
  }

  // 把 a 里面的内容改成和 b 一样，但尽量在原来的节点上改，而不是整块换掉。
  // 画面经常因为别人的状态变化而重画（有人掉线、有人投了票、语音开始 / 结束）。如果每次都整块换掉，
  // 手指按下去和抬起来之间按钮刚好被换成了新的，这一下点击就丢了，看起来就是「点了没反应」。
  function morph(a, b) {
    var olds = [].slice.call(a.childNodes), news = [].slice.call(b.childNodes), i, o, n;
    for (i = 0; i < news.length; i++) {
      o = olds[i];
      n = news[i];
      if (!o) {
        a.appendChild(n);
      } else if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName ||
          (o.nodeName === 'IMG' && o.getAttribute('src') !== n.getAttribute('src'))) {
        a.replaceChild(n, o);
      } else if (o.nodeType === 1) {
        sameAttrs(o, n);
        morph(o, n);
      } else if (o.nodeValue !== n.nodeValue) {
        o.nodeValue = n.nodeValue;
      }
    }
    for (; i < olds.length; i++) a.removeChild(olds[i]);
  }
  function sameAttrs(o, n) {
    var i, at;
    for (i = o.attributes.length - 1; i >= 0; i--) {
      at = o.attributes[i].name;
      if (!n.hasAttribute(at)) o.removeAttribute(at);
    }
    for (i = 0; i < n.attributes.length; i++) {
      at = n.attributes[i];
      if (o.getAttribute(at.name) !== at.value) o.setAttribute(at.name, at.value);
    }
  }

  // 天空跟着阶段走：首页 / 大厅 / 发牌是黄昏，夜里压暗，白天亮起来，结束看谁赢
  var lastSky = '';
  function paintSky() {
    var sky = 'dusk', home = !cred || !V;
    if (!home) {
      if (V.phase === 'night') sky = 'night';
      else if (V.phase === 'day') sky = 'day';
      else if (V.phase === 'over') sky = V.over.winner === 'wolf' ? 'blood' : 'dawn';
    }
    if (sky !== lastSky) {
      lastSky = sky;
      document.body.setAttribute('data-sky', sky);
      var tc = { dusk: '#221b15', night: '#0e0c0a', day: '#d6c7a1', blood: '#2b100c', dawn: '#d6c7a1' }[sky];
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', tc);
    }
    // 背景音乐在首页、大厅、每天晚上、结束页放，白天不放；这台手机正在播报语音时压低，播完再恢复。
    // 背景音乐的开关（FX.bgm.muted）和语音播报（Speaker）是两套互不相干的东西。
    FX.bgm.want(home || V.phase === 'lobby' || V.phase === 'night' || V.phase === 'over');
    FX.bgm.duck(!!Speaker.text);
  }

  function frame(o) {
    var banners = '';
    if (!live) banners += '<div class="banner warn">连接断开了，正在重连…</div>';
    if (V.you.host && !Speaker.unlocked && (V.cues || []).length) {
      banners += '<div class="banner act" data-act="unlock"><span>点一下这里，开启语音播报</span></div>';
    }
    if (!V.host_online && !V.you.host) {
      banners += '<div class="banner warn act"><span>房主' + (V.host_seat ? '（' + V.host_seat + '号）' : '') +
        '掉线了，播报暂停</span><button class="btn sm" data-act="take-host">用我的手机播报</button></div>';
    } else if (V.stalled && !V.you.host) {
      // 房主的手机还连着，但一句话很久都没播完（声音被系统停掉了、手机卡住了）
      banners += '<div class="banner warn act"><span>播报停了</span>' +
        '<button class="btn sm" data-act="take-host">用我的手机播报</button></div>';
    } else if (V.stalled && V.you.host && Speaker.unlocked) {
      banners += '<div class="banner act" data-act="unlock"><span>播报停了，点一下这里继续</span></div>';
    }
    (V.claims || []).forEach(function (c) {
      // 写上这个座位原来是谁（游戏中掉线的座位上名字的位置写着「掉线」）；新手机填的名字不一样时也写出来，房主一眼看得出不对
      var owner = seatOf(c.seat).name || '';
      banners += '<div class="banner act"><span>新手机' + (c.name && c.name !== owner ? '「' + esc(c.name) + '」' : '') +
        '要接管 ' + c.seat + ' 号' + (owner ? '（' + esc(owner) + '）' : '') + '</span>' +
        '<button class="btn sm" data-act="claim-no" data-rid="' + esc(c.rid) + '">拒绝</button>' +
        '<button class="btn sm" data-act="claim-ok" data-rid="' + esc(c.rid) + '" data-n="' + c.seat + '">同意</button></div>';
    });
    // 横幅区和「播报中」这一行始终都在（没内容时是空的 / 隐藏的），这样它们出现、消失时
    // 下面的按钮还是原来那些节点，不会因为画面重排而丢掉一次点击
    var bar = '';
    if (V.you.host) bar += '<div class="say"' + (Speaker.text ? '' : ' hidden') + '>播报中…</div>';
    if (o.peek && V.me) bar += '<div class="peekrow"><button class="peekbtn" data-hold="1">按住看身份</button></div>';
    bar += o.bar || '';
    return '<div class="screen ' + (o.cls || '') + '">' +
      '<header class="top"><button class="code" data-act="qr" aria-label="房间号">' + V.code + '</button>' +
      '<div class="ttl">' + (o.title || '') + '</div>' +
      '<button class="more" data-act="menu" aria-label="菜单"><i></i><i></i><i></i></button></header>' +
      '<div class="banners">' + banners + '</div>' +
      '<main class="main" data-k="' + (o.key || V.phase) + '">' + o.main + '</main>' +
      (bar ? '<footer class="bar">' + bar + '</footer>' : '') + '</div>';
  }

  function btn(label, a, cls, off, data) {
    return '<button class="btn ' + (cls || '') + '" data-act="' + a + '"' + (data || '') + (off ? ' disabled' : '') + '>' + label + '</button>';
  }
  function row() { return '<div class="row">' + Array.prototype.join.call(arguments, '') + '</div>'; }
  function wait(t) { return '<div class="wait">' + t + '</div>'; }
  function ask(title, hint) { return '<div class="ask"><h2>' + title + '</h2>' + (hint ? '<p>' + hint + '</p>' : '') + '</div>'; }
  function stage(title, body) { return '<div class="stage"><h2>' + title + '</h2>' + (body || '') + '</div>'; }

  // 座位围成一圈：1 号在正上方，顺时针排下去，和大家实际围坐的样子一致。center 是圆桌中间显示的内容。
  // 号码牌的中心钉在圈上，名字和标签往下挂（多一行字不会把号码牌顶上去）。
  // 每个座位在 tile() 里登记自己身上挂了什么（警徽、「我 / 房主」、记号、胶囊、名字多宽、下面几行字），
  // grid() 把它们换成几块矩形，再沿着这一圈一个挨一个地摆：每一对相邻座位按它们实际挨着的方向，
  // 留出刚好互不压住的距离（左右挨着只要横着让开，上下挨着要让开挂下来的字），多出来的空按比例分给每一段。
  // 桌子的大小看这一屏还剩多高（ringRoom，画完量的）：先照常大小、圆一点；放不下就压扁一点（人少的局先缩窄），
  // 还放不下再把号码牌和名字小一号；人多的局最后再把名字收窄一点（长名字多省略几个字）。
  // 地方够的时候照旧等距排开，看着整齐。同一屏里座位不乱挪（见 ringLast）。
  // 10 人以上标签改成贴在号码牌底边的小胶囊（见 tile）。
  var ringSeats = {};
  // 上一次画圆桌的摆法。同一屏里只是座位上挂的东西变了（有人坐下、狼队友选了刀、有人投了票），
  // 原来的位置只要还互不压住、也放得下，就一个都不挪：手指正要点的座位不会突然滑走
  var ringLast = null;
  // 这一屏是哪一屏：阶段、第几夜 / 第几天、白天的哪一步、夜里轮到的是哪种操作
  function ringKey() {
    var d = V.day || {}, p = (V.night && V.night.prompt) || {};
    return [V.phase, V.night_no, d.no, d.stage, p.type, p.ui, ui.mode].join(':');
  }
  function grid(fn, center) {
    var n = V.seats.length, small = compact();
    var vw = window.innerWidth || 375, vh = window.innerHeight || 700;
    var full = Math.min(440, Math.min(vw, 520) - (vw <= 340 ? 20 : 32));      // 一整行多宽（页面最宽 520，两边留白）
    ringSeats = {};
    var tiles = V.seats.map(fn);
    var info = V.seats.map(function (s) { return ringSeats[s.seat] || { lines: [] }; });
    // 还没量过时按估计：顶栏、标题和底部按钮大约占多高
    var room = ringRoom || vh - (V.phase === 'day' ? 270 : V.phase === 'night' ? 210 : 230);
    var base = n <= 6 ? 1.06 : n <= 9 ? 1.1 : 0.9;
    var sz0 = n <= 6 ? 62 : n <= 9 ? 56 : n <= 12 ? 50 : n <= 15 ? 44 : 40, floor = small ? 38 : 44;
    // 大厅里每个座位都先按坐上了房主留出「房主」两个字的地方（房主随时可能入座、换座，别人手机上的座位不用挪）；
    // 这样留了第一屏放不下、不留放得下（人很多、屏幕又矮），就不留
    var held = info.map(function (m) {
      if (!(m.cres > m.corner)) return m;
      var c = {};
      for (var k in m) c[k] = m[k];
      c.corner = m.cres;
      return c;
    });
    var pick = fit(held);
    if (pick.over > 0 && held.some(function (m, i) { return m !== info[i]; })) {
      var bare = fit(info);
      if (bare.over <= 0 || bare.over < pick.over - 6) pick = bare; else info = held;
    } else {
      info = held;
    }
    function fit(info) {
      var pick = null;
      for (var step = 0; step < 3; step++) {
        // tight：小一号；人多时第三档再把名字收窄（2）
        var sz = Math.max(floor, sz0 - 4 * step), tight = step ? (small && step > 1 ? 2 : 1) : 0, below = ringBelow(info, sz, tight, small);
        var H = room - sz - below - 14;             // 桌子本身（号码牌中心围成的一圈）最多能有多高
        var ws = n <= 9 && H / base < full ? [Math.max(250, Math.min(full, H / base)), full] : [full];
        for (var k = 0; k < ws.length; k++) {
          // edge：桌子两边到屏幕边还有多宽（页面两边的留白，桌子缩窄时再加上缩掉的部分），长标签最多伸到这里
          var w = Math.floor(ws[k]), edge = (full - w) / 2 + (vw <= 340 ? 10 : 16) - 2;
          var geo = ringGeo(w, sz, info, tight, small, H / w, edge), over = geo.ratio * w + sz + geo.lab + 14 - room;
          // 换一种（更扁、更小、名字更窄）只在能放下、或者至少少滑 6 像素时才值得
          if (!pick || (over <= 0 && pick.over > 0) || over < pick.over - 6) {
            pick = { sz: sz, w: w, geo: geo, step: step, tight: tight, edge: edge, over: over };
          }
          if (over <= 0) break;
        }
        if (pick.over <= 0) break;
      }
      return pick;
    }
    var ctx = [n, vw, ringKey()].join('|'), last = ringLast;
    // 同一屏里，这一屏剩下的高度没变（只是座位上挂的东西变了）、或者重新算出来的桌子和原来差不多大
    // （号码牌一样大，宽、高都差不到 24 像素）时，沿用原来的位置；但不能比重新排更出第一屏
    // （同一步里上面多出一块投票结果、空间变小了，就重新排）
    if (last && last.ctx === ctx && (Math.abs(last.room - room) <= 3 || (last.sz === pick.sz && last.step === pick.step &&
        Math.abs(last.w - pick.w) <= 24 && Math.abs(last.geo.ratio * last.w - pick.geo.ratio * pick.w) <= 24))) {
      var kept = ringStill(last, info, small);
      if (kept && kept.geo.ratio * kept.w + kept.sz + kept.geo.lab + 14 - room <= Math.max(0, pick.over) + 2) pick = kept;
    }
    ringLast = { ctx: ctx, room: room, sz: pick.sz, step: pick.step, tight: pick.tight, w: pick.w, edge: pick.edge, geo: pick.geo };
    var a = pick.w / 2 - pick.sz / 2 - 4;
    var slots = tiles.map(function (html, i) {
      var at = pick.geo.at[i];
      return '<div class="slot" style="left:calc(50% + (50% - var(--sz) / 2 - 4px) * ' + (at[0] / a).toFixed(4) + ');top:' +
        (50 + 50 * at[1] / pick.geo.b).toFixed(2) + '%">' + html + '</div>';
    }).join('');
    return '<div class="ring' + (small ? ' compact' : '') + (pick.step ? ' tight' : '') + (small && pick.step > 1 ? ' narrow' : '') +
      '" style="--sz:' + pick.sz + 'px;--w:' +
      pick.w + 'px;--ratio:' + pick.geo.ratio + ';--lab:' + pick.geo.lab + 'px">' +
      '<div class="table' + (center && center.indexOf('class="clock') >= 0 ? ' clk' : '') + '">' + (center || tableDefault()) + '</div>' + slots + '</div>';
  }
  function compact() { return V.seats.length >= 10; }
  // 一段字大约多宽，以字号为单位，宁可算宽一点（按 XiaoWei 实测：汉字 1.02，M / W 0.87，其余大写 0.72 以内，小写和数字 0.55 以内）。
  // 字体里没有的字换成别的字体画：“ ” · … 和拉丁字母大约一个字宽；★ → ① 这些符号区里有不少是彩色表情（✨ ⭐ 约 1.31），
  // 一律按 1.36 算；昵称里常见的 ꧁ ꧂ ༺ ༻ 这类别的文字的花边最宽到约 2 个字宽，没列出来的一律按 2 算
  function emw(t) {
    t = String(t == null ? '' : t).replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, 'x');
    var c = 0, last = 0;                 // last：前一个看得见的字算了多宽
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i), k = t.charCodeAt(i), w;
      if (k === 0xfe0f) {
        // 要求前一个字画成彩色表情：‼️ ™️ ©️ ㊗️ 1️⃣ 这些平时是普通符号的，也按表情宽算（中间隔着别的变体选择符也一样）
        if (last > 0 && last < 1.36) { c += 1.36 - last; last = 1.36; }
        continue;
      }
      if (k === 0x20e3) {
        // 键帽：数字 / # / * + U+FE0F + U+20E3 合成一个表情；别的拼法可能画成两个，按宽的算
        w = t.charCodeAt(i - 1) === 0xfe0f && /[0-9#*]/.test(t.charAt(i - 2)) ? 0 : 1.6;
      } else if (k < 128) {
        w = /[MWmw@%]/.test(ch) ? 0.88 : /[A-Z#&]/.test(ch) ? 0.73 : /[=~<>]/.test(ch) ? 0.66 :
          /[ijlIJ1.,:;!'|()\s]/.test(ch) ? 0.36 : /[02-9]/.test(ch) ? 0.6 : 0.56;
      } else if (k >= 0xd800 && k < 0xdc00) {
        // 两个字符拼成的一个字：大多是表情；楔形文字、圣书字这几块特别宽
        var cp = (k - 0xd800) * 0x400 + (t.charCodeAt(++i) - 0xdc00) + 0x10000;
        w = cp >= 0x1f000 && cp < 0x1fb00 ? 1.36 : cp >= 0x12000 && cp < 0x13500 ? 5 : 2.06;
      } else {
        w = (k >= 0xfe00 && k < 0xfe10) || (k >= 0x200b && k < 0x2010) ? 0 :           // 变体选择符、零宽字符
          k >= 0x2190 && k < 0x2c00 ? 1.36 :
          k >= 0xfdf0 && k < 0xfe00 ? 6 : k === 0x2e3a ? 2 : k === 0x2e3b ? 3 :        // ﷽ 这类连写、⸺ ⸻ 长破折号
          k < 0x530 || (k >= 0x1e00 && k < 0x2190) || (k >= 0x2e80 && k < 0xa000) || (k >= 0xac00 && k < 0xd800) ||
          (k >= 0xf900 && k < 0xfb00) || (k >= 0xfe10 && k < 0xfe70) || (k >= 0xff00 && k < 0xfff0) ? 1.03 : 2;
      }
      c += w;
      if (w > 0) last = w;
    }
    return Math.round(c * 100) / 100;
  }
  // 一个座位占的几块地方 [左, 上, 右, 下]，相对号码牌中心，像素，y 朝下。数字和 style.css 里 .seat 那几条一一对应
  function seatBoxes(m, sz, tight, small) {
    var h = sz / 2, out = [[-h, -h, h, h]];
    if (m.star) out.push(small ? [-h - 7, -h - 7, -h + 13, -h + 13] : [-h - 9, -h - 9, -h + 17, -h + 17]);
    if (m.corner) {
      var cw = m.corner * (tight ? 10 : 11) + (tight ? 8 : 10);
      out.push(!small ? [h + 9 - cw, -h - 5, h + 9, -h + 11] :
        m.av ? [-h - 5, -h - 4, -h - 5 + cw, -h + 12] : [h + 5 - cw, -h - 4, h + 5, -h + 12]);
    }
    if (m.av) {
      var bw = Math.max(20, m.av * 7.3 + 9);       // 亮了牌的座位，号码挪到角上的小圆牌
      out.push(small ? [h + 5 - bw, -h - 6, h + 5, -h + 14] : [h + 5 - bw, h - 16, h + 5, h + 4]);
    }
    if (m.st) out.push(small ? [-8.5, h - 9, 8.5, h + 8] : [-h - 10, h - 19, -h + 12, h + 3]);
    if (m.pill) out.push([-(m.pill * 11 + 10) / 2, h - 9, (m.pill * 11 + 10) / 2, h + 7]);
    var y = h + 2, lh = tight ? 16 : 17;
    if (m.name) {
      var nw = Math.min(sz + (tight > 1 ? 8 : small ? 16 : 22), m.name * (tight ? 12 : 13) + 4);
      y += small ? 6 : 0;
      out.push([-nw / 2, y, nw / 2, y + lh]);
      y += lh + 2;
    }
    if (m.lines && m.lines.length) {
      var tw = Math.max.apply(null, m.lines) * 12 + 2;
      out.push([-tw / 2, y, tw / 2, y + 15 * m.lines.length]);
      y += 15 * m.lines.length + 2;
    }
    if (m.marks) out.push([-(m.marks * 20 - 2) / 2, y, (m.marks * 20 - 2) / 2, y + 16]);
    return out;
  }
  // 座位 A 在原点、座位 B 在方向 (ux, uy) 上：B 至少要离开多远，两边的每一块都不重叠（中间再留 2 像素的缝）
  function sepNeed(A, B, ux, uy) {
    var need = 0;
    for (var i = 0; i < A.length; i++) {
      for (var j = 0; j < B.length; j++) {
        var a = A[i], b = B[j];
        // B 挪动 t 之后和 a 横着重叠、竖着重叠的 t 各是一段，两段都重叠时才算压住；要挪过两段重合部分的上端
        var x = overlapT(a[0] - 2 - b[2], a[2] + 2 - b[0], ux), y = overlapT(a[1] - 2 - b[3], a[3] + 2 - b[1], uy);
        var lo = Math.max(x[0], y[0]), hi = Math.min(x[1], y[1]);
        if (hi > lo && hi > need) need = hi;
      }
    }
    return need;
  }
  // 挪动 t·u 后落在开区间 (p, q) 里的 t 是哪一段
  function overlapT(p, q, u) {
    if (Math.abs(u) < 1e-9) return p < 0 && q > 0 ? [-Infinity, Infinity] : [Infinity, -Infinity];
    return u > 0 ? [p / u, q / u] : [q / u, p / u];
  }
  // 同样的宽度、号码牌大小和座位内容，算出来的摆法都一样：记下来，不用每次重画都重算
  // 号码牌下沿以下最多挂出来多高（名字、几行标签、狼人的选择）
  function ringBelow(info, sz, tight, small) {
    var below = 0;
    info.forEach(function (m) { seatBoxes(m, sz, tight, small).forEach(function (r) { below = Math.max(below, r[3] - sz / 2); }); });
    return Math.ceil(below);
  }
  // 宽 w、号码牌 sz 时每个座位放在哪。want 是这一屏放得下的高宽比：桌子最圆到 base，
  // 屏幕矮时压扁到 want，但不扁过放得下所有座位、中间还看得见字的程度
  var ringCache = {}, ringCacheN = 0;
  function ringGeo(w, sz, info, tight, small, want, edge) {
    var n = info.length, base = n <= 6 ? 1.06 : n <= 9 ? 1.1 : 0.9, below = ringBelow(info, sz, tight, small);
    // 上边一排挂下来的字和桌子中间的字（约 60 高）之间也要留空
    var least = Math.max(0.5, Math.ceil((sz / 2 + below + 34) * 2 / w * 100) / 100);
    var t = Math.max(least, Math.min(base, Math.floor(want * 100) / 100));
    var key = [w, sz, tight, small, t, Math.round(edge), JSON.stringify(info)].join('|');
    if (ringCache[key]) return ringCache[key];
    if (++ringCacheN > 60) { ringCache = {}; ringCacheN = 1; }
    // 人多时排成圆角矩形的样子（人越多越方）：同样大小的桌子一圈更长，上下两排坐得下更多人，桌子就不用那么高
    var boxes = info.map(function (m) { return seatBoxes(m, sz, tight, small); }), hw = 0;
    boxes.forEach(function (bb) { bb.forEach(function (r) { hw = Math.max(hw, -r[0], r[2]); }); });
    // 最左、最右的座位挂着的字（亮牌时的长死因、一排狼人记号）不能伸出屏幕：太宽就把这一圈往里收
    var pw = n <= 9 ? 2 : n <= 12 ? 3 : n <= 15 ? 4 : 6, a = Math.min(w / 2 - sz / 2 - 4, w / 2 + (edge || 0) - hw);
    var b = w / 2 * t, shape = loop(a, b, pw), idx = n === 1 ? [0] : evenly(shape, boxes);    // 只有一个座位（改板子减到 1 张牌）：放在正上方
    if (!idx) {
      // 等距排不下：先看这个高度一个挨一个摆放不放得下，不行就二分把桌子拉高到刚好放得下
      if (!pack(shape, boxes, 1)) {
        var lo = b, hi = w * 3;
        for (var it = 0; it < 18; it++) {
          var mid = (lo + hi) / 2;
          if (pack(loop(a, mid, pw), boxes, 1)) hi = mid; else lo = mid;
        }
        b = hi;
        shape = loop(a, b, pw);
      }
      // 多出来的空按比例分给每一段：把每一段要的距离一起放大，放大到刚好还绕得满一圈
      idx = pack(shape, boxes, 1);
      var k0 = 1, k1 = 3;
      for (var it2 = 0; idx && it2 < 12; it2++) {
        var k = (k0 + k1) / 2, got = pack(shape, boxes, k);
        if (got) { idx = got; k0 = k; } else k1 = k;
      }
      if (!idx) idx = evenly(shape, null);       // 怎么都放不下（不会发生）：至少等距排开
    }
    var at = idx.map(function (q) { return shape.pts[q]; });
    return (ringCache[key] = { ratio: Math.ceil(b * 2 / w * 1000) / 1000, b: b, at: at, lab: ringLab(at, boxes, b, sz) });
  }
  // 最低的号码牌下沿以下，实际还挂着多高的字（只看真正排在下面的那几个座位）
  function ringLab(at, boxes, b, sz) {
    var low = b + sz / 2;
    for (var i = 0; i < at.length; i++) {
      for (var r = 0; r < boxes[i].length; r++) low = Math.max(low, at[i][1] + boxes[i][r][3]);
    }
    return Math.ceil(low - b - sz / 2);
  }
  // 原来的摆法换上新的座位内容还行不行：任意两个座位都不压住、不伸出屏幕、上面一排挂下来的字碰不到桌子中间的字。
  // 行就照原样用（只重算下面挂多高），不行返回 null
  function ringStill(last, info, small) {
    var sz = last.sz, geo = last.geo, at = geo.at, n = info.length, lim = last.w / 2 + last.edge;
    var boxes = info.map(function (m) { return seatBoxes(m, sz, last.tight, small); });
    if (at.length !== n || geo.b < sz / 2 + ringBelow(info, sz, last.tight, small) + 34) return null;
    for (var i = 0; i < n; i++) {
      for (var r = 0; r < boxes[i].length; r++) {
        if (at[i][0] + boxes[i][r][0] < -lim || at[i][0] + boxes[i][r][2] > lim) return null;
      }
      for (var j = i + 1; j < n; j++) {
        var dx = at[j][0] - at[i][0], dy = at[j][1] - at[i][1];
        for (r = 0; r < boxes[i].length; r++) {
          for (var q = 0; q < boxes[j].length; q++) {
            var A = boxes[i][r], B = boxes[j][q];
            if (A[0] - 1.5 < B[2] + dx && B[0] + dx < A[2] + 1.5 && A[1] - 1.5 < B[3] + dy && B[1] + dy < A[3] + 1.5) return null;
          }
        }
      }
    }
    return { sz: sz, step: last.step, tight: last.tight, w: last.w, edge: last.edge,
             geo: { ratio: geo.ratio, b: geo.b, at: at, lab: ringLab(at, boxes, geo.b, sz) } };
  }
  // 座位排成的一圈：|x/a|^p + |y/b|^p = 1（像素，原点在桌子中间，y 朝下）。p = 2 是椭圆，p 越大越接近圆角矩形。
  // 从正上方开始顺时针，每隔约 2 像素弧长取一个点 [x, y]
  function loop(a, b, p) {
    var steps = 1440, e = 2 / p, raw = [], len = [0];
    for (var i = 0; i <= steps; i++) {
      var t = i / steps * Math.PI * 2, sn = Math.sin(t), cs = Math.cos(t);
      raw.push([a * (sn < 0 ? -1 : 1) * Math.pow(Math.abs(sn), e), -b * (cs < 0 ? -1 : 1) * Math.pow(Math.abs(cs), e)]);
      if (i) len.push(len[i - 1] + Math.sqrt(Math.pow(raw[i][0] - raw[i - 1][0], 2) + Math.pow(raw[i][1] - raw[i - 1][1], 2)));
    }
    var total = len[steps], m = 2 * Math.max(120, Math.round(total / 4)), pts = [], j = 0;     // 双数个点：正下方正好有一个
    for (var q = 0; q < m; q++) {
      var d = total * q / m;
      while (j < steps - 1 && len[j + 1] < d) j++;
      var p0 = raw[j], p1 = raw[j + 1], f = (d - len[j]) / ((len[j + 1] - len[j]) || 1);
      pts.push([p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f]);
    }
    return { pts: pts, b: b };
  }
  // 第 i 个座位在点 p、第 j 个座位在点 q 时，两个座位之间够不够远（要的距离乘以 k）
  function gapOk(shape, boxes, i, p, j, q, k) {
    var P = shape.pts[p], Q = shape.pts[q], dx = Q[0] - P[0], dy = Q[1] - P[1], L = Math.sqrt(dx * dx + dy * dy);
    if (L < 1) return false;
    return L >= k * sepNeed(boxes[i], boxes[j], dx / L, dy / L);
  }
  // 等距排开（地方够时用，看着整齐）：每一对相邻座位都互不压住才算数。boxes 为 null 时不检查
  function evenly(shape, boxes) {
    var m = shape.pts.length, n = V.seats.length, idx = [];
    for (var i = 0; i < n; i++) idx.push(i <= n / 2 ? Math.round(m * i / n) : m - idx[n - i]);     // 左半边照镜子，左右严格对称
    for (var j = 0; boxes && j < n; j++) if (!gapOk(shape, boxes, j, idx[j], (j + 1) % n, idx[(j + 1) % n], 1)) return null;
    return idx;
  }
  // 从 1 号（正上方）起顺时针往右半边一个挨一个地摆，每个座位放在离上一个刚好够远的地方（要的距离乘以 k）；
  // 左半边照镜子摆，左右对称看着整齐。所以每一段要的距离取它和镜子里那一段中大的那个。
  // 人数是双数时正下方坐一个人，单数时正下方左右两个人之间也要够远。放不下返回 null
  function pack(shape, boxes, k) {
    var m = shape.pts.length, mid = m / 2, n = boxes.length, half = Math.floor(n / 2), idx = [0], pts = shape.pts;
    function mir(i) { return (n - i) % n; }
    // 第 a 个在点 p、第 b 个在点 q；镜子里是第 mir(b) 个挨着第 mir(a) 个，方向左右反过来
    function ok(a, p, b, q) {
      var P = pts[p], Q = pts[q], dx = Q[0] - P[0], dy = Q[1] - P[1], L = Math.sqrt(dx * dx + dy * dy);
      if (L < 1) return false;
      return L >= k * Math.max(sepNeed(boxes[a], boxes[b], dx / L, dy / L), sepNeed(boxes[mir(b)], boxes[mir(a)], dx / L, -dy / L));
    }
    for (var i = 1; i <= half; i++) {
      var p = idx[i - 1], q = p + 1, P = pts[p];
      // 两个号码牌本身就要隔开 k·(号码牌 + 缝)，没到这么远的点不用细算
      var lb = k * (boxes[i][0][2] * 2 + 4);
      while (q <= mid && Math.pow(pts[q][0] - P[0], 2) + Math.pow(pts[q][1] - P[1], 2) < lb * lb) q++;
      while (q <= mid && !ok(i - 1, p, i, q)) q++;
      if (q > mid || (n % 2 && q >= mid)) return null;
      idx.push(q);
    }
    if (n % 2 === 0) {
      idx[half] = mid;                                  // 双数：正下方那个人坐在正中
      if (!ok(half - 1, idx[half - 1], half, mid)) return null;
    } else {
      var x = pts[idx[half]][0];                         // 单数：正下方左右两个人隔着中线
      if (!(2 * x >= k * sepNeed(boxes[half], boxes[half + 1], -1, 0))) return null;
    }
    for (var j = half + 1; j < n; j++) idx.push(m - idx[mir(j)]);
    return idx;
  }
  // ---------- 发言计时钟：白天发言的环节，桌子中间换成一个钟。线下一般是一个人拿着手机替大家计时、报谁发言，
  // 所以钟上不写谁在发言。点一下开始，再点暂停，再点接着走，长按重置；有警长时多一个「警长 +30」；
  // 所有手机同步显示（服务器只给「还剩几秒」，换算成本机时间几点结束）。最后 5 秒钟面跳、指针抖，
  // 开始计时的那台手机每秒嘀一声，到点响一下
  var clk = { on: false, paused: false, end: 0, rest: 0, secs: 0, seat: 0, last: -1, held: false, sh: false };
  var SPEECH = ['e_speech', 'e_pk', 'discuss', 'pk', 'dusk'];
  function speechSecs() { var v = V.config.speech; return v == null ? 90 : +v; }
  function clockOn() { return !!(V && V.phase === 'day' && V.day && has(SPEECH, V.day.stage) && speechSecs() > 0); }
  function clockSync() {
    var t = clockOn() && V.day.timer;
    if (!t) { clk.on = false; clk.last = -1; clockLoop(); return; }
    var fresh = !clk.on || clk.seat !== t.seat || clk.secs !== t.secs || clk.paused !== !!t.paused;
    clk.on = true; clk.seat = t.seat; clk.secs = t.secs; clk.paused = !!t.paused; clk.sh = !!t.sheriff;
    if (clk.paused) {
      clk.rest = t.left * 1000;
    } else {
      // 同一次计时，每次推来的「还剩几秒」都会有零点几秒的网络误差：差得不多就不改，钟不会来回跳
      var end = Date.now() + t.left * 1000;
      if (fresh || Math.abs(end - clk.end) > 600) clk.end = end;
    }
    if (fresh) clk.last = -1;
    clockLoop();
  }
  function clockMs() { return clk.paused ? clk.rest : Math.max(0, clk.end - Date.now()); }
  function clockState() {
    var base = speechSecs();
    if (!clk.on) return { left: base, frac: 1, txt: mmss(base), sub: '', cls: '', ms: base * 1000 };
    var ms = clockMs(), left = Math.ceil(ms / 1000);
    return {
      left: left, frac: ms / (clk.secs * 1000), txt: mmss(left), ms: ms,
      sub: clk.paused ? '暂停 · 长按重置' : ms <= 0 ? '时间到' : '',
      cls: clk.paused ? ' paused' : ms <= 0 ? ' over' : ms <= 5000 ? ' hurry run' : ' run'
    };
  }
  function mmss(n) { return Math.floor(n / 60) + ':' + ('0' + n % 60).slice(-2); }
  function clockHtml() {
    var st = clockState(), deg = (1 - st.frac) * 360;
    return '<button class="clock' + st.cls + '" data-act="timer" aria-label="发言计时">' +
      '<svg viewBox="-100 -100 200 200" aria-hidden="true">' +
      '<circle class="arc" r="91" pathLength="100" transform="rotate(-90)" stroke-dasharray="' + (st.frac * 100).toFixed(2) +
      ' 100" stroke-dashoffset="' + (-(1 - st.frac) * 100).toFixed(2) + '"/>' +
      '<g class="shk"><g class="hand" transform="rotate(' + deg.toFixed(1) + ')"><path d="M0 -50L0 -84"/><circle cy="-50" r="4.5"/></g></g>' +
      '</svg><span class="tx"><b class="big">' + st.txt + '</b>' + (st.sub ? '<span class="sm">' + st.sub + '</span>' : '') + '</span></button>' +
      // 有警长时：轮到警长发言，计时的人点这里，这一轮多给几秒（还没开始就直接按警长的时长开始）
      (V.day.sheriff_extra && !(clk.on && clk.sh && st.ms > 0) ? '<button class="clk-sh" data-act="timer-sh">警长 +' + V.day.sheriff_extra + '</button>' : '');
  }
  // 走动的时候每 100 毫秒只改钟本身（字、指针、圆弧），不重画整屏
  var clkT = null;
  function clockLoop() {
    var run = clk.on && !clk.paused && clockMs() > 0;
    if (run && !clkT) clkT = setInterval(clockTick, 100);
    if (!run && clkT) { clearInterval(clkT); clkT = null; }
  }
  function clockTick() {
    var el = app.querySelector('.clock');
    if (!V || !clockOn()) { clk.on = false; return clockLoop(); }
    var st = clockState();
    if (el) {
      var tpl = document.createElement('div');
      tpl.innerHTML = clockHtml();
      morph(el.parentNode, tpl);
    }
    // 开始计时的那台手机（计时的人）：最后 5 秒每秒嘀一声，到点响一下
    var mine = clk.seat ? clk.seat === V.you.seat : V.you.host;
    if (st.left !== clk.last) {
      if (mine && clk.last !== -1 && FX.beep) {
        if (st.left <= 5 && st.left > 0) FX.beep(st.left <= 2 ? 1320 : 990, .07, .18);
        if (st.left === 0) { FX.beep(784, .18, .25); setTimeout(function () { FX.beep(523, .4, .25); }, 190); }
      }
      clk.last = st.left;
    }
    clockLoop();
  }
  // 长按钟面 0.6 秒：重置。松手前就生效（手机轻震一下），松手时的那次点击不再算「开始 / 暂停」
  var holdT = null;
  function clockDown(e) {
    var el = e.target && e.target.closest ? e.target.closest('.clock') : null;
    if (!el || !el.classList) return;
    clearTimeout(holdT);
    el.classList.add('press');
    holdT = setTimeout(function () {
      holdT = null;
      el.classList.remove('press');
      if (!clk.on) return;
      clk.held = true;
      setTimeout(function () { clk.held = false; }, 1500);
      if (navigator.vibrate) try { navigator.vibrate(30); } catch (x) { /* 不支持就算了 */ }
      act('timer', { op: 'reset' });
    }, 600);
  }
  function clockUp() {
    clearTimeout(holdT);
    holdT = null;
    var el = app.querySelector('.clock.press');
    if (el && el.classList) el.classList.remove('press');
  }

  function tableDefault() {
    if (V.phase === 'night') return '<div class="sm">第 ' + V.night_no + ' 夜</div>';
    if (V.phase === 'day') {
      var alive = V.seats.filter(function (s) { return s.alive; }).length;
      return '<div class="big">' + alive + '<small>/' + V.seats.length + '</small></div><div class="sm">存活</div>';
    }
    return '<div class="big">' + V.seats.length + '</div><div class="sm">人局</div>';
  }

  // 谁做完了、谁还没做。返回 {m: {座位: 'ok' | 'wait'}, words: [做完了的说法, 没做完的说法]}。
  // 只在大家公开一起操作的环节用（看身份、上警、退水、投票、出局确认）；
  // 夜里不显示，否则等于告诉所有人谁是什么身份。
  function progress() {
    var m = {}, words = ['', ''];
    function mark(all, done) { (all || []).forEach(function (s) { m[s] = has(done, s) ? 'ok' : 'wait'; }); }
    if (V.phase === 'deal') {
      mark(V.seats.map(function (s) { return s.seat; }), V.deal.ready);
      words = ['已就绪', '未就绪'];
    } else if (V.phase === 'day') {
      var d = V.day, e = d.elect;
      if (d.stage === 'e_signup') { mark(e.players, e.decided); words = ['已选', '未选']; }
      if (d.stage === 'e_withdraw') { mark(e.cands, e.decided); words = ['已选', '未选']; }
      if (d.stage === 'e_vote' && e.vote) { mark(e.vote.voters, e.vote.voted); words = ['已投票', '未投票']; }
      if (d.stage === 'vote' && d.vote) { mark(d.vote.voters, d.vote.voted); words = ['已投票', '未投票']; }
      if (d.stage === 'settle' && d.settle) {
        mark(d.settle.waiting.concat(d.settle.done || []), d.settle.done);
        words = ['已确认', '待确认'];
      }
    }
    return { m: m, words: words };
  }
  // 一行汇总：「已投票 7 / 12，未投票：3号、8号」。号码一行写不下时只写人数（谁没做看座位旁边的记号）：
  // 这一行一旦折成两行，下面的圆桌就整个往下挪，而这时候大家正在点座位
  function progressLine(prog) {
    var all = Object.keys(prog.m).map(Number).sort(function (a, b) { return a - b; });
    if (!all.length) return '';
    var left = all.filter(function (s) { return prog.m[s] !== 'ok'; });
    var done = prog.words[0] + ' ' + (all.length - left.length) + ' / ' + all.length, rest = '';
    if (left.length) {
      rest = prog.words[1] + '：' + left.join('、') + '号';
      // 两个记号各约 20、30 像素；这一行左右各缩进 4 像素（窄屏页面两边各留 10，否则 16），字号 15、字距 0.5
      var vw = window.innerWidth || 375, width = Math.min(vw, 520) - (vw <= 340 ? 20 : 32) - 8;
      var need = 50 + (emw(done) + emw(rest)) * 15 + (done.length + rest.length) * 0.5;
      if (need > width - 4) rest = prog.words[1] + ' ' + left.length + ' 人';
    }
    return '<div class="progline"><i class="st ok"></i>' + done + (rest ? '<i class="st wait"></i>' + rest : '') + '</div>';
  }
  // 把上面的结果写进一个座位格子的参数里
  function withProgress(o, prog, seat) {
    var st = prog.m[seat];
    if (st) { o.st = st; o.stw = prog.words[st === 'ok' ? 0 : 1]; }
    return o;
  }

  // 一个座位格子。o.act 有值时可以点。o.st 是 'ok' / 'wait' 时，在座位旁边打一个「做完了 / 还没做」的记号。
  function tile(s, o) {
    o = o || {};
    var cls = ['seat'];
    if (!s.taken) cls.push('empty');
    if (s.seat === V.you.seat) cls.push('me');
    if (!s.alive) cls.push('dead');
    if (s.taken && !s.online) cls.push('off');
    if (o.sel) cls.push('sel');
    if (o.dis) cls.push('dis');
    if (o.cls) cls.push(o.cls);
    if (s.shown) cls.push('hasav');
    var name = s.taken ? esc(s.name) : '空位';
    // 游戏中有人掉线（锁屏、切走）：名字那一行改写成红色的「掉线」，不另加一行，旁边的座位不用让地方
    var live = V.phase === 'night' || V.phase === 'day', gone = live && s.taken && s.alive && !s.online;
    var corner = s.seat === V.you.seat ? '我' : (s.host ? '房主' : '');
    // 人多时亮了牌的座位，号码在右上角、「我 / 房主」挪到左上角；左上角已经有警徽（翻牌的白痴、骑士当着警长），
    // 或者结束亮牌时，就不再写「我 / 房主」；「房主」两个字会碰到右上角的号码，也不写
    if (compact() && s.shown && (s.sheriff || V.phase === 'over' || corner === '房主')) corner = '';
    var tag = o.tag || (s.shown ? role(s.shown).name : (!s.alive ? '出局' :
      (s.taken && !s.online && !live ? '掉线' : (s.can_vote === false ? '无票' : ''))));
    if (o.st) {
      // 9 人以内座位之间有空，直接把「已投票 / 未投票」写在名字下面；
      // 人再多就会互相压住，只留圆牌旁边的记号，文字看标题下面那一行汇总
      if (V.seats.length <= 9 && !tag) tag = o.stw;      // 已经有别的标签时不再接一段，太长会伸到邻座
      cls.push('st-' + o.st);
    }
    // 人多的时候标签贴在号码牌底边（一行，第二行以后的不显示），否则写在名字下面
    var small = compact(), first = String(tag).split('<br>')[0], mark = o.st ? '<i class="st ' + o.st + '"></i>' : '';
    // 人多时「做完了 / 还没做」的记号在号码牌底边正中：有胶囊就放进胶囊最前面，没有就单独贴在那里
    var pill = small && tag ? '<i class="tg pill">' + mark + first + '</i>' : '';
    if (pill) mark = '';
    var line = tag && !small ? '<i class="tg">' + tag + '</i>' : '';
    var marks = o.marks && o.marks.length ? '<span class="marks">' + o.marks.map(function (x) { return '<i>' + x + '</i>'; }).join('') + '</span>' : '';
    // 告诉 grid 这个座位身上挂了什么、各有多宽：它据此决定相邻座位之间留多大的空。
    // 大厅里大家正一个个点座位：每个座位都先按坐了一个最长名字、掉了线的人留地方，
    // 别人坐下、换座、锁屏掉线时座位都不用挪（「我」只在自己点了座位之后才出现在自己的座位上；
    // cres 是给「房主」留的宽，见 grid）。游戏中名字那一行至少按「掉线」两个字留宽。
    // o.reserve 是先留出来的狼人记号个数（狼人选刀时每个活着的人都按狼人都选了它留，队友选了刀别的座位也不用挪）
    var lobby = V.phase === 'lobby';
    ringSeats[s.seat] = {
      name: Math.max(s.taken ? emw(name) : 0, lobby ? 8 : 0, live && s.taken && s.alive ? 2.06 : 0), star: s.sheriff ? 1 : 0,
      corner: corner ? emw(corner) : 0, cres: lobby ? 2.06 : 0, av: s.shown ? String(s.seat).length : 0,
      st: mark ? 1 : 0, pill: Math.max(pill ? emw(first) + (o.st ? 1.1 : 0) : 0, lobby && small ? 2.06 : 0),
      lines: line ? String(tag).split('<br>').map(emw) : (lobby && !small ? [2.06] : []),
      marks: Math.max(marks ? o.marks.length : 0, o.reserve || 0)
    };
    // 「做完了」的记号和胶囊放在号码牌外面：不能点的座位只把号码牌和名字压淡，它们保持清楚
    var inner = '<span class="tk">' + (s.sheriff ? '<i class="star" title="警长"></i>' : '') +
      (corner ? '<i class="corner">' + corner + '</i>' : '') + (s.shown ? av(s.shown) : '') + '<b>' + s.seat + '</b></span>' +
      mark + pill + (gone ? '<span class="nm gone">掉线</span>' : '<span class="nm">' + name + '</span>') + line + marks;
    if (o.act && !o.dis) {
      return '<button class="' + cls.join(' ') + '" data-act="' + o.act + '" data-seat="' + s.seat + '">' + inner + '</button>';
    }
    return '<div class="' + cls.join(' ') + '">' + inner + '</div>';
  }

  // 选人用的格子：targets 之外的不能点，picks 里的高亮
  function pickGrid(targets, red, marks) {
    return grid(function (s) {
      return tile(s, {
        act: 'pick', dis: !has(targets, s.seat), sel: has(ui.picks, s.seat),
        cls: red ? 'kill' : '', tag: marks && marks[s.seat] ? esc(marks[s.seat]) : ''
      });
    });
  }

  function order() { return info.roles.map(function (r) { return r.id; }); }

  function boardText(roles) {
    return order().filter(function (r) { return roles[r]; }).map(function (r) {
      return role(r).name + (roles[r] > 1 ? '×' + roles[r] : '');
    }).join(' ');
  }
  // 板子的名字：是常规板子就用它的名字，否则写「12 人自定义」
  function boardName() {
    var roles = V.config.roles, ids = order();
    var cur = JSON.stringify(ids.map(function (r) { return roles[r] || 0; })), hit = '';
    info.presets.forEach(function (p) {
      if (!hit && JSON.stringify(ids.map(function (r) { return p.roles[r] || 0; })) === cur) hit = p.name;
    });
    return hit || V.n + '人 自定义';
  }
  function rulesText() {
    var c = V.config;
    var w = { first: '女巫仅首夜可自救', never: '女巫不可自救', always: '女巫可自救' }[c.witch_self_save];
    var sp = c.speech == null ? 90 : +c.speech, ex = c.sheriff_extra == null ? 30 : +c.sheriff_extra;
    return (c.sheriff ? '有警长竞选，' : '无警长，') + (c.roles.witch ? w + '，' : '') + (c.win === 'all' ? '屠城' : '屠边') +
      (sp ? '，每人发言 ' + sp + ' 秒' + (c.sheriff && ex ? '，警长多 ' + ex + ' 秒' : '') : '');
  }

  function joinUrl() {
    var base = location.origin;
    if (/^(localhost|127\.|\[::1\])/.test(location.hostname) && info.lan) base = info.lan;
    return base + '/?room=' + V.code;
  }
  function qrSrc() { return '/api/qr?t=' + encodeURIComponent(joinUrl()); }

  // 从 start 开始按方向把活着的人排出来（发言顺序预览）
  function ring(start, dir) {
    var n = V.seats.length, out = [], s = start;
    for (var i = 0; i < n; i++) {
      if (seatOf(s).alive) out.push(s);
      s = ((s - 1 + dir) % n + n) % n + 1;
    }
    return out;
  }
  function seq(list) {
    return list.length > 7 ? list.slice(0, 5).join(' → ') + ' → … → ' + list[list.length - 1] : list.join(' → ');
  }

  // ---------- 首页

  var SND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/>' +
    '<path class="wave" d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/><path class="x" d="M16 9.5l5 5M21 9.5l-5 5"/></svg>';

  function homeScreen() {
    var hero = '<div class="hero">' +
      '<button class="snd' + (FX.bgm.muted ? ' off' : '') + '" data-act="snd" aria-label="背景音乐">' + SND + '</button>' +
      '<div class="moon"></div><h1 class="title">狼人杀</h1><p class="sub">面杀助手</p></div>';
    var ground = '<div class="ground"></div>';
    if (cred) return '<div class="screen home"><main class="main" data-k="home">' + hero + '<p class="hint center">正在进入房间…</p></main>' + ground + '</div>';
    var name = '<label class="field"><input id="in-name" maxlength="8" placeholder="你的昵称" aria-label="你的昵称" autocomplete="off" enterkeyhint="done"></label>';
    var code = '<label class="field"><input id="in-code" class="codein" inputmode="numeric" pattern="[0-9]*" maxlength="4" placeholder="房间号" aria-label="房间号" autocomplete="off" enterkeyhint="done"></label>';
    var body = fromLink
      ? name + code + btn('加入房间', 'join', 'pri') + '<div class="or"></div>' + btn('创建新房间', 'create')
      : name + btn('创建房间', 'create', 'pri') + '<div class="or"></div>' + code + btn('加入房间', 'join');
    return '<div class="screen home"><main class="main" data-k="home">' + hero +
      '<div class="panel stack">' + body + '</div></main>' + ground + '</div>';
  }

  function claimScreen() {
    var c = ui.claim, list = c.claim || [];
    if (c.wait) {
      return '<div class="screen home"><main class="main" data-k="claimwait">' +
        '<div class="logo"><h1>' + c.wait.seat + ' 号</h1><p>等房主同意…</p></div>' +
        '<p class="hint center">房主的手机上会出现你的申请，当面跟他说一声。</p>' +
        '<div class="stack" style="margin-top:20px">' + btn('取消', 'claim-cancel') + '</div></main><div class="ground"></div></div>';
    }
    var body = list.length
      ? '<p class="hint" style="margin-bottom:12px">点你原来的座位回到游戏。</p>' +
        '<div class="stack">' + list.map(function (s) {
          return btn(s.seat + ' 号　' + esc(s.name), 'claim', '', false, ' data-seat="' + s.seat + '"');
        }).join('') + '</div>'
      : '<p class="hint center">这一局已经开始，等结束再进来。</p>';
    return '<div class="screen home"><main class="main" data-k="claim">' +
      '<div class="logo"><h1>房间 ' + esc(c.code) + '</h1><p>游戏已经开始了</p></div>' + body +
      '<div class="stack" style="margin-top:20px">' + btn('返回', 'claim-back') + '</div></main><div class="ground"></div></div>';
  }

  // ---------- 大厅：入座

  function lobbyScreen() {
    var me = V.you, n = V.n;
    var taken = V.seats.filter(function (s) { return s.taken; }).length;
    var off = V.seats.filter(function (s) { return s.taken && !s.online; }).length;
    var main =
      '<div class="card lobbyhd"><button class="qrbtn" data-act="qr" aria-label="放大二维码"><img class="qr" src="' + qrSrc() + '" alt="进房二维码"></button>' +
      '<button class="txt" data-act="qr"><div class="digits">' + V.code + '</div><div class="hint">' + esc(boardName()) + '</div></button>' +
      btn(me.host ? '改板子' : '规则', me.host ? 'config' : 'menu', 'sm') +
      (V.err ? '<div class="warn-t">' + esc(V.err) + '</div>' : '') + '</div>' +
      grid(function (s) {
        if (!s.taken) return tile(s, { act: 'sit' });
        if (s.seat === me.seat) return tile(s, { act: 'stand' });
        return tile(s, me.host ? { act: 'kick' } : {});
      }, '<div class="big">' + taken + '<small>/' + n + '</small></div><div class="sm">' +
        (taken < n ? (me.seat ? '等人入座' : '点空位入座') : '人齐了') + '</div>');
    var bar;
    if (me.host) {
      var why = V.err ? '板子不能开局' : taken < n ? '还差 ' + (n - taken) + ' 人' : off ? '有人掉线' : '';
      bar = row(btn('试音', 'test'), btn(why || '发牌', 'deal', 'pri', !!why));
    } else {
      bar = wait(me.seat ? '等房主发牌' : '点空位入座');
    }
    return frame({ title: '入座', main: main, bar: bar, cls: 'lobby' });
  }

  // ---------- 发牌：看身份

  // 每个座位一枚小圆牌：看完身份的打勾，没看完的是虚线圈
  function readyStrip() {
    var prog = progress(), n = V.seats.length;
    var left = V.seats.filter(function (s) { return prog.m[s.seat] !== 'ok'; }).map(function (s) { return s.seat; });
    return '<div class="progress">已就绪 ' + (n - left.length) + ' / ' + n + '</div>' +
      '<div class="ready">' + V.seats.map(function (s) {
        return '<span class="' + prog.m[s.seat] + '"><b>' + s.seat + '</b></span>';
      }).join('') + '</div>';
  }

  function dealScreen() {
    var d = V.deal, n = V.seats.length, main, bar;
    function hostBar() {
      var all = d.count >= n;
      return btn(all ? '天黑请闭眼' : '还有 ' + (n - d.count) + ' 人没看完', 'start-night', 'pri', !all) +
        (all ? '' : '<button class="link" data-act="force-night">直接开始</button>');
    }
    if (!V.me) {
      // 没有座位的人（比如房主只拿一台手机当播报器）：没有身份可看，但房主照样要能宣布天黑
      main = '<div class="sleep"><h1>本局旁观</h1></div>' + readyStrip();
      bar = V.you.host ? hostBar() : '';
    } else {
      main = '<button class="idcard" data-hold="1"><span class="art"></span><div class="big">按住看身份</div></button>' +
        readyStrip();
      if (!d.seen) {
        bar = btn(ui.peeked ? '我记住了' : '先看身份', 'seen', 'pri', !ui.peeked);
      } else if (V.you.host) {
        bar = hostBar();
      } else {
        bar = wait('等其他人看完');
      }
    }
    return frame({ title: '看身份', main: main, bar: bar });
  }

  // ---------- 夜晚

  function nightScreen() {
    var p = V.night.prompt, me = V.you.seat, title = '第 ' + V.night_no + ' 夜', main, bar = '';
    if (!p) {
      main = '<div class="sleep"><div class="moon"></div><h1>天黑请闭眼</h1>' +
        (V.me && !V.me.alive ? '<p>你已出局</p>' : '') +
        (V.you.host ? '<div class="hostnote">本机负责播报，请保持亮屏</div>' : '') + '</div>';
      return frame({ title: title, main: main, cls: 'night sleeping', peek: true, key: 'sleep' });
    }
    var red = p.tone === 'red';

    if (p.ui === 'info') {
      main = ask(esc(p.title)) + '<div class="card infoc">' +
        p.lines.map(function (l) { return '<p>' + esc(l) + '</p>'; }).join('') + '</div>';
      bar = btn(esc(p.ok), 'night-ok', 'pri');
    }

    if (p.ui === 'result') {
      var rid = roleIdByName(p.big);
      var pic = rid ? medal(rid) : p.tone === 'bad' ? art('emblem_wolf', 'emblem') : p.tone === 'good' ? art('emblem_good', 'emblem') : '';
      main = '<div class="result ' + (p.tone || 'plain') + '"><div class="lbl">' + esc(p.title) + '</div>' + pic + '<div class="big">' + esc(p.big) + '</div>' +
        (p.lines || []).map(function (l) { return '<p>' + esc(l) + '</p>'; }).join('') + '</div>';
      bar = btn(esc(p.ok), 'night-ok', 'pri');
    }

    if (p.ui === 'pick') {
      var picks = ui.picks.filter(function (s) { return has(p.targets, s); });
      var ready = picks.length === p.count;
      var label = ready ? esc(p.verb) + ' ' + picks.join(' 号和 ') + ' 号' : (p.count === 2 ? '选两名玩家' : '先选一名玩家');
      main = ask(esc(p.title), esc(p.hint)) + pickGrid(p.targets, red, p.marks);
      var go = btn(label, 'night-go', red ? 'red' : 'pri', !ready);
      bar = p.skip ? row(btn(esc(p.skip), 'night-skip'), go) : go;
    }

    if (p.ui === 'wolf') {
      var mine = p.picks[me];
      var extra = '';
      if (p.double) {
        extra = '<div class="card opt"><div class="txt"><div class="lbl">双刀（整局一次）</div><div class="t">' +
          (ui.mode === 'extra' ? '点一名玩家作为第二刀' : p.extra ? '第二刀：<em>' + p.extra + ' 号</em>' : '今晚不用') +
          '</div></div>' +
          btn(ui.mode === 'extra' ? '取消' : p.extra ? '撤回' : '选第二刀', 'wolf-extra', 'sm') + '</div>';
      }
      var solo = p.wolves.length === 1;
      main = ask('狼人，选今晚的目标', solo ? '' : '全体选同一人后确认。') +
        extra +
        grid(function (s) {
          var who = p.wolves.filter(function (w) { return p.picks[w] === s.seat; });
          var most = compact() ? 2 : 4;                    // 一排最多这么多个，多的写成「+N」（10 人以上号码牌小，只放两个）
          var fit = p.extra === s.seat ? most - 1 : most;  // 机械狼第二刀的那个人还要挂一个「双」，一共也不超过 most 个
          if (who.length > fit) who = who.slice(0, fit - 1).concat(['+' + (who.length - fit + 1)]);
          if (p.extra === s.seat) who = who.concat(['双']);
          var mate = has(p.wolves, s.seat) && s.seat !== me;
          var r = p.roles[s.seat];
          var can = ui.mode === 'extra' ? s.alive : has(p.targets, s.seat);
          return tile(s, {
            act: 'wolf-pick', dis: !can,
            sel: ui.mode !== 'extra' && mine === s.seat,
            cls: (has(p.wolves, s.seat) ? 'mate ' : '') + 'kill',
            tag: mate ? (r && r !== 'wolf' ? role(r).name : '同伴') : '',
            // 每个活着的人都按这一排记号排满的样子留地方：队友陆续选同一个人时座位不挪。
            // 机械狼和队友一起拿刀时把「双」也算进去；他一个人拿刀时「双」只会在他自己点了以后出现，不另留
            marks: who, reserve: s.alive ? Math.min(p.wolves.length + (p.double && p.wolves.length > 1 ? 1 : 0), most) : 0
          });
        });
      var lab = p.agreed === null ? (solo ? '先选一名玩家' : '等全体选同一人') :
        p.agreed === 0 ? '确认空刀' : '确认击杀 ' + p.agreed + ' 号';
      bar = row(btn(mine === 0 ? '已选空刀' : '空刀', 'wolf-none'), btn(lab, 'wolf-ok', 'red', p.agreed === null));
    }

    if (p.ui === 'witch') {
      if (ui.mode === 'poison') {
        main = ask('选一名玩家下毒') + pickGrid(p.targets, true);
        bar = row(btn('返回', 'witch-back'), btn(ui.picks.length ? '确认毒 ' + ui.picks[0] + ' 号' : '先选一名玩家', 'witch-poison-ok', 'red', !ui.picks.length));
      } else {
        var a;
        if (!p.antidote) {
          a = '<div class="card opt gone">' + art('potion_save', 'potion') + '<div class="txt"><div class="t">解药已用掉</div></div></div>';
        } else if (!p.victim) {
          a = '<div class="card opt gone">' + art('potion_save', 'potion') + '<div class="txt"><div class="t">今晚没有人倒牌</div></div></div>';
        } else {
          a = '<div class="card opt">' + art('potion_save', 'potion') + '<div class="txt"><div class="t"><em>' + p.victim + ' 号' + (p.victim === me ? '（你）' : '') + '</em> 倒牌</div>' +
            (p.can_save ? '' : '<div class="hint">不能自救</div>') + '</div>' +
            (p.can_save ? btn('救人', 'witch-save', 'sm pri') : '') + '</div>';
        }
        var b = p.poison
          ? '<div class="card opt">' + art('potion_poison', 'potion') + '<div class="txt"><div class="t">毒药</div></div>' + btn('下毒', 'witch-poison', 'sm red') + '</div>'
          : '<div class="card opt gone">' + art('potion_poison', 'potion') + '<div class="txt"><div class="t">毒药已用掉</div></div></div>';
        main = ask('女巫，是否用药', '一晚只能用一瓶。') + a + b;
        bar = btn('不用药', 'witch-none');
      }
    }
    return frame({ title: title, main: main, bar: bar, cls: 'night', key: p.type + p.ui + (ui.mode || '') });
  }

  // ---------- 白天

  function votesHtml(res) {
    var by = {}, abst = [];
    Object.keys(res.ballots).forEach(function (voter) {
      var t = res.ballots[voter];
      if (t) (by[t] = by[t] || []).push(+voter); else abst.push(+voter);
    });
    var most = Math.max.apply(null, [1].concat(Object.keys(by).map(function (t) { return res.counts[t]; })));
    var rows = Object.keys(by).map(Number).sort(function (a, b) { return res.counts[b] - res.counts[a] || a - b; })
      .map(function (t) {
        var who = by[t].sort(function (a, b) { return a - b; }).map(function (x) {
          return x + (res.sheriff && x === res.sheriff ? '（警长 1.5 票）' : '');
        }).join('、');
        return '<div class="vr' + (has(res.top, t) ? ' top' : '') + '"><i class="vbar" style="width:' +
          Math.round(res.counts[t] / most * 100) + '%"></i><b>' + t + ' 号</b><span>' + res.counts[t] +
          ' 票 ← ' + who + '</span></div>';
      }).join('');
    if (abst.length) rows += '<div class="vr"><b>弃票</b><span>' + abst.sort(function (a, b) { return a - b; }).join('、') + '</span></div>';
    var ttl = (res.kind === 'elect' ? '警长竞选' : '放逐') + (res.round === 2 ? ' PK 投票' : '投票');
    return '<div class="card votes"><div class="vt">' + ttl + '</div>' + rows + '</div>';
  }

  // 这一局所有的投票，按天分组，最新的在上面
  function votesLogHtml() {
    var by = {}, days = [];
    (V.votes || []).forEach(function (r) {
      if (!by[r.day]) { by[r.day] = []; days.push(r.day); }
      by[r.day].push(r);
    });
    var html = days.reverse().map(function (n) {
      return '<div class="sec-t">第 ' + n + ' 天</div>' + by[n].map(votesHtml).join('');
    }).join('');
    return '<h2>投票记录</h2>' + (html || '<p class="hint">还没有投过票</p>') + '<div style="height:12px"></div>' + btn('关闭', 'close', 'pri');
  }

  function dayScreen() {
    var d = V.day, me = V.you, host = me.host, e = d.elect, head = '', bar = '', pick = null;
    var names = { wait: '播报中', settle: '出局确认', discuss: '发言', vote: '投票', pk: 'PK 发言', dusk: '天黑前',
      e_signup: '警长竞选', e_speech: '竞选发言', e_withdraw: '退水', e_vote: '警长投票', e_pk: '警长 PK' };

    if (d.stage === 'wait') head = stage('请听播报');

    // ---- 自己要用白天技能：白狼王自爆带人 / 骑士决斗
    if (ui.mode === 'ww' || ui.mode === 'duel') {
      var alive = V.seats.filter(function (s) { return s.alive && s.seat !== me.seat; }).map(function (s) { return s.seat; });
      var t0 = ui.picks[0];
      if (ui.mode === 'ww') {
        head = stage('白狼王自爆', '<p>可以带走一名玩家。</p>');
        bar = row(btn('取消', 'mode-cancel'), btn(t0 ? '自爆并带走 ' + t0 + ' 号' : '不带人，直接自爆', 'ww-ok', 'red'));
      } else {
        head = stage('骑士决斗', '<p>对方是狼人则他出局，否则你出局。</p>');
        bar = row(btn('取消', 'mode-cancel'), btn(t0 ? '和 ' + t0 + ' 号决斗' : '先选一名玩家', 'duel-ok', 'red', !t0));
      }
      return frame({ title: '第 ' + d.no + ' 天', main: head + pickGrid(alive, true), bar: bar, key: 'daymode' });
    }

    // ---- 警长竞选
    if (d.stage === 'e_signup') {
      if (e.mine === 'signup') {
        head = stage('你要上警吗？');
        bar = row(btn('不上警', 'elect-run', '', false, ' data-v="0"'), btn('上警', 'elect-run', 'pri', false, ' data-v="1"'));
      } else {
        head = stage('警长竞选');
        bar = host ? btn('不等了', 'elect-close') : wait('等所有人选完');
      }
    }
    if (d.stage === 'e_speech' || d.stage === 'e_pk') {
      var pk = d.stage === 'e_pk';
      head = stage(pk ? '警长平票 PK' : '竞选发言',
        '<p>发言顺序：<b>' + seq(e.order) + '</b></p>');
      bar = host ? btn(pk ? '开始 PK 投票' : '进入退水环节', 'elect-next', 'pri') : wait('发言中');
    }
    if (d.stage === 'e_withdraw') {
      if (e.mine === 'withdraw') {
        head = stage('你要退水吗？');
        bar = row(btn('退水', 'elect-wd', '', false, ' data-v="1"'), btn('留在警上', 'elect-wd', 'pri', false, ' data-v="0"'));
      } else {
        head = stage('退水环节');
        bar = host ? btn('不等了', 'elect-close') : wait('等警上玩家选完');
      }
    }
    if (d.stage === 'e_vote') {
      var ev = e.vote;
      if (e.mine === 'vote') {
        head = stage(ev.round === 2 ? 'PK：选谁当警长？' : '选谁当警长？');
        pick = function (s) { return { act: 'pick', dis: !has(ev.cands, s.seat), sel: has(ui.picks, s.seat) }; };
        bar = row(btn('弃票', 'elect-vote-none'), btn(ui.picks.length ? '投给 ' + ui.picks[0] + ' 号' : '先选一名玩家', 'elect-vote-ok', 'pri', !ui.picks.length));
      } else {
        head = stage(ev.round === 2 ? '警长 PK 投票' : '警长投票');
        bar = host ? btn('结束投票', 'elect-close') : wait('投票中');
      }
    }

    // ---- 出局确认
    if (d.stage === 'settle') {
      var st = d.settle, mine = st.mine;
      if (mine && mine.can_shoot && ui.shot === null) {
        head = stage('你出局了，可以带走一人');
        pick = function (s) { return { act: 'pick', dis: !has(st.targets, s.seat), sel: has(ui.picks, s.seat), cls: 'kill' }; };
        bar = row(btn('不发动', 'shot-none'), btn(ui.picks.length ? '带走 ' + ui.picks[0] + ' 号' : '先选一名玩家', 'shot-ok', 'red', !ui.picks.length));
      } else if (mine && mine.badge) {
        head = stage('警徽交给谁？');
        pick = function (s) { return { act: 'pick', dis: !has(st.targets, s.seat) || s.seat === ui.shot, sel: has(ui.picks, s.seat) }; };
        bar = row(btn('撕掉警徽', 'badge-tear'), btn(ui.picks.length ? '移交给 ' + ui.picks[0] + ' 号' : '先选一名玩家', 'badge-ok', 'pri', !ui.picks.length));
      } else if (mine) {
        var gun = V.me && (V.me.role === 'hunter' || V.me.role === 'wolfking');
        head = stage('你出局了', gun ? '<p>这次不能发动技能。</p>' : '');
        bar = btn('确认', 'settle-ok', 'pri');
      } else {
        head = stage('等出局玩家确认');
        if (host) bar = btn('不等了', 'settle-close');
      }
    }

    // ---- 发言 / 天黑前
    if (d.stage === 'discuss' || d.stage === 'dusk') {
      var lw = d.last_words.length ? '<p><b>' + nums(d.last_words) + '</b> 发表遗言</p>' : '';
      if (d.stage === 'dusk') {
        head = stage('今天结束了', lw);
        bar = host ? btn('天黑请闭眼', 'start-night', 'pri') : wait('等房主宣布天黑');
      } else if (d.order && d.order.mine) {
        head = stage('警长，选发言顺序', lw) +
          '<div class="stack" style="margin-bottom:14px">' + d.order.opts.map(function (o, i) {
            return btn(seq(ring(o.start, o.dir)), 'order', '', false, ' data-i="' + i + '"');
          }).join('') + '</div>';
        bar = host ? btn('开始投票', 'start-vote', 'pri') : wait('发言中');
      } else {
        var sp = d.speak;
        head = stage('发言', lw +
          (d.order ? '<p>等警长选发言顺序</p>' : '') +
          (sp ? '<p>发言顺序：<b>' + seq(ring(sp.start, sp.dir)) + '</b></p>' : ''));
        bar = host ? btn('开始投票', 'start-vote', 'pri') : wait('发言中');
      }
    }

    if (d.stage === 'pk') {
      head = stage('平票 PK', '<p><b>' + nums(d.pk) + '</b> 发言</p>');
      bar = host ? btn('开始 PK 投票', 'start-vote', 'pri') : wait('发言中');
    }

    if (d.stage === 'vote') {
      var v = d.vote;
      if (v.can) {
        head = stage(v.round === 2 ? 'PK：放逐谁？' : '放逐谁？');
        pick = function (s) { return { act: 'pick', dis: !has(v.cands, s.seat), sel: has(ui.picks, s.seat), cls: 'kill' }; };
        bar = row(btn('弃票', 'vote-none'), btn(ui.picks.length ? '投给 ' + ui.picks[0] + ' 号' : '先选一名玩家', 'vote-ok', 'red', !ui.picks.length));
      } else {
        head = stage('投票中');
        bar = host ? btn('结束投票', 'end-vote') : wait('投票中');
      }
    }

    var all = ((e && e.results) || []).concat(d.results);
    var res = all.length ? votesHtml(all[all.length - 1]) : '';
    var feed = '<div class="card feed">' + d.feed.map(function (t) { return '<p>' + esc(t) + '</p>'; }).join('') + '</div>';
    var inElection = e && d.stage.indexOf('e_') === 0;
    // 重要的东西不用往下滑：最新一条消息紧跟在标题下面；刚投完票时，票型排在座位前面
    var latest = d.feed.length ? '<div class="latest">' + esc(d.feed[d.feed.length - 1]) + '</div>' : '';
    var resFirst = !pick && res && has(['wait', 'settle', 'e_pk', 'pk', 'dusk'], d.stage);
    var prog = progress();
    var main = head + progressLine(prog) + latest + (resFirst ? res : '') + grid(function (s) {
      var o = pick ? pick(s) : {};
      if (inElection && !o.tag) o.tag = has(e.cands, s.seat) ? '警上' : has(e.withdrawn, s.seat) ? '已退水' : '';
      // 竞选中还在争警徽的人（投票时是这一轮的候选人，PK 时是 PK 的人）：号码标红
      if (inElection && has(d.stage === 'e_vote' && e.vote ? e.vote.cands : d.stage === 'e_pk' ? e.pk : e.cands, s.seat)) {
        o.cls = (o.cls ? o.cls + ' ' : '') + 'cand';
      }
      return tile(s, withProgress(o, prog, s.seat));
    }, clockOn() ? clockHtml() : '') + (resFirst ? '' : res) + (d.feed.length > 1 ? '<div class="sec-t">今天</div>' + feed : '');
    return frame({ title: '第 ' + d.no + ' 天 · ' + (names[d.stage] || ''), main: main, bar: bar, peek: true, key: 'day' + d.stage });
  }

  // ---------- 结束

  function overScreen() {
    var o = V.over, w = o.winner;
    var ttl = { good: '好人获胜', wolf: '狼人获胜', third: '情侣获胜' }[w];
    var mine = V.me ? o.camps[V.you.seat] : null;
    var emb = w === 'wolf' ? art('emblem_wolf', 'emblem') : w === 'good' ? art('emblem_good', 'emblem') : '';
    var main = '<div class="verdict ' + w + '"><h1>' + emb + ttl + '</h1>' +
      '<p>' + (V.me ? '你是' + role(V.me.role).name + '，' + (mine === w ? '赢了' : '输了') : '') + '</p></div>' +
      grid(function (s) {
        var c = o.causes[s.seat], love = has(o.lovers, s.seat), mixed = s.shown === 'mixed';
        return tile(s, {
          cls: s.shown && (role(s.shown).team === 'wolf' || (mixed && o.camps[s.seat] === 'wolf')) ? 'wolfrole' : '',
          tag: role(s.shown).name + (mixed && o.model && !love ? '·跟' + o.model + '号' : '') +
            (love ? '·情侣' : '') + (c && !compact() ? '<br>' + esc(c) : '')
        });
      }) +
      '<div class="sec-t">复盘</div><div class="card log">' + o.log.map(function (t) { return '<p>' + esc(t) + '</p>'; }).join('') + '</div>';
    var bar = V.you.host ? btn('再来一局', 'again', 'pri') : wait('等房主开下一局');
    return frame({ title: '结束', main: main, bar: bar });
  }

  // ---------- 按住看身份

  function paintPeek() {
    var html = '';
    if (ui.peek && V && V.me) {
      var me = V.me, r = role(me.role), notes = [];
      if (me.mates) {
        notes.push(me.mates.length ? '你的同伴：' + me.mates.map(function (m) {
          return '<b>' + m.seat + '号</b>' + (m.role !== 'wolf' ? '（' + role(m.role).name + '）' : '');
        }).join('、') : '你没有同伴');
      }
      (me.notes || []).forEach(function (t) { notes.push(esc(t)); });
      html = '<div class="pk ' + r.team + '">' + medal(me.role) + '<div class="who">' + V.you.seat + ' 号</div>' +
        '<div class="role">' + r.name + '</div><div class="team">' + (me.role === 'mixed' ? '阵营跟随榜样' : r.team === 'wolf' ? '狼人阵营' : '好人阵营') + '</div>' +
        '<div class="desc">' + esc(r.desc) + '</div>' +
        (notes.length ? '<div class="notes">' + notes.join('<br>') + '</div>' : '') + '</div>';
    }
    if (html !== lastPeek) { peekEl.innerHTML = html; lastPeek = html; }
    peekEl.hidden = !html;
  }

  // ---------- 底部弹层

  function paintSheet() {
    var s = ui.sheet, html = '';
    if (s && (V || s.type === 'confirm')) {
      var body = '';
      if (s.type === 'qr') {
        body = '<h2>房间 ' + V.code + '</h2><img class="qrbig" src="' + qrSrc() + '" alt="进房二维码">' +
          '<div class="url">' + esc(joinUrl()) + '</div>' + btn('关闭', 'close');
      } else if (s.type === 'confirm') {
        body = '<h2>' + s.title + '</h2><div class="body">' + (s.text || '') + '</div>' +
          (s.run ? '<div class="bar" style="padding:0;background:none">' + row(btn('取消', 'close'), btn(s.ok, 'confirm-ok', s.danger ? 'red' : 'pri')) + '</div>'
            : btn('知道了', 'close', 'pri'));
      } else if (s.type === 'menu') {
        body = menuHtml();
      } else if (s.type === 'config') {
        body = configHtml();
      } else if (s.type === 'votes') {
        body = votesLogHtml();
      }
      html = '<div class="mask" data-act="close"></div><div class="box">' + body + '</div>';
    }
    if (html !== lastSheet) {
      var box = sheetEl.querySelector('.box'), top = box ? box.scrollTop : 0;
      var same = s && s.type === sheetEl.getAttribute('data-t');
      sheetEl.innerHTML = html;
      lastSheet = html;
      sheetEl.setAttribute('data-t', s ? s.type : '');
      var box2 = sheetEl.querySelector('.box');
      if (box2 && same) box2.scrollTop = top;    // 调板子时不要每点一下就跳回顶部
      else if (box2 && s && s.type === 'config' && ui.cfgTop) box2.scrollTop = ui.cfgTop;
      if (s && s.type === 'config') ui.cfgTop = 0;
    }
    sheetEl.hidden = !html;
  }

  function nightOrderText() {
    var roles = V.config.roles;
    var steps = ['mixed', 'cupid', 'nightmare', 'magician', 'dreamer', 'guard', 'mech', 'wolf', 'beauty', 'gargoyle',
      'witch', 'seer', 'psychic', 'gravekeeper', 'witcher'];
    return steps.filter(function (r) { return r === 'wolf' || roles[r]; })
      .map(function (r) { return r === 'wolf' ? '狼人' : role(r).name; }).join(' → ');
  }

  function menuHtml() {
    var items = '', host = V.you.host, ph = V.phase, d = V.day;
    items += '<div class="body"><b>' + V.seats.length + ' 人局</b>　' + boardText(V.config.roles) + '<br>' + rulesText() +
      '<br>夜晚顺序：' + nightOrderText() + '</div>';
    if (ph === 'day' && V.me && V.me.alive) {
      if (has(['discuss', 'pk', 'e_speech', 'e_withdraw', 'e_pk'], d.stage)) items += btn('自爆（狼人）', 'boom');
      if (d.stage === 'discuss') items += btn('决斗（骑士）', 'duel');
    }
    if (V.votes && V.votes.length) items += btn('投票记录', 'votes');
    items += btn(FX.bgm.muted ? '打开背景音乐' : '关闭背景音乐', 'snd');
    if (host && ph === 'lobby') items += btn('试音', 'test');
    if (host && ph === 'night' && V.skip_key) items += btn('跳过当前环节', 'skip');
    if (host && ph !== 'lobby') items += btn('结束本局', 'abort');
    items += btn('离开房间', 'leave');
    items += btn('关闭', 'close', 'pri');
    return '<h2>菜单</h2><div class="menu stack">' + items + '</div>';
  }

  function configHtml() {
    var c = V.config, roles = c.roles, ids = order();
    var cur = JSON.stringify(ids.map(function (r) { return roles[r] || 0; }));
    var chips = info.presets.map(function (p, i) {
      var same = JSON.stringify(ids.map(function (r) { return p.roles[r] || 0; })) === cur;
      return '<button class="chip' + (same ? ' on' : '') + '" data-act="preset" data-i="' + i + '">' + esc(p.name) + '</button>';
    }).join('');
    function group(title, pred) {
      var list = info.roles.filter(pred);
      var count = list.reduce(function (a, r) { return a + (roles[r.id] || 0); }, 0);
      return '<div class="grp">' + title + '<span>' + count + ' 人</span></div>' + list.map(function (r) {
        var v = roles[r.id] || 0, multi = r.id === 'wolf' || r.id === 'villager';
        return '<div class="step' + (v ? ' on' : '') + '"><button class="nm" data-act="role-info" data-r="' + r.id + '">' + av(r.id) + '<span>' + r.name + '</span></button>' +
          '<div class="ctl"><button data-act="step" data-r="' + r.id + '" data-d="-1"' + (v <= 0 ? ' disabled' : '') + '>−</button><b>' + v + '</b>' +
          '<button data-act="step" data-r="' + r.id + '" data-d="1"' + ((!multi && v >= 1) || V.n >= 18 ? ' disabled' : '') + '>+</button></div></div>';
      }).join('');
    }
    function seg(key, opts) {
      return '<div class="seg">' + opts.map(function (o) {
        return '<button class="' + (String(c[key]) === o[0] ? 'on' : '') + '" data-act="opt" data-k="' + key + '" data-v="' + o[0] + '">' + o[1] + '</button>';
      }).join('') + '</div>';
    }
    return '<h2>板子 · ' + V.n + ' 人</h2>' +
      (V.err ? '<div class="warn-t" style="margin-bottom:10px">' + esc(V.err) + '</div>' : '<div class="hint" style="margin-bottom:10px">' + boardText(roles) + '</div>') +
      '<div class="seg-t">常规板子</div><div class="chips">' + chips + '</div>' +
      '<div class="seg-t">自定义（点身份看技能）</div>' +
      group('狼人阵营', function (r) { return r.team === 'wolf'; }) +
      group('平民', function (r) { return r.kind === 'villager'; }) +
      group('神职', function (r) { return r.kind === 'god'; }) +
      group('其他', function (r) { return r.team !== 'wolf' && r.kind !== 'villager' && r.kind !== 'god'; }) +
      '<div class="seg-t">警长竞选</div>' + seg('sheriff', [['true', '有'], ['false', '没有']]) +
      '<div class="seg-t">女巫自救</div>' + seg('witch_self_save', [['first', '仅首夜'], ['never', '不可以'], ['always', '可以']]) +
      '<div class="seg-t">狼人获胜条件</div>' + seg('win', [['side', '屠边'], ['all', '屠城']]) +
      '<div class="seg-t">每人发言时间</div>' + seg('speech', [['60', '1 分'], ['90', '1 分半'], ['120', '2 分'], ['180', '3 分'], ['0', '不限']]) +
      (c.sheriff && +c.speech !== 0 ? '<div class="seg-t">警长发言</div>' + seg('sheriff_extra', [['30', '多 30 秒'], ['60', '多 1 分'], ['0', '一样长']]) : '') +
      '<div style="height:16px"></div>' + btn('完成', 'close', 'pri');
  }

  function confirm(o) { ui.sheet = { type: 'confirm', title: o.title, text: o.text, ok: o.ok || '确定', danger: o.danger, run: o.run, valid: o.valid }; paint(); }
  // 只是给人看一段说明；关掉以后回到原来的弹层
  function note(title, text) {
    var box = sheetEl.querySelector('.box');
    ui.cfgTop = box ? box.scrollTop : 0;
    ui.sheet = { type: 'confirm', title: title, text: text, back: ui.sheet };
    paint();
  }

  // ------------------------------------------------------------ 点击处理

  function settle(target, badge) {
    var data = { target: target || 0 };
    if (badge !== undefined) data.badge = badge;
    return act('settle', data);
  }

  function onAct(a, ds) {
    var seat = +ds.seat || 0, d = V && V.day, p = V && V.night && V.night.prompt, t = ui.picks[0];
    switch (a) {
      // 首页
      case 'create': return doCreate();
      case 'join': return doJoin();
      case 'claim': return doClaim(seat);
      case 'claim-back': clearTimeout(claimT); ui.claim = null; return paint();
      case 'claim-cancel': return cancelClaim();
      case 'claim-no': return act('claim_no', { rid: ds.rid });
      case 'claim-ok':
        var rid = ds.rid, owner = seatOf(+ds.n).name;
        return confirm({ title: '让新手机接管 ' + ds.n + ' 号' + (owner ? '（' + esc(owner) + '）' : '') + '？',
          text: '先当面确认是这个座位的本人。原来那台手机会被踢出。', ok: '同意',
          run: function () { act('claim_ok', { rid: rid }); } });

      // 通用
      case 'unlock': return;                     // 全局点击已经处理了解锁
      case 'votes': ui.sheet = { type: 'votes' }; return paint();
      case 'snd': FX.bgm.toggle(); lastHtml = ''; lastSheet = ''; return paint();
      case 'close': ui.sheet = (ui.sheet && ui.sheet.back) || null; return paint();
      case 'qr': ui.sheet = { type: 'qr' }; return paint();
      case 'menu': ui.sheet = { type: 'menu' }; return paint();
      case 'confirm-ok': var run = ui.sheet && ui.sheet.run; ui.sheet = null; paint(); return run && run();
      case 'pick':
        var max = p && p.ui === 'pick' ? p.count : 1;
        if (has(ui.picks, seat)) ui.picks = ui.picks.filter(function (x) { return x !== seat; });
        else if (max === 1) ui.picks = [seat];
        else if (ui.picks.length < max) ui.picks = ui.picks.concat([seat]);
        else ui.picks = [ui.picks[1], seat];
        return paint();
      case 'mode-cancel': ui.mode = null; ui.picks = []; return paint();
      case 'take-host': return act('take_host');
      case 'leave':
        return confirm({ title: '离开房间？', text: '游戏进行中离开，其他人会卡住。', ok: '离开', danger: true, run: function () {
          if (V && V.phase === 'lobby') act('stand', {}, true);
          leave();
        } });

      // 大厅
      case 'sit': return act('sit', { seat: seat });
      case 'stand': return confirm({ title: '离开 ' + seat + ' 号座位？', ok: '离座', run: function () { act('stand'); } });
      case 'kick':
        var who = seatOf(seat).name, sat = seatOf(seat).sat;   // 确认框打开以后座位上换了人，就不请了（服务器会核对）
        return confirm({ title: '请 ' + seat + ' 号 ' + esc(who) + ' 离座？', text: '他可以重新选座位。', ok: '请离', run: function () { act('kick', { seat: seat, name: who, sat: sat }); } });
      case 'config': ui.sheet = { type: 'config' }; return paint();
      case 'preset': return act('config', { roles: info.presets[+ds.i].roles });
      case 'step':
        var roles = JSON.parse(JSON.stringify(V.config.roles));
        roles[ds.r] = Math.max(0, (roles[ds.r] || 0) + (+ds.d));
        return act('config', { roles: roles });
      case 'opt':
        var o = {};
        o[ds.k] = ds.k === 'sheriff' ? ds.v === 'true' : ds.v;
        return act('config', o);
      case 'timer-sh': return act('timer', { op: 'sheriff' });
      case 'timer':
        if (clk.held) { clk.held = false; return; }          // 长按重置后松手的那一下
        return act('timer', { op: clk.on && !clk.paused && clockMs() > 0 ? 'pause' : 'go' });
      case 'role-info': return note(role(ds.r).name, medal(ds.r) + esc(role(ds.r).desc));
      case 'test': ui.sheet = null; paint(); return act('test');
      case 'deal': return act('deal');

      // 发牌
      case 'seen': return act('seen');
      case 'start-night': return act('start_night');
      case 'force-night':
        return confirm({ title: '不等了，直接天黑？', text: '还有人没确认看过身份。', ok: '直接开始', run: function () { act('start_night', { force: true }); } });

      // 夜晚
      case 'night-ok': return act('night', { ok: true });
      case 'night-go': return ui.picks.length === p.count && act('night', { targets: ui.picks });
      case 'night-skip': return confirm({ title: esc(p.skip) + '？', ok: esc(p.skip), run: function () { act('night', { skip: true }); } });
      case 'wolf-pick':
        if (ui.mode === 'extra') { ui.mode = null; paint(); return act('wolf_extra', { target: seat }); }
        return act('wolf_pick', { target: seat });
      case 'wolf-none': return act('wolf_pick', { target: 0 });
      case 'wolf-ok': return act('wolf_confirm');
      case 'wolf-extra':
        if (ui.mode === 'extra') { ui.mode = null; return paint(); }
        if (p.extra) return act('wolf_extra', { target: 0 });
        ui.mode = 'extra';
        return paint();
      case 'witch-save':
        return confirm({ title: '用解药救 ' + p.victim + ' 号？', text: '解药只有一瓶。', ok: '救他', run: function () { act('witch', { save: true }); } });
      case 'witch-poison': ui.mode = 'poison'; ui.picks = []; return paint();
      case 'witch-back': ui.mode = null; ui.picks = []; return paint();
      case 'witch-poison-ok': return t && act('witch', { poison: t });
      case 'witch-none': return confirm({ title: '今晚不用药？', ok: '不用', run: function () { act('witch', {}); } });
      case 'skip':
        var key = V.skip_key;                    // 只跳过点开时的那个环节；那之后才轮到的角色不受影响
        return confirm({ title: '跳过当前环节？', text: '只在有人睡着了或手机出问题时用。被跳过的角色今晚视为没有行动。', ok: '跳过', danger: true,
          valid: function () { return !!V && V.skip_key === key; }, run: function () { act('skip', key ? { key: key } : {}); } });

      // 警长竞选
      case 'elect-run': return act('elect_run', { run: ds.v === '1' });
      case 'elect-wd': return act('elect_withdraw', { out: ds.v === '1' });
      case 'elect-next': return act('elect_next');
      case 'elect-close':
        return confirm({ title: '不等了？', text: '还没操作的人按默认处理。', ok: '继续', run: function () { act('elect_close'); } });
      case 'elect-vote-ok': return t && act('elect_vote', { target: t });
      case 'elect-vote-none': return confirm({ title: '确定弃票？', ok: '弃票', run: function () { act('elect_vote', { target: 0 }); } });
      case 'order': return act('order', { i: +ds.i });

      // 出局确认
      case 'settle-ok': return settle(0);
      case 'settle-close':
        var them = (d.settle && d.settle.waiting) || [];      // 只处理这几个人；这之后刚轮到的人不受影响
        return confirm({ title: '不等了？', text: '还没确认的人按不发动技能处理，警长的警徽会被撕掉。', ok: '继续',
          valid: function () {                 // 又有新的人要确认（比如猎人带走了另一个猎人）：让房主重新看一眼
            var s = V && V.phase === 'day' && V.day.settle;
            return !!s && s.waiting.every(function (x) { return them.indexOf(x) >= 0; });
          }, run: function () { act('settle_close', { seats: them }); } });
      case 'shot-ok':
        return t && confirm({ title: '带走 ' + t + ' 号？', ok: '开枪', danger: true, run: function () {
          if (d.settle.mine.badge) { ui.shot = t; ui.picks = []; paint(); } else settle(t);
        } });
      case 'shot-none':
        return confirm({ title: '不发动技能？', ok: '不发动', run: function () {
          if (d.settle.mine.badge) { ui.shot = 0; ui.picks = []; paint(); } else settle(0);
        } });
      case 'badge-ok': return t && settle(ui.shot || 0, t);
      case 'badge-tear':
        return confirm({ title: '撕掉警徽？', text: '之后本局没有警长。', ok: '撕掉', danger: true, run: function () { settle(ui.shot || 0, 0); } });

      // 白天
      case 'start-vote': return act('start_vote');
      case 'vote-ok': return t && act('vote', { target: t });
      case 'vote-none': return confirm({ title: '确定弃票？', ok: '弃票', run: function () { act('vote', { target: 0 }); } });
      case 'end-vote':
        return confirm({ title: '现在结束投票？', text: '还没投的人算弃票。', ok: '结束投票', run: function () { act('end_vote'); } });
      case 'boom':
        ui.sheet = null;
        if (V.me && V.me.role === 'whitewolf') { ui.mode = 'ww'; ui.picks = []; return paint(); }
        return confirm({ title: '确定自爆？', text: '你会亮出狼人身份并出局，今天直接进入黑夜。只有狼人能自爆。', ok: '自爆', danger: true, run: function () { act('boom'); } });
      case 'ww-ok':
        return confirm({ title: t ? '自爆并带走 ' + t + ' 号？' : '不带人，直接自爆？', ok: '自爆', danger: true, run: function () {
          act('boom', { target: t || 0 }).then(function () { ui.mode = null; ui.picks = []; paint(); });
        } });
      case 'duel':
        ui.sheet = null;
        if (!V.me || V.me.role !== 'knight') { paint(); return toast('只有骑士可以决斗'); }
        ui.mode = 'duel'; ui.picks = [];
        return paint();
      case 'duel-ok':
        return t && confirm({ title: '和 ' + t + ' 号决斗？', text: '整局只有一次机会。', ok: '决斗', danger: true, run: function () {
          act('duel', { target: t }).then(function () { ui.mode = null; ui.picks = []; paint(); });
        } });

      // 结束
      case 'again': return act('again');
      case 'abort':
        return confirm({ title: '结束本局？', text: '所有人回到大厅，座位保留。', ok: '结束本局', danger: true, run: function () { act('abort'); } });
    }
  }

  // 画面是原地更新的：同一个按钮节点，上一刻是「我记住了」，下一刻可能已经变成「天黑请闭眼」。
  // 手指按下时记住这个按钮当时是什么；抬起时它要是已经变成了别的，这一下就不算数，
  // 免得替用户点到一个他根本没看见的按钮。
  var down = null, downAt = 0;
  function sig(el) {
    var d = el.dataset;
    // 座位牌上的字（名字、「掉线」之类）会随别人的状态变，不算「变成了别的」；其它按钮连文字一起比
    // 计时钟上的数字每 100 毫秒都在变，也不算
    return Object.keys(d).sort().map(function (k) { return k + '=' + d[k]; }).join('&') + '|' + (d.seat || d.act === 'timer' ? '' : el.textContent);
  }
  function onDown(e) {
    // 手机上手指抬起以后，浏览器会补发一个 mousedown，紧接着就是 click。这个 mousedown 发生在画面更新之后，
    // 不能拿它覆盖手指按下那一刻的记录，否则防误触形同虚设
    if (e.type === 'mousedown' && (window.PointerEvent || Date.now() - downAt < 2000)) return;
    downAt = Date.now();
    var el = e.target.closest ? e.target.closest('[data-act], [data-hold]') : null;   // 「按住看身份」松手时也可能变成别的按钮
    down = el ? { el: el, sig: sig(el) } : null;
    tr(e.type + '>' + (el ? (el.dataset.act || 'hold') : (e.target && e.target.nodeName)));
  }
  ['pointerdown', 'touchstart', 'mousedown'].forEach(function (t) { document.addEventListener(t, onDown, true); });

  document.addEventListener('click', function (e) {
    tr('click>' + (e.target && e.target.closest && e.target.closest('[data-act]') ? e.target.closest('[data-act]').dataset.act : (e.target && e.target.nodeName)));
    Speaker.unlock();
    Speaker.nudge();
    FX.bgm.unlock();
    keepAwake();
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    var was = down;
    down = null;
    if (!el || el.disabled) return;
    // 按下以后，这个按钮变成了别的，或者按下的那个按钮被换掉、手指下面换成了别的按钮：这一下不算。
    // 被整块重画、但手指下面还是一模一样的按钮（比如改板子时连点「+」）照样算数
    if (was && (was.el === el || was.el.isConnected === false) && was.sig !== sig(el)) { tr('guard'); return; }
    tr('act ' + el.getAttribute('data-act'));
    onAct(el.getAttribute('data-act'), el.dataset);
  });

  document.addEventListener('input', function (e) {
    if (e.target.id === 'in-name') ui.name = e.target.value;
    if (e.target.id === 'in-code') {
      var v = e.target.value.replace(/\D/g, '').slice(0, 4);
      if (v !== e.target.value) e.target.value = v;
      ui.code = v;
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur();
  });

  // 按住看身份：按下显示，松手、手指滑走、切到后台都会立刻藏起来
  document.addEventListener('pointerdown', function (e) {
    var el = e.target.closest ? e.target.closest('[data-hold]') : null;
    if (!el) return;
    ui.peek = true;
    ui.peeked = true;
    paintPeek();
  });
  function unpeek() {
    if (!ui.peek) return;
    ui.peek = false;
    paint();
  }
  ['pointerup', 'pointercancel'].forEach(function (t) { document.addEventListener(t, unpeek); });
  document.addEventListener('pointerdown', clockDown);
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) { document.addEventListener(t, clockUp); });
  window.addEventListener('blur', unpeek);
  // 屏幕变宽变窄（转屏、拖动窗口）：圆桌的高度是按宽度算的，重画一次。
  // 只是高度变了（键盘弹出、地址栏收起）不用管；正在输入时也不动，免得键盘被收起来
  var lastW = window.innerWidth;
  window.addEventListener('resize', function () {
    if (window.innerWidth === lastW) return;
    lastW = window.innerWidth;
    var f = document.activeElement;
    if (!(f && (f.tagName === 'INPUT' || f.tagName === 'TEXTAREA'))) paint();
  });
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return unpeek();
    wakeUp();                                    // 手机从后台回来：连接有一点可疑就立刻重连
  });
  window.addEventListener('pageshow', wakeUp);
  window.addEventListener('online', function () {   // 换了网络（Wi-Fi 和流量之间切换）：旧连接多半已经废了，直接换新的
    if (cred && !polling) connect(); else wakeUp();
  });
  window.addEventListener('focus', wakeUp);

  // 微信安卓版会按系统字号放大网页，这里固定回标准大小
  function fixWeixinFont() {
    try {
      window.WeixinJSBridge.invoke('setFontSizeCallback', { fontSize: 0 });
      window.WeixinJSBridge.on('menu:setfont', function () {
        window.WeixinJSBridge.invoke('setFontSizeCallback', { fontSize: 0 });
      });
    } catch (e) { /* 不在微信里 */ }
  }
  if (window.WeixinJSBridge) fixWeixinFont(); else document.addEventListener('WeixinJSBridgeReady', fixWeixinFont);

  // ------------------------------------------------------------ 启动

  Speaker.init();
  fetch('/api/info').then(function (r) { return r.json(); }).then(function (j) {
    info = j;
    j.roles.forEach(function (r) { ROLE[r.id] = r; new Image().src = avSrc(r.id); });
    ['cardback', 'frame_dark', 'frame_bone', 'frame_red', 'frame_gold', 'frame_line_ink', 'frame_dash', 'token_dim', 'token_red',
      'token_dead', 'ring_red', 'ring_gold', 'cross', 'moon', 'potion_save', 'potion_poison', 'badge_sheriff', 'mark_done', 'mark_wait',
      'emblem_good', 'emblem_wolf']
      .forEach(function (f) { new Image().src = 'art/' + f + '.svg'; });
    lastHtml = ''; lastSheet = '';
    paint();
  }).catch(function () { /* 稍后刷新页面即可 */ });

  if (saved.pid && saved.code && (!ui.code || ui.code === saved.code)) {
    cred = { code: saved.code, pid: saved.pid, token: saved.token, name: saved.name };
    ui.code = saved.code;
    recheck();                                   // 刷新页面或手机杀掉浏览器后，自动回到原来的座位
  }
  paint();
})();
