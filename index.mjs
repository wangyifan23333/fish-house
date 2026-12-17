// 「大肥鱼的小屋」动画状态机 —— 从 fish-house-main 移植到 Aurabot 的扩展模块。
//
// 概念（对应 fish-house-main 的 core/flow.py + core/state.py + web/live/app.js）：
//   - 画布 = 一张有向图：节点 = 一段动画（视频 + 是否循环 + 角色），边 = 切换关系。
//   - 状态机在收到 QQ 消息、模型调用工具、一次性节点播完、空闲超时这几件事上推进节点。
//   - 客户端（注入到 DSH 桌面的背景脚本，web/backdrop.js）轮询 state.json 播放当前节点视频，交叉淡化切换。
//
// 视频统一从「clips 文件夹」读（默认 = 数据目录 modules-data/fish-house/clips/，可在设置里改）。
// 入口文件 export default 一个模块对象；所有接口见同目录上一层的 API.md。

/** @type {import('../aurabot').AurabotModule} */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep, extname } from 'node:path'
import { spawn } from 'node:child_process'

// 角色说明（沿用 fish-house 的语义）：
//   wait      —— 待机循环（发呆 / 空房间 / 睡觉），收到消息自动去「回消息」
//   phone     —— 回消息循环，回完（空闲超时）自动回到来源
//   work      —— 干活循环（画画 / 看书 / 看窗 / 看电脑），空闲超时自动收尾回待机
//   transition—— 一次性过场（起身 / 复原回床 / 梦游），播完自动走下一步
//   loop 表示视频无缝循环；transition 都是非循环的一次性片段。
const FLOW_DEF = {
  nodes: [
    { id: 'idle', label: '发呆', role: 'wait', loop: true, video: ['发呆循环', 'loop-Daydream.mp4'] },
    { id: 'empty', label: '空房间', role: 'wait', loop: true, video: ['空房间', 'loop-Emptyroom.mp4'] },
    { id: 'sleepwalk', label: '梦游', role: 'transition', loop: false, video: ['梦游', 'action-Sleepwalk.mp4'] },
    { id: 'phone', label: '回消息', role: 'phone', loop: true, video: ['看手机动作循环', 'loop-phone.mp4'] },

    { id: 'draw_go', label: '起身画画', role: 'transition', loop: false, video: ['画画', 'action-DaydreamToDraw.mp4'] },
    { id: 'draw', label: '画画', role: 'work', loop: true, video: ['画画', 'loop-Draw.mp4'] },
    { id: 'draw_back', label: '画完回床', role: 'transition', loop: false, video: ['画画', 'action-DrawToDaydream.mp4'] },

    { id: 'read_go', label: '下床拿书', role: 'transition', loop: false, video: ['看书', 'action-DaydreamToReadbook.mp4'] },
    { id: 'read', label: '看书', role: 'work', loop: true, video: ['看书', 'loop-Readbook.mp4'] },
    { id: 'read_back', label: '放回书', role: 'transition', loop: false, video: ['看书', 'action-ReadbookToDayDream.mp4'] },

    { id: 'computer_go_a', label: '下床去电脑(犹豫)', role: 'transition', loop: false, video: ['看电脑', 'action-DaydreamToGetupHesitate.mp4'] },
    { id: 'computer_go_b', label: '下床去电脑(开心)', role: 'transition', loop: false, video: ['看电脑', 'action-DaydreamToGetupHappy.mp4'] },
    { id: 'computer_mid', label: '走向电脑', role: 'transition', loop: false, video: ['看电脑', 'action-GetupToPlaycomputer.mp4'] },
    { id: 'computer', label: '看电脑', role: 'work', loop: true, video: ['看电脑', 'loop-Playcomputer.mp4'] },
    { id: 'computer_back', label: '电脑回床', role: 'transition', loop: false, video: ['看电脑', 'action-PlaycomputerToDaydream.mp4'] },

    { id: 'window_go', label: '去看窗', role: 'transition', loop: false, video: ['看窗', 'action-DaydreamToLookoutside.mp4'] },
    { id: 'window', label: '看窗', role: 'work', loop: true, video: ['看窗', 'loop-Lookoutside.mp4'] },
    { id: 'window_back', label: '看窗回床', role: 'transition', loop: false, video: ['看窗', 'action-LookoutsideToDaydream.mp4'] },

    { id: 'sleep_go', label: '入睡', role: 'transition', loop: false, video: ['睡觉', 'action-DaydreamToSleep.mp4'] },
    { id: 'sleep', label: '睡觉', role: 'wait', loop: true, video: ['睡觉', 'loop-Sleep.mp4'] },
    { id: 'sleep_back', label: '睡醒', role: 'transition', loop: false, video: ['睡觉', 'action-SleepToDaydream.mp4'] },
  ],
  edges: [
    { from: 'idle', to: 'draw_go', label: '画画' },
    { from: 'idle', to: 'read_go', label: '看书' },
    { from: 'idle', to: 'computer_go_a', label: '看电脑' },
    { from: 'idle', to: 'computer_go_b', label: '看电脑' },
    { from: 'idle', to: 'window_go', label: '看窗' },
    { from: 'idle', to: 'sleep_go', label: '睡觉' },
    { from: 'idle', to: 'phone', label: '回消息' },
    { from: 'idle', to: 'sleepwalk', label: '梦游' },
    { from: 'idle', to: 'empty', label: '空房间' },
    { from: 'draw_go', to: 'draw', label: '' },
    { from: 'draw', to: 'draw_back', label: '画完' },
    { from: 'draw_back', to: 'idle', label: '' },
    { from: 'read_go', to: 'read', label: '' },
    { from: 'read', to: 'read_back', label: '看完' },
    { from: 'read_back', to: 'idle', label: '' },
    { from: 'computer_go_a', to: 'computer_mid', label: '' },
    { from: 'computer_go_b', to: 'computer_mid', label: '' },
    { from: 'computer_mid', to: 'computer', label: '' },
    { from: 'computer', to: 'computer_back', label: '弄完' },
    { from: 'computer_back', to: 'idle', label: '' },
    { from: 'window_go', to: 'window', label: '' },
    { from: 'window', to: 'window_back', label: '看完' },
    { from: 'window_back', to: 'idle', label: '' },
    { from: 'sleep_go', to: 'sleep', label: '' },
    { from: 'sleep', to: 'sleep_back', label: '睡醒' },
    { from: 'sleep_back', to: 'idle', label: '' },
    { from: 'phone', to: 'idle', label: '' },
    { from: 'sleepwalk', to: 'idle', label: '' },
    { from: 'empty', to: 'idle', label: '' },
  ],
}

