#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""界面检查：把真实的游戏画面放进浏览器，自动找出互相压住的字。

用引擎把 6 到 18 人的局各打一遍，在大厅、发牌、夜晚、上警、退水、投票、出局、结束等环节
把某个座位手机上收到的画面记下来，生成 public/_uicheck.html。另外几张专挑难的：人多的局全员 8 个宽字母的名字、
一个座位同时是房主 + 警长 + 出局、一群狼都选同一个掉线的人、名字里带符号、表情和花边（꧁ ꧂）、翻了牌的白痴当着警长。这个页面载入真正的 app.js 和 style.css，
把记下的画面一张张喂给它，然后量出每段文字实际占的位置，报告哪里重叠了。

    python3 tools/uicheck.py
    LRS_DEV=1 python3 server.py            # 然后在浏览器里打开 http://localhost:3210/_uicheck.html

页面上的「检查全部」会在当前窗口大小下把所有画面过一遍；换手机尺寸（开发者工具里的设备模式）再点一次。
也可以在控制台里调用 UI.checkAll()，返回有问题的画面列表；UI.show(序号) 单独看某一张。
"""
import json
import os
import sys
import time

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, 'tests'))

from roles import PRESETS, ROLE_ORDER, ROLES, full_roles  # noqa: E402
from test_game import Table  # noqa: E402

OUT = os.path.join(ROOT, 'public', '_uicheck.html')

# 名字故意有长有短：最长 8 个字（clean_name 的上限），看省略号和换行
NAMES = ['阿狸', '老陈', '小满', '豆包', '七七', '一二三四五六七八', '王大锤', '可乐', '桃子', '张三丰丰丰',
         'Momo', '十一', '大白', '阿杰', '小鱼儿', '森', '路人甲乙丙', '十八号']
# 最宽的名字：8 个宽字母，比 8 个汉字还宽一点
WIDE = ['WWWWWWWW', 'MMMMMMMM', 'mmmmmmmm', 'WMWMWMWM']
# 带符号、表情、花边的名字：这些字字体里没有，换成别的字体画。✨ ⭐ 这类彩色表情约 1.3 个字宽，
# 昵称里常见的 ꧁ ꧂ 约 1.6 个字宽；两个这样的名字挨着坐最容易压住
DECO = ['✨阿杰✨', '★大白★', '⭐⭐⭐⭐', '✨✨✨✨', '“小明”', '→森←', '♥七七♥', '꧁可乐꧂', '꧁十一꧂', '·豆包·']
# 9 人局最下面挨着的 5、6 号
DECO9 = ['✨阿杰✨', '★大白★', '⭐⭐⭐⭐', '✨✨✨✨', '꧁七七꧂', '꧁可乐꧂', '“小明”', '→森←', '༺小王༻']
# iPhone 键盘打出来的 ‼️ ™️ ©️：本来是普通符号，后面跟一个「画成彩色表情」的标记，比汉字宽
EMOJI9 = ['大王™️', '★大白★', '⭐⭐⭐⭐', '✨✨✨✨', '‼️‼️‼️‼️', '™️™️™️™️', '©️小满®️', '→森←', '暴富‼️']

BOARDS = {
    6: dict(wolf=2, villager=2, seer=1, witch=1),
    9: dict(wolf=3, villager=3, seer=1, witch=1, hunter=1),
    12: dict(wolf=4, villager=4, seer=1, witch=1, hunter=1, idiot=1),
    13: dict(wolf=4, villager=4, seer=1, witch=1, hunter=1, idiot=1, mixed=1),
    15: dict(wolf=3, wolfking=1, mech=1, villager=4, psychic=1, witch=1, hunter=1, guard=1, knight=1, mixed=1),
    18: dict(wolf=4, wolfking=1, whitewolf=1, villager=6, seer=1, witch=1, hunter=1, guard=1, idiot=1, knight=1),
}


def clean(v):
    """去掉会让页面去播语音的东西，其余原样保留。"""
    v = json.loads(json.dumps(v, default=list))
    v['cues'] = []
    v.pop('skip_key', None)
    return v


class Recorder(object):
    def __init__(self, n, names=NAMES, tag=''):
        self.n, self.tag = n, tag
        self.t = Table(roles=full_roles(BOARDS[n]), seed=n, sheriff=True)
        for s, pid in self.t.pid.items():
            self.t.room.players[pid]['name'] = names[(s - 1) % len(names)]
        self.states = []

    def snap(self, name, seat=1):
        self.states.append({'name': '%s%d人 · %s · %d号' % (self.tag, self.n, name, seat), 'n': self.n,
                            'view': clean(self.t.view(seat))})

    def seat_of(self, role):
        return next(s for s, st in sorted(self.t.g['seats'].items()) if st['role'] == role)

    def act_once(self, pr, seat, kill):
        """替轮到的人随便操作一下（和 tests 里的 Table.night 一样）。"""
        t, p = self.t, pr[seat]
        if p['type'] == 'lovers' or p['ui'] in ('info', 'result'):
            for s in pr:
                t.act(s, 'night', ok=True)
        elif p['type'] == 'wolf':
            for w in pr:
                t.act(w, 'wolf_pick', target=kill)
            t.act(seat, 'wolf_confirm')
        elif p['type'] == 'witch':
            t.act(seat, 'witch')
        elif p['skip']:
            t.act(seat, 'night', skip=True)
        else:
            t.act(seat, 'night', targets=p['targets'][:p['count']])
        t.flush()

    def run(self):
        t = self.t
        # 大厅里还有空位：一半人坐着
        half = Table(roles=full_roles(BOARDS[self.n]), seed=self.n, sheriff=True)
        for s in range(self.n // 2 + 1, self.n + 1):
            half.act(s, 'stand')
        self.states.append({'name': '%s%d人 · 大厅 没坐满 · 1号' % (self.tag, self.n), 'n': self.n, 'view': clean(half.view(1))})
        self.snap('大厅')
        t.act(1, 'deal')
        for s in range(1, self.n // 2 + 1):
            t.act(s, 'seen')
        self.snap('看身份')
        for s in t.pid:
            t.act(s, 'seen')
        t.flush()
        t.act(1, 'start_night')
        t.flush()
        wolves = [s for s, st in t.g['seats'].items() if ROLES[st['role']]['team'] == 'wolf']
        good = [s for s in t.pid if s not in wolves]
        first = True
        for _ in range(60):                          # 夜里第一个出现的操作界面；狼人选刀时座位上的记号
            pr = t.prompts()
            if not pr:
                if not t.clock.run_next():
                    break
                continue
            seat = sorted(pr)[0]
            if first:
                self.snap('夜晚 ' + pr[seat]['type'], seat)
                first = False
            if pr[seat]['type'] == 'wolf':
                pack = sorted(pr)
                for w in pack[:2]:
                    t.act(w, 'wolf_pick', target=good[2])
                if len(pack) > 2:
                    t.act(pack[2], 'wolf_pick', target=good[3])
                self.snap('狼人选刀', pack[0])
                break
            self.act_once(pr, seat, good[2])
        t.night(kill=good[2])
        # ---- 警长竞选
        runners = [s for s in t.pid if s % 3 == 0 or s == 1]
        for s in t.pid:
            if s != 2:
                t.act(s, 'elect_run', run=s in runners)
        self.snap('上警', 2)
        self.snap('上警 等人', 1)
        t.act(2, 'elect_run', run=False)
        t.flush()
        self.snap('竞选发言', 2)
        t.act(1, 'elect_next')
        t.flush()
        cands = t.day()['elect']['cands']
        for i, s in enumerate(cands):
            t.act(s, 'elect_withdraw', out=i % 2 == 1)
            if i == 0:
                self.snap('退水', 2)
        t.flush()
        e = t.day()['elect']
        if t.stage() == 'e_vote':
            voters = e['vote']['voters']
            self.snap('警长投票', voters[0])
            for s in voters:
                t.act(s, 'elect_vote', target=e['cands'][0])
            self.snap('竞选结果', 2)                   # 票型排在座位前面，正在播报
            t.flush()
        # ---- 公布死讯、出局确认
        for _ in range(20):
            if t.stage() != 'wait':
                break
            t.flush()
        if t.stage() == 'settle':
            self.snap('出局确认', 2)
        t.confirm_dead()
        # 有人掉线、有人出局、警长有警徽
        for s in (4, 7, self.n - 1):
            if s in t.pid:
                t.room.detach(t.pid[s], now=time.time())
        t.room.sweep(now=time.time() + 60)
        self.snap('发言', 2)
        t.act(1, 'start_vote')
        self.snap('放逐投票', 2)
        voters = t.day()['vote']['voters']
        for i, s in enumerate(voters):
            if i < len(voters) // 2:
                t.act(s, 'vote', target=voters[-1] if s != voters[-1] else voters[0])
        self.snap('放逐投票 一半', 1)
        t.act(1, 'end_vote')
        self.snap('投票结果', 2)
        t.flush()
        if t.stage() == 'settle':
            self.snap('放逐后确认', 2)
        t.confirm_dead()
        if t.room.phase == 'day' and t.stage() == 'dusk':
            self.snap('天黑前', 2)
        # ---- 打到结束
        for _ in range(40):
            if t.room.phase == 'over':
                break
            if t.room.phase == 'day':
                t.confirm_dead()
                if t.stage() in ('discuss', 'pk'):
                    t.act(1, 'start_vote')
                if t.stage() == 'vote':
                    alive = [s for s in t.alive() if s in wolves] or t.alive()
                    for s in t.day()['vote']['voters']:
                        t.act(s, 'vote', target=alive[0])
                    t.flush()
                if t.room.phase == 'day' and t.stage() == 'dusk':
                    t.act(1, 'start_night')
            if t.room.phase == 'night':
                t.night(kill=next((s for s in t.alive() if s not in wolves), 0))
            t.flush()
        if t.room.phase == 'over':
            self.snap('结束', 1)
            self.snap('结束', self.n)
        return self.states


def crowded_seat(states):
    """18 人：我同时是房主 + 警长 + 出局（警徽、「我」、胶囊、记号挤在一个座位上），两边的人掉线。"""
    out = []
    for st in states:
        stage = st['name'].split(' · ')[1]
        if stage not in ('上警', '退水', '警长投票', '发言', '放逐投票', '出局确认'):
            continue
        for me in (5, 14):                           # 左右两侧最外面
            v = json.loads(json.dumps(st['view']))
            v['you']['seat'], v['you']['host'], v['host_seat'] = me, True, me
            for s in v['seats']:
                s['host'] = s['seat'] == me
                s['sheriff'] = s['seat'] == me
                if s['seat'] == me:
                    s['alive'], s['online'] = False, True
                elif s['seat'] in (me - 1, me + 1):
                    s['online'] = False
            out.append({'name': '挤 18人 · %s · 我%d号=房主+警长+出局' % (stage, me), 'n': 18, 'view': v})
    return out


def revealed_sheriff(states):
    """翻了牌的白痴当着警长（被放逐后亮牌、留在场上、警徽还在）：号码挪到右上角，左上角是警徽。
    自己看（「我」），和别人看他是房主（「房主」）。"""
    out = []
    for st in states:
        stage = st['name'].split(' · ')[1]
        if stage not in ('发言', '放逐投票'):
            continue
        n = st['n']
        for x, view in ((4, 'me'), (n - 2, 'host')):
            v = json.loads(json.dumps(st['view']))
            for s in v['seats']:
                s['sheriff'] = s['seat'] == x
                s['host'] = view == 'host' and s['seat'] == x
                if s['seat'] == x:
                    s['shown'], s['alive'], s['online'], s['can_vote'] = 'idiot', True, True, False
            if view == 'me':
                v['you']['seat'] = x
            else:
                v['you']['host'], v['host_seat'] = False, x
            out.append({'name': '翻牌 %d人 · %s · %d号白痴警长(%s)' % (n, stage, x, '我' if view == 'me' else '房主'), 'n': n, 'view': v})
    return out


def wolf_pile():
    """18 人 6 只狼都选同一个掉线的人：记号最多的时候。目标分别在右侧、正上方、左侧。"""
    out = []
    deck = ['villager', 'seer', 'witch', 'hunter', 'guard', 'idiot', 'knight', 'villager', 'villager',
            'wolf', 'wolf', 'wolfking', 'whitewolf', 'villager', 'villager', 'wolf', 'wolf', 'villager']
    for target in (5, 1, 14):
        rec = Recorder.__new__(Recorder)
        rec.t = Table(deck=deck, seed=target, sheriff=True)
        for s, pid in rec.t.pid.items():
            rec.t.room.players[pid]['name'] = NAMES[(s - 1) % len(NAMES)]
        t = rec.t
        t.deal()
        t.act(1, 'start_night')
        t.flush()
        for _ in range(60):
            pr = t.prompts()
            if not pr:
                if not t.clock.run_next():
                    break
                continue
            seat = sorted(pr)[0]
            if pr[seat]['type'] == 'wolf' and pr[seat]['ui'] not in ('info', 'result'):
                for w in sorted(pr):
                    t.act(w, 'wolf_pick', target=target)
                v = clean(t.view(10))
                for s in v['seats']:
                    if s['seat'] == target:
                        s['online'] = False
                out.append({'name': '狼 18人 · 6狼都选%d号(掉线) · 10号' % target, 'n': 18, 'view': v})
                break
            rec.act_once(pr, seat, target)
    return out


def build():
    states = []
    for n in sorted(BOARDS):
        states += Recorder(n).run()
    wide = []
    for n in (13, 18):
        wide += Recorder(n, WIDE, '长名 ').run()
    deco = Recorder(18, DECO, '符号名 ').run() + Recorder(9, DECO9, '符号名 ').run() + Recorder(9, EMOJI9, '表情名 ').run()
    states += wide + deco + crowded_seat([s for s in wide if s['n'] == 18]) + wolf_pile()
    states += revealed_sheriff([s for s in states if s['name'].startswith(('12人', '18人'))])
    info = {'lan': None, 'presets': PRESETS, 'roles': [dict(ROLES[r], id=r) for r in ROLE_ORDER]}
    with open(os.path.join(ROOT, 'public', 'index.html'), encoding='utf-8') as f:
        index = f.read()
    head = index.split('<body')[0].replace('<title>狼人杀面杀助手</title>', '<title>界面检查</title>')
    page = head + PAGE.replace('/*STATES*/', json.dumps(states, ensure_ascii=False)).replace(
        '/*INFO*/', json.dumps(info, ensure_ascii=False))
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write(page)
    print('%d 张画面写到 %s' % (len(states), os.path.relpath(OUT, ROOT)))


PAGE = r'''<body data-sky="dusk">
<div id="app"></div>
<div id="sheet" hidden></div>
<div id="peek" hidden></div>
<div id="toast" hidden></div>
<div id="uicheck" style="position:fixed;right:4px;bottom:4px;z-index:99;font:12px sans-serif;background:#fff;color:#000;padding:4px;opacity:.85">
  <button onclick="UI.prev()">◀</button> <span id="uic-name"></span> <button onclick="UI.next()">▶</button>
  <button onclick="UI.report()">检查全部</button>
</div>
<pre id="uic-out" hidden style="position:fixed;left:4px;right:4px;top:60px;bottom:60px;z-index:99;overflow:auto;margin:0;padding:8px;font:11px/1.4 monospace;white-space:pre-wrap;background:#fff;color:#000" onclick="this.hidden=true"></pre>
<script>
var UI_STATES = /*STATES*/;
var UI_INFO = /*INFO*/;
(function () {
  var CRED = { code: '0000', pid: 'uicheck', token: 'uicheck', name: '检查' };
  try { localStorage.setItem('lrs', JSON.stringify(CRED)); } catch (e) { /* 没关系 */ }
  var cur = UI_STATES[0].view, idx = 0, es = null;
  function FakeES() { es = this; this.readyState = 1; var me = this; setTimeout(function () { me.onmessage && me.onmessage({ data: JSON.stringify(cur) }); }, 0); }
  FakeES.prototype.addEventListener = function () {};
  FakeES.prototype.close = function () { this.readyState = 2; };
  window.EventSource = FakeES;
  var realFetch = window.fetch.bind(window);
  window.fetch = function (url, opts) {
    var path = String(url).split('?')[0];
    function ok(j) { return Promise.resolve(new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } })); }
    if (path === '/api/info') return ok(UI_INFO);
    if (path === 'audio/manifest.json') return ok({});
    if (path === '/api/join' || path === '/api/create') return ok(CRED);
    if (path === '/api/view') return ok(cur);
    if (path.indexOf('/api/') === 0) return ok({ ok: true });
    return realFetch(url, opts);
  };
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // 和 box 相交的部分（没有相交返回 null）
  function clip(r, box) {
    var l = Math.max(r.left, box.left), t = Math.max(r.top, box.top), rr = Math.min(r.right, box.right), b = Math.min(r.bottom, box.bottom);
    return rr - l > 0.5 && b - t > 0.5 ? { left: l, top: t, right: rr, bottom: b } : null;
  }
  // 一个元素里文字真正占的地方（不是整个格子）；名字太长被省略号截掉的部分看不见，不算
  function textRects(el) {
    var r = document.createRange(), box = el.getBoundingClientRect();
    r.selectNodeContents(el);
    return Array.prototype.slice.call(r.getClientRects()).map(function (b) {
      return getComputedStyle(el).overflow === 'hidden' ? clip(b, box) : b;
    }).filter(function (b) { return b && b.right - b.left > 0.5 && b.bottom - b.top > 0.5; });
  }
  function visible(el) { return el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden'; }
  function hit(a, b) {
    var x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    var y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return x > 1 && y > 1 ? [Math.round(x), Math.round(y)] : null;
  }
  function label(el) {
    var seat = el.closest('.seat');
    var who = seat ? (seat.querySelector('.tk b') || {}).textContent + '号' : '';
    return who + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : el.tagName) + '「' + (el.textContent || '').trim().slice(0, 12) + '」';
  }

  // 量一遍当前画面：圆桌上每个座位的号码牌、名字、标签、记号，和圆桌外面的文字，两两之间不能重叠。
  // 中间那块可以上下滑：滑出可见范围的部分不算（往上滑就看得到），只单独记一下要滑多少才看得全
  function check() {
    var items = [];
    var main = document.querySelector('.main'), view = main.getBoundingClientRect();
    document.querySelectorAll('.ring .slot').forEach(function (slot, i) {
      slot.querySelectorAll('.tk, .st, .star, .corner, .marks i').forEach(function (el) {
        if (visible(el)) items.push({ g: 'seat' + i, el: el, rects: [el.getBoundingClientRect()] });
      });
      slot.querySelectorAll('.nm, .tg').forEach(function (el) {
        if (visible(el)) items.push({ g: 'seat' + i, el: el, rects: textRects(el) });
      });
    });
    document.querySelectorAll('.ring .table > *').forEach(function (el) {
      if (visible(el)) items.push({ g: 'table', el: el, rects: textRects(el) });
    });
    // 圆桌外面的文字：标题、汇总、最新消息、票型
    document.querySelectorAll('.main > :not(.ring)').forEach(function (el) {
      if (visible(el)) items.push({ g: 'outer', el: el, rects: [el.getBoundingClientRect()] });
    });
    items.forEach(function (it) {
      it.rects = it.rects.map(function (r) { return clip(r, view); }).filter(Boolean);
    });
    var out = [];
    for (var a = 0; a < items.length; a++) {
      for (var b = a + 1; b < items.length; b++) {
        if (items[a].g === items[b].g) continue;
        if (items[a].g === 'outer' && items[b].g === 'outer') continue;
        var done = false;
        for (var i = 0; i < items[a].rects.length && !done; i++) {
          for (var j = 0; j < items[b].rects.length && !done; j++) {
            var h = hit(items[a].rects[i], items[b].rects[j]);
            if (h) { out.push(label(items[a].el) + ' × ' + label(items[b].el) + ' ' + h[0] + '×' + h[1]); done = true; }
          }
        }
      }
    }
    // 同一个座位上的几个小牌子（做完了的记号、警徽、「我 / 房主」、标签、狼人的选择）之间也不能互相挡住
    document.querySelectorAll('.ring .seat').forEach(function (seat) {
      var bits = Array.prototype.slice.call(seat.querySelectorAll('.st, .star, .corner, .tg.pill, .marks')).filter(visible);
      for (var a = 0; a < bits.length; a++) {
        for (var b = a + 1; b < bits.length; b++) {
          if (bits[a].contains(bits[b]) || bits[b].contains(bits[a])) continue;     // 胶囊里的记号
          var h = hit(bits[a].getBoundingClientRect(), bits[b].getBoundingClientRect());
          if (h && h[0] > 2 && h[1] > 2) out.push(label(bits[a]) + ' × ' + label(bits[b]) + ' ' + h[0] + '×' + h[1]);
        }
      }
    });
    // 文字被截断：名字有省略号是允许的，别的字不该被切掉
    document.querySelectorAll('.ring .tg, .ring .table > *, .stage h2, .ask h2, .latest, .progline, .top .ttl, .btn').forEach(function (el) {
      if (visible(el) && el.scrollWidth > el.clientWidth + 1) out.push('截断 ' + label(el));
    });
    // 名字被省略得只剩一两个字
    document.querySelectorAll('.ring .nm').forEach(function (el) {
      if (visible(el) && el.scrollWidth > el.clientWidth + 1 && el.clientWidth < 30) out.push('名字太窄 ' + label(el));
    });
    // 伸出屏幕左右两边被切掉的
    var W = document.documentElement.clientWidth;
    document.querySelectorAll('.ring .seat .tk, .ring .seat .st, .ring .seat .star, .ring .seat .corner, .ring .seat .tg, .ring .seat .marks').forEach(function (el) {
      if (!visible(el)) return;
      var r = el.getBoundingClientRect(), over = Math.max(Math.max(view.left, 0) - r.left, r.right - Math.min(view.right, W));
      if (over > 0.5) out.push('[边缘] ' + label(el) + ' 超出屏幕 ' + Math.round(over) + 'px');
    });
    // 「做完了」的记号和标签胶囊不该跟着不能点的座位一起变淡
    document.querySelectorAll('.ring .seat .st, .ring .seat .tg.pill').forEach(function (el) {
      if (!visible(el)) return;
      for (var op = 1, e = el; e && e !== document.body; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity);
      if (op < 0.9) out.push('[淡] ' + label(el) + ' 不透明度 ' + op.toFixed(2));
    });
    // 胶囊上的字和底色的对比度（至少 4.5:1）
    function lum(c) {
      var m = c.match(/[\d.]+/g).map(Number);
      var f = function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
    }
    document.querySelectorAll('.ring .tg.pill').forEach(function (el) {
      if (!visible(el)) return;
      var cs = getComputedStyle(el), a = lum(cs.color), b = lum(cs.backgroundColor);
      var k = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (k < 4.5) out.push('[对比] ' + label(el) + ' ' + k.toFixed(2));
    });
    // 胶囊、狼人的记号是整块底色：整块（不只是字）都不能压到别的座位
    var solid = [];
    document.querySelectorAll('.ring .slot').forEach(function (slot, i) {
      slot.querySelectorAll('.tg.pill, .marks').forEach(function (el) { if (visible(el)) solid.push({ g: i, el: el, r: el.getBoundingClientRect(), s: 1 }); });
      slot.querySelectorAll('.tk, .st, .star, .corner').forEach(function (el) { if (visible(el)) solid.push({ g: i, el: el, r: el.getBoundingClientRect() }); });
      slot.querySelectorAll('.nm, .tg:not(.pill)').forEach(function (el) { if (visible(el)) textRects(el).forEach(function (r) { solid.push({ g: i, el: el, r: r }); }); });
    });
    for (var p = 0; p < solid.length; p++) {
      for (var q = p + 1; q < solid.length; q++) {
        if (solid[p].g === solid[q].g || !(solid[p].s || solid[q].s)) continue;
        var hh = hit(solid[p].r, solid[q].r);
        if (hh) out.push('[底色] ' + label(solid[p].el) + ' × ' + label(solid[q].el) + ' ' + hh[0] + '×' + hh[1]);
      }
    }
    var ring = document.querySelector('.ring');
    if (ring) {
      var low = 0;
      ring.querySelectorAll('.slot .seat').forEach(function (el) { low = Math.max(low, el.getBoundingClientRect().bottom); });
      check.scroll = Math.max(0, Math.round(low - view.bottom));
    }
    var bad = Array.prototype.slice.call(document.querySelectorAll('.ring .slot')).filter(function (s) {
      var r = s.getBoundingClientRect();
      return r.left < -1 || r.right > innerWidth + 1;
    });
    bad.forEach(function (s) { out.push('出了屏幕 ' + label(s.querySelector('.tk') || s)); });
    return out;
  }

  function show(i) {
    idx = (i + UI_STATES.length) % UI_STATES.length;
    cur = UI_STATES[idx].view;
    document.getElementById('uic-name').textContent = (idx + 1) + '/' + UI_STATES.length + ' ' + UI_STATES[idx].name;
    if (es && es.onmessage) es.onmessage({ data: JSON.stringify(cur) });
    return UI_STATES[idx].name;
  }
  async function checkAll(filter) {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    var res = [];
    for (var i = 0; i < UI_STATES.length; i++) {
      if (filter && UI_STATES[i].name.indexOf(filter) < 0) continue;
      show(i);
      await wait(40);
      check.scroll = 0;
      var p = check();
      if (p.length || check.scroll) res.push({ i: i, name: UI_STATES[i].name, problems: p, scroll: check.scroll });
    }
    return res;
  }
  // 把结果直接写在页面上（手机上看不到控制台）；点一下结果就关掉
  async function report() {
    var res = await checkAll(), out = document.getElementById('uic-out');
    var bad = res.filter(function (r) { return r.problems.length; });
    var lines = [innerWidth + '×' + innerHeight + '：' + UI_STATES.length + ' 张画面，' + bad.length + ' 张有重叠'];
    bad.forEach(function (r) { lines.push(r.name + '：' + r.problems.slice(0, 3).join('；')); });
    var sc = res.filter(function (r) { return r.scroll; });
    if (sc.length) lines.push('', '要往下滑才看得全（像素）：', sc.map(function (r) { return r.name + ' ' + r.scroll; }).join('\n'));
    out.textContent = lines.join('\n');
    out.hidden = false;
    return lines;
  }
  window.UI = { show: show, check: check, checkAll: checkAll, report: report, states: UI_STATES,
                next: function () { show(idx + 1); }, prev: function () { show(idx - 1); } };
  setTimeout(function () { show(0); }, 300);
})();
</script>
<script src="fx.js"></script>
<script src="app.js"></script>
</body>
</html>
'''

if __name__ == '__main__':
    build()