const EXT = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4', '.mov': 'video/quicktime' }

export default {
  id: 'fish-house',
  name: '小屋壁纸',
  version: '1.0.0',
  api: 1,
  description: '把「大肥鱼的小屋」动画状态机搬进来：根据 QQ 消息切换 DSH 桌面背景动画（把 clips 文件夹里的视频铺进 DSH 应用背景）。',

  defaults: {
    enabled: true,
    clipsDir: '',
    reactToPrivate: true,
    reactToGroupMention: true,
    phoneIdleSec: 30,
    workIdleSec: 300,
    transitionSec: 6,
    crossfadeMs: 400,
    openOnVisit: true,
    wanderEnabled: true,
    wanderMinSec: 180,
    wanderMaxSec: 900,
  },
  settings: [
    { key: 'enabled', label: '启用动画状态机', type: 'switch' },
    { key: 'clipsDir', label: '动画视频目录', type: 'text', hint: '留空 = 数据目录 modules-data/fish-house/clips', placeholder: '例如 D:\\clips' },
    { key: 'reactToPrivate', label: '私聊触发', type: 'switch', hint: '收到私聊消息自动切到「回消息」动画' },
    { key: 'reactToGroupMention', label: '群聊被 @ 触发', type: 'switch', hint: '群里 @ 她才切动画' },
    { key: 'phoneIdleSec', label: '回消息后多久回原位（秒）', type: 'number', min: 5, max: 600 },
    { key: 'workIdleSec', label: '干活多久自动收尾（秒）', type: 'number', min: 30, max: 3600 },
    { key: 'transitionSec', label: '过场默认时长（秒）', type: 'number', min: 1, max: 60, hint: '探测不到视频时长时用它' },
    { key: 'crossfadeMs', label: '切换淡入淡出（毫秒）', type: 'number', min: 0, max: 2000 },
    { key: 'openOnVisit', label: '主人说「看看/进入小屋」时置顶看动画', type: 'switch', hint: '命中「进入小屋看看/看看小屋」这类话就视频置顶 + 随机切动画；说「退出小屋/切换成背景模式」切回背景' },
    { key: 'wanderEnabled', label: '空闲时自己找事做', type: 'switch', hint: '长时间没互动时，随机切换不同动画（发呆/画画/看书/看电脑/看窗/睡觉等），不会一直看手机' },
    { key: 'wanderMinSec', label: '随机切换最短间隔（秒）', type: 'number', min: 30, max: 3600 },
    { key: 'wanderMaxSec', label: '随机切换最长间隔（秒）', type: 'number', min: 30, max: 3600 },
  ],

  setup(api) {
    const s = () => api.settings()
    const enabled = () => s().enabled !== false

    // ---------- DSH 桌面背景注入（把当前节点动画铺进 DSH 应用背景，替代浏览器弹窗） ----------
    // 参考 dsh-video-skin：通过 `webserver/index-inject` 贡献两行结构化注入（样式 + 脚本），
    // 页面侧脚本轮询 state.json 交叉淡化播放，并把画布/侧栏表面半透明化让视频透出来。
    const BACKDROP_BASE = '/aurabot/api/ext/fish-house'
    let _backdropTexts = null
    const backdropTexts = () => {
      if (_backdropTexts) return _backdropTexts
      _backdropTexts = {
        css: readFileSync(join(api.dir, 'web', 'backdrop.css'), 'utf8'),
        js: readFileSync(join(api.dir, 'web', 'backdrop.js'), 'utf8'),
      }
      return _backdropTexts
    }
    const inlineJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c')
    let _offIndexInject = null
    try {
      if (api.dsh && typeof api.dsh.on === 'function') {
        _offIndexInject = api.dsh.on('webserver/index-inject', (table) => {
          if (!Array.isArray(table)) return
          try {
            const t = backdropTexts()
            const bootstrap = `globalThis.__FISH_HOUSE__=${inlineJson({
              base: BACKDROP_BASE,
              crossfade_ms: Number(s().crossfadeMs) || 400,
              show_bubble: true,
            })};`
            table.push(
              { kind: 'style', text: t.css },
              { kind: 'script', placement: 'body', text: `${bootstrap}\n${t.js}` },
            )
          } catch (e) {
            api.log.warn(`注入桌面背景失败：${e && e.message ? e.message : e}`)
          }
        })
        api.log.info('已注册 DSH 桌面背景注入（webserver/index-inject）')
      } else {
        api.log.warn('拿不到 DSH ctx（api.dsh），无法把视频铺进桌面背景')
      }
    } catch (e) {
      api.log.warn(`注册桌面背景注入失败：${e && e.message ? e.message : e}`)
    }
    api.onDispose(() => {
      try { if (typeof _offIndexInject === 'function') _offIndexInject() } catch (e) {}
    })

    // ---------- 画布 ----------
    const clipsDir = () => {
      const custom = String(s().clipsDir || '').trim()
      return custom || api.dataDir('clips')
    }
    const flow = {
      nodes: FLOW_DEF.nodes.map((n) => ({
        ...n,
        video: n.video.join('/'), // clips 里的相对路径，客户端用 ?f= 取
        abs: join(clipsDir(), ...n.video),
      })),
      edges: FLOW_DEF.edges,
    }
    const node = (id) => flow.nodes.find((n) => n.id === id) || null
    const outgoing = (id) => flow.edges.filter((e) => e.from === id)
    const startNode = () => flow.nodes.find((n) => n.loop && n.role === 'wait') || flow.nodes[0] || null

    // ---------- 状态 ----------
    const state = {
      mode: 'flow',
      seq: 1,
      updated_at: Date.now() / 1000,
      event: 'init',
      bubble: '',
      bubble_until: 0,
      node_id: '',
      node_video: '',
      node_loop: false,
      node_label: '',
      playing_node: '',
    }
    let advanceTimer = null
    let idleTimer = null
    let phoneTimer = null
    let wanderTimer = null
    let _walkPath = []       // 显式切换时沿画布一步步经过的节点序列（不含当前）
    let _returnTo = ''       // 去「回消息」前的来源节点
    let durationMap = new Map() // 节点 id -> 秒
    let topmostOn = false      // 视频置顶（沉浸看小屋）。会话内状态：每次重启/重载都回到 false（背景模式）

    const setState = (patch) => {
      state.seq += 1
      state.updated_at = Date.now() / 1000
      Object.assign(state, patch)
    }
    // 兜底推进定时器必须晚于「客户端轮询(700ms) + 视频加载解码(最长约4s) + 实际播放时长」，
    // 否则会在视频真正播完前就抢先切走、打断过渡动画。正常流程由 ended/loop_end 回报精确推进。
    const ADVANCE_PAD_MS = 5000
    const duration = (n) => Number(durationMap.get(n.id)) || Number(s().transitionSec) || 6
    const clearAllTimers = () => {
      if (advanceTimer) { clearTimeout(advanceTimer); advanceTimer = null }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (phoneTimer) { clearTimeout(phoneTimer); phoneTimer = null }
      if (wanderTimer) { clearTimeout(wanderTimer); wanderTimer = null }
    }

    // ---------- 推进 ----------
    const clearAdvance = () => { if (advanceTimer) { clearTimeout(advanceTimer); advanceTimer = null } }
    const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null } }
    const clearPhone = () => { if (phoneTimer) { clearTimeout(phoneTimer); phoneTimer = null } }
    const clearWander = () => { if (wanderTimer) { clearTimeout(wanderTimer); wanderTimer = null } }

    function goto(nodeId, opts = {}) {
      const n = node(nodeId)
      if (!n) return false
      clearAdvance(); clearIdle(); clearPhone(); clearWander()
      setState({
        event: 'flow_node',
        node_id: n.id,
        node_video: n.video,
        node_loop: n.loop,
        node_label: n.label,
        bubble: String(opts.bubble || '').trim().slice(0, 120),
        bubble_until: opts.bubble ? Date.now() / 1000 + 3 : 0,
      })
      if (_walkPath.length) {
        scheduleAdvance(n.id, duration(n) + ADVANCE_PAD_MS)
      } else if (!n.loop) {
        scheduleAdvance(n.id, duration(n) + ADVANCE_PAD_MS) // 一次性过场播完自动走下一步
      } else if (n.role === 'phone') {
        resetPhoneTimer()
      } else if (n.role === 'work') {
        scheduleIdle(n.id)
      } else if (n.role === 'wait') {
        scheduleWander(n.id) // 待机时：长时间没互动就自己随机找事做
      }
      return true
    }

    function scheduleAdvance(nodeId, delayMs) {
      clearAdvance()
      advanceTimer = setTimeout(() => {
        advanceTimer = null
        if (!enabled() || state.node_id !== nodeId) return
        advance(nodeId)
      }, Math.max(300, delayMs))
    }

    function advance(nodeId) {
      if (state.node_id !== nodeId) return
      if (_walkPath.length) { goto(_walkPath.shift()); return }
      const outs = outgoing(nodeId)
      if (!outs.length) return
      const chosen = pickEdge(outs)
      if (chosen) goto(chosen)
    }

    function pickEdge(outs) {
      if (outs.length === 1) return outs[0].to
      return outs[0].to // 多分叉时默认第一条（模型会用 house_flow_goto 显式选）
    }

    function scheduleIdle(nodeId) {
      clearIdle()
      idleTimer = setTimeout(() => {
        idleTimer = null
        if (!enabled() || state.node_id !== nodeId) return
        const outs = outgoing(nodeId)
        if (outs.length) goto(outs[0].to) // 干活节点空闲超时 → 收尾回待机
      }, Math.max(1000, Number(s().workIdleSec) || 300) * 1000)
    }

    function scheduleWander(nodeId) {
      clearWander()
      if (s().wanderEnabled === false) return
      const min = Math.max(30, Number(s().wanderMinSec) || 180)
      const max = Math.max(min, Number(s().wanderMaxSec) || 900)
      const delaySec = min + Math.random() * (max - min)
      wanderTimer = setTimeout(() => {
        wanderTimer = null
        if (!enabled() || state.node_id !== nodeId) return
        wander()
      }, Math.round(delaySec * 1000))
    }

    function wander() {
      // 随机挑一件"可做的事"：循环动画里排除「回消息」和当前正在做的
      const pool = flow.nodes.filter((n) => n.loop && n.role !== 'phone' && n.id !== state.node_id)
      if (!pool.length) return
      const pick = pool[Math.floor(Math.random() * pool.length)]
      gotoTarget(pick.id)
    }

    function resetPhoneTimer() {
      clearPhone()
      phoneTimer = setTimeout(returnFromPhone, Math.max(5000, Number(s().phoneIdleSec) || 30) * 1000)
    }

    function returnFromPhone() {
      phoneTimer = null
      if (!enabled() || state.node_id !== 'phone') return
      const back = node(_returnTo) ? _returnTo : (startNode()?.id || 'idle')
      _returnTo = ''
      goto(back) // 看手机可以直接切走，不必等这一轮播完
    }

    // ---------- 路径（显式切换沿画布一步步走） ----------
    function shortestPath(from, to) {
      if (from === to) return [from]
      const prev = { [from]: null }
      const q = [from]
      while (q.length) {
        const cur = q.shift()
        // 出边打乱顺序：computer_go_a / computer_go_b 这类等价分支随机任选一条，而不是固定走第一条
        const edges = outgoing(cur).slice()
        for (let i = edges.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1))
          ;[edges[i], edges[j]] = [edges[j], edges[i]]
        }
        for (const e of edges) {
          if (e.to in prev) continue
          prev[e.to] = cur
          if (e.to === to) {
            const path = [to]
            let p = to
            while (prev[p] !== null) { p = prev[p]; path.unshift(p) }
            return path
          }
          q.push(e.to)
        }
      }
      return null
    }

    function gotoTarget(target) {
      const n = node(target)
      if (!n) return { ok: false, message: `没有「${target}」这个节点，发「/小屋 列表」看全部` }
      if (state.node_id === target) return { ok: true, message: `已经在「${n.label}」` }
      const path = shortestPath(state.node_id, target)
      if (!path || path.length < 2) return { ok: false, message: `从当前节点到「${n.label}」连不过去` }
      _returnTo = ''
      _walkPath = path.slice(1)
      const cur = node(state.node_id)
      clearIdle(); clearPhone(); clearWander()
      if (cur && cur.role === 'phone') {
        goto(_walkPath.shift()) // 看手机可以直接切走，不必等这一轮播完
      } else if (cur) {
        // 其余节点：等这一轮播完再走下一跳（循环节点 loop_end 回报 / 一次性节点 ended 回报，定时器兜底）
        scheduleAdvance(cur.id, duration(cur) + ADVANCE_PAD_MS)
      }
      return { ok: true, message: `已安排去「${n.label}」，会沿画布一步步走过去` }
    }

    // ---------- 收到消息：切到「回消息」 ----------
    function onMessage(msg) {
      if (!enabled()) return
      const cur = node(state.node_id)
      if (!cur) { const start = startNode(); if (start) goto(start.id); return }
      if (!cur.loop) return // 正在播过场，别打断
      if (cur.role === 'phone') { resetPhoneTimer(); return }
      if (cur.role === 'wait') {
        _returnTo = cur.id
        // 等当前这一轮播完再拿起手机，别打断正在播放的循环。
        _walkPath = ['phone']
        clearIdle(); clearWander()
        scheduleAdvance(cur.id, duration(cur) + ADVANCE_PAD_MS)
      }
      // work 状态：不切换看手机动画，原地继续干活
    }

    // ---------- 意图识别：从 QQ 消息判断想切到哪个动作 ----------
    // 只对主人生效（群聊需 @ 她），命中就沿画布切换；不接管消息，她照常回话。
    // 词表可按需增删；正则按顺序匹配，第一个命中的动作生效。
    // 注意主语：主人自述自己在做什么（「我去睡会觉」）不触发切换，见下方主语判定。
    const INTENT_RULES = [
      { node: 'draw',      re: /(画画|画图|绘画|画一幅|画个画|去画画)/ },
      { node: 'read',      re: /(看书|读书|阅读|去看书|读点书|翻翻书)/ },
      { node: 'computer',  re: /(看电脑|用电脑|写代码|编程|敲代码|查资料|工作一下|去工作)/ },
      { node: 'window',    re: /(看窗|窗外|看风景|去窗边|望望风|透透气)/ },
      { node: 'sleep',     re: /(睡觉|睡了|去睡|睡会|睡一会儿|休息|晚安|午睡|眯一会)/ },
      { node: 'idle',      re: /(发呆|待机|放空|闲着|发会呆)/ },
      { node: 'sleepwalk', re: /(梦游)/ },
      { node: 'empty',     re: /(空房间|出门|离开|出去一下|不在家)/ },
      { node: 'phone',     re: /(回消息|回信息|回个消息|回QQ|回qq|看手机|玩手机|刷手机|看下手机)/ },
    ]
    // ---------- 主语判定：区分「主人在做什么」和「主人吩咐她做什么」 ----------
    //   「我去睡会觉 / 我打算出门」→ 主人自己的动作，不切她的动画（否则她误跟着去睡觉）
    //   「你去睡觉 / 去睡觉」     → 对她说的（或无主语祈使句），才切她的动画
    // 整句出现主人自称且没有「你」时视为自述；两者都有时以吩咐为主。
    // 更细腻的判断交给 AI 走 house_flow_goto 工具，这里只是词表级兜底。
    // 自述标记只在句首/标点后才算主语，避免「帮**我**查资料」这种吩咐被误判成自述
    const SELF_RE = /(^|[，。！？!?,.\s])(我|俺|咱|人家|本人|打算|准备)/
    const HER_RE = /(你|妳)/
    const NEG_RE = /(别|不要|不许|不用)/
    function matchIntent(text) {
      const t = String(text || '').trim()
      if (!t) return ''
      for (const r of INTENT_RULES) {
        const m = r.re.exec(t)
        if (!m) continue
        // 否定句（「别玩手机」）不算吩咐，跳过这个词继续看后面的词
        if (NEG_RE.test(t.slice(Math.max(0, m.index - 4), m.index))) continue
        // 主人在说自己的事 → 不切她的动画（当作没命中，她照常回话）
        if (SELF_RE.test(t) && !HER_RE.test(t)) return ''
        return r.node
      }
      return ''
    }

    // ---------- 气泡 ----------
    function setBubble(text, ttlSec = 0) {
      const t = String(text || '').trim().slice(0, 120)
      state.bubble = t
      state.bubble_until = ttlSec > 0 ? Date.now() / 1000 + ttlSec : 0
      state.seq += 1
      state.updated_at = Date.now() / 1000
    }

    // ---------- 探测视频时长（best-effort，后台跑） ----------
    function probeAll() {
      const ff = api.core.media?.ffmpegPath?.()
      if (!ff) return
      const jobs = flow.nodes.filter((n) => existsSync(n.abs)).map((n) => probe(ff, n.abs).then((d) => { if (d > 0) durationMap.set(n.id, d) }))
      Promise.all(jobs).catch(() => {})
    }
    function probe(ff, file) {
      return new Promise((resolve) => {
        let stderr = ''
        let settled = false
        let proc
        try { proc = spawn(ff, ['-i', file], { windowsHide: true }) } catch (e) { resolve(0); return }
        const timer = setTimeout(() => { try { proc.kill() } catch (e) {} settled = true; resolve(0) }, 8000)
        proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 400000) { try { proc.kill() } catch (e) {} } })
        proc.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(0) } })
        proc.on('close', () => {
          if (settled) return
          settled = true; clearTimeout(timer)
          const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
          resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0)
        })
      })
    }

    // ---------- 主人想「看看小屋/房间」→ 随机播动画（背景常驻在 DSH 桌面） ----------
    // 进入/看看小屋 → 置顶（沉浸看动画）；退出小屋 / 切换背景 → 不置顶。
    // 词表可按需增删；故意不含「家」，避免「回家/去你家」这类普通对话误触发置顶。
    const ENTER_RE = /(看看?|进入|进去|进|打开|参观|逛逛?|去)(你?的?)?(小屋|房间|屋子|窝)/
    const EXIT_RE = /(退出|离开|出)(你?的?)?(小屋|房间|屋子|窝)|(切换|切|换)(成|到|回)?背景(模式)?|不置顶/
    function randomPlay() {
      _walkPath = []
      _returnTo = ''
      const pool = flow.nodes.filter((n) => n.loop && n.role !== 'phone')
      if (!pool.length) return
      const pick = pool[Math.floor(Math.random() * pool.length)]
      goto(pick.id, { bubble: `进来啦～我在${pick.label}` })
    }
    function enterHouse() {
      if (s().openOnVisit === false) return false
      topmostOn = true
      randomPlay()
      return true
    }
    function exitHouse() {
      topmostOn = false
      return true
    }

    // ---------- 事件 / 工具 / 规则 ----------
    api.on('message', (msg) => {
      if (!enabled()) return false
      if (msg.kind === 'private') { if (s().reactToPrivate === false) return false }
      else if (msg.kind === 'group') { if (s().reactToGroupMention === false || !msg.mentioned) return false }
      else return false
      // 主人的动作指令 → 识别意图切换动画（不接管，她照常回话）
      let intentHit = false
      if (api.isOwner(msg.userId)) {
        const text = String(msg.text || '')
        const intent = matchIntent(text)
        if (intent) {
          intentHit = true
          if (intent !== state.node_id) gotoTarget(intent)
        }
        if (ENTER_RE.test(text)) {
          intentHit = true
          enterHouse() // 看看/进入小屋：视频置顶（沉浸看动画）+ 随机切动画
        } else if (EXIT_RE.test(text)) {
          intentHit = true
          exitHouse() // 退出小屋 / 切换成背景：不置顶
        }
      }
      if (!intentHit) onMessage(msg) // 只有没命中意图时才切「回消息」
      return false // 从不接管消息，只做动画切换
    })

    api.tool((where) => {
      if (!enabled() || where.chat.kind === 'system') return []
      const nodeList = flow.nodes.map((n) => `${n.id}(${n.label})`).join('、')
      return [
        api.defineTool({
          name: 'house_flow_goto',
          description: `把桌面「小屋壁纸」里的她切到某个动作动画（发呆/回消息/画画/看书/看电脑/看窗/睡觉/梦游/空房间等）。想换动作、开始做事或休息时调用。可用节点：${nodeList}。`,
          properties: {
            node_id: { type: 'string', description: '要切换到的节点 id，例如 draw、read、computer、window、sleep、idle、phone' },
            bubble: { type: 'string', description: '可选：壁纸气泡里显示的一句话，20 字以内' },
          },
          required: ['node_id'],
          execute: async ({ node_id, bubble }) => {
            const id = String(node_id || '').trim()
            const r = gotoTarget(id)
            if (r.ok && bubble) setBubble(String(bubble), 3)
            return r
          },
        }),
        api.defineTool({
          name: 'house_activity',
          description: '设置小屋壁纸底部的活动气泡，告诉用户她正在做什么（如「帮主人查资料」）。只在开始做某件事时更新。',
          properties: {
            text: { type: 'string', description: '气泡文案，20 字以内' },
            ttl_seconds: { type: 'number', description: '可选：多少秒后消失，0 表示一直保留到下次更新' },
          },
          required: ['text'],
          execute: async ({ text, ttl_seconds }) => {
            const t = String(text || '').trim()
            if (!t) return { ok: false, message: '气泡内容不能为空' }
            setBubble(t, Number(ttl_seconds) || 0)
            return { ok: true, message: `气泡已更新：${t}` }
          },
        }),
      ]
    })

    api.rule(() => {
      if (!enabled()) return ''
      const brief = flow.nodes.map((n) => `${n.id}=${n.label}`).join('；')
      return [
        '你在主人桌面上有一张会动的「小屋壁纸」。',
        `壁纸动画节点：${brief}。`,
        '想切换动作/状态时调用 house_flow_goto(node_id=...)，例如画画就选 draw、看书选 read、看电脑选 computer、看窗选 window、睡觉选 sleep、发呆选 idle。开始做某件事时用 house_activity 把气泡写成正在做的事。',
        '分清主语：主人自述自己在做什么（如「我去睡了」「我出门了」）不是让你切同样的动作，只有主人吩咐你、或你自己决定要做某件事时才切换。',
      ]
    })

    api.context(({ chat }) => {
      if (!enabled()) return ''
      const cur = node(state.node_id)
      return cur ? `【小屋壁纸】当前动画：${cur.label}（${cur.id}）。` : ''
    })

    api.command({
      name: '小屋',
      aliases: ['fishhouse', 'xiaowu'],
      desc: '查看 / 控制小屋壁纸动画',
      run: (arg) => {
        const a = String(arg || '').trim()
        if (a === '列表' || a === 'list') {
          return '节点：' + flow.nodes.map((n) => `${n.id}=${n.label}`).join('、')
        }
        if (a === '置顶' || a === 'top') {
          topmostOn = true
          return '已开启视频置顶（动画盖住聊天界面、完整呈现）。要切回发「/小屋 背景」'
        }
        if (a === '背景' || a === '不置顶' || a === 'untop') {
          topmostOn = false
          return '已切回背景模式（聊天界面正常显示）'
        }
        if (a) {
          const target = a.replace(/^去\s*/, '')
          const r = gotoTarget(target)
          return r.message
        }
        const cur = node(state.node_id)
        return [
          `当前动画：${cur ? `${cur.label}（${cur.id}）` : '未开始'}`,
          '动画铺在 DSH 应用桌面背景里（不用开浏览器）',
          '发「/小屋 列表」看全部节点；发「/小屋 去 <节点id>」切换',
        ].join('\n')
      },
    })

    // ---------- HTTP 接口（挂 /aurabot/api/ext/fish-house/ 下） ----------
    const sendBuf = (res, code, buf, type, extra = {}) => {
      try {
        res.statusCode = code
        res.setHeader('content-type', type)
        for (const [k, v] of Object.entries(extra)) res.setHeader(k, v)
        res.end(buf)
      } catch (e) {}
    }
    const serveVideo = (req, res) => {
      const q = api.core.http.query(req)
      const rel = String(q.f || '').replace(/\\/g, '/').replace(/^\.\//, '')
      const root = resolve(clipsDir())
      const file = resolve(root, rel)
      if (file !== root && !file.startsWith(root + sep)) { sendBuf(res, 403, 'forbidden', 'text/plain; charset=utf-8'); return }
      let stat
      try { stat = statSync(file) } catch (e) { sendBuf(res, 404, 'no such clip', 'text/plain; charset=utf-8'); return }
      if (!stat.isFile()) { sendBuf(res, 404, 'no such clip', 'text/plain; charset=utf-8'); return }
      const size = stat.size
      const type = EXT[extname(file).toLowerCase()] || 'video/mp4'
      const range = String(req.headers?.range || '')
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      if (m && (m[1] !== '' || m[2] !== '')) {
        let start = 0
        let end = size - 1
        if (m[1] === '') {
          // 后缀区间 bytes=-N：最后 N 字节
          const suffix = parseInt(m[2], 10)
          if (!Number.isFinite(suffix) || suffix <= 0) { sendBuf(res, 416, 'range not satisfiable', 'text/plain; charset=utf-8', { 'content-range': `bytes */${size}` }); return }
          start = Math.max(0, size - suffix)
        } else {
          start = parseInt(m[1], 10)
          end = m[2] === '' ? size - 1 : parseInt(m[2], 10)
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
            sendBuf(res, 416, 'range not satisfiable', 'text/plain; charset=utf-8', { 'content-range': `bytes */${size}` })
            return
          }
          end = Math.min(end, size - 1)
        }
        const length = end - start + 1
        try {
          res.statusCode = 206
          res.setHeader('content-type', type)
          res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
          res.setHeader('content-length', String(length))
          res.setHeader('accept-ranges', 'bytes')
          res.setHeader('cache-control', 'no-store')
          const stream = createReadStream(file, { start, end })
          stream.on('error', () => { try { res.destroy() } catch (e) {} })
          stream.pipe(res)
        } catch (e) { try { res.destroy() } catch (e2) {} }
        return
      }
      try {
        res.statusCode = 200
        res.setHeader('content-type', type)
        res.setHeader('content-length', String(size))
        res.setHeader('accept-ranges', 'bytes')
        res.setHeader('cache-control', 'no-cache')
        const stream = createReadStream(file)
        stream.on('error', () => { try { res.destroy() } catch (e) {} })
        stream.pipe(res)
      } catch (e) { try { res.destroy() } catch (e2) {} }
    }

    api.route('/state.json', () => ({ ...state, enabled: enabled(), topmost: topmostOn }))
    api.route('/videos', (req, res) => { serveVideo(req, res); return undefined })
    api.route('/report', (req, res) => {
      const q = api.core.http.query(req)
      const type = String(q.type || '')
      if (type === 'playing') {
        state.playing_node = String(q.node_id || '')
      } else if (type === 'ended' && q.node_id && state.node_id === q.node_id) {
        advance(q.node_id) // 一次性片段真正播完，立刻走下一步（比定时器准）
      } else if (type === 'loop_end' && q.node_id && state.node_id === q.node_id && _walkPath.length) {
        advance(q.node_id) // 循环视频刚播完一整轮：正在等这一轮结束再切换时，就切
      }
      sendBuf(res, 200, '{"ok":true}', 'application/json; charset=utf-8')
      return undefined
    })

    // ---------- 启动 ----------
    const start = startNode()
    if (start) goto(start.id)
    probeAll()

    api.log.info('小屋壁纸已启动：动画铺在 DSH 应用桌面背景里')

    api.onDispose(() => clearAllTimers())

    return {
      dispose() { clearAllTimers() },
      // 别的模块 / 面板可能用到
      state: () => ({ ...state }),
      nodes: () => flow.nodes.map((n) => ({ id: n.id, label: n.label, role: n.role, loop: n.loop })),
      goto: gotoTarget,
      bubble: setBubble,
    }
  },
}
