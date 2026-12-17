/*
 * fish-house —— 注入到 DSH index.html 的桌面背景运行时。
 *
 * 这个文件是**脚本文本**，不是模块：宿主把它整个读出来，作为一个
 * `{ kind: 'script', placement: 'body' }` 的结构化注入行塞进 index.html。
 * 约束同 dsh-video-skin：绝不用 `kind:'script-src'`（桌面壳对它 `await loadScript(src)`，
 * 失败即 reject 会把 `__DSH_BOOT_READY__` 打掉）；本文件求值时绝不能抛异常。
 *
 * 它做的事：把当前节点动画铺成 DSH 应用的聊天背景。
 *   - 轮询 state.json，节点变化时交叉淡化切换（两段 <video> A/B）；
 *   - 一次性过场播完回报 ended，让宿主状态机推进下一步；
 *   - 静音循环，尊重系统 reduced-motion；
 *   - 读 state.enabled 决定是否接管背景（关掉模块时画布恢复不透明）。
 *
 * 挂载在 document.body 上、不放进 #root：内核用 hydrateRoot 接管 #root 里已有的 DOM。
 */
;(function (global) {
  'use strict'

  var NS = '__FISH_HOUSE__'
  if (global.__FISH_HOUSE_STARTED__ === true) return
  var cfg = global[NS]
  if (cfg === null || typeof cfg !== 'object') return
  if (typeof global.document !== 'object' || global.document === null) return
  global.__FISH_HOUSE_STARTED__ = true

  var doc = global.document
  var base = typeof cfg.base === 'string' ? cfg.base.replace(/\/+$/, '') : ''
  var crossfade = Math.max(0, Number(cfg.crossfade_ms) || 400)
  var showBubble = cfg.show_bubble !== false

  var stateUrl = base + '/state.json'
  var reportUrl = base + '/report'

  var layer = null
  var videoA = null
  var videoB = null
  var layers = []
  var bubbleEl = null
  var bubbleText = null
  var active = 0
  var token = 0
  var lastSeq = -1
  var currentKey = ''
  var pollTimer = null
  var bubbleTimer = 0

  function el(tag, cls) {
    var node = doc.createElement(tag)
    if (cls) node.className = cls
    return node
  }

  function srcFor(raw) {
    var value = String(raw || '')
    if (!value) return ''
    if (/^(https?:|data:|blob:|\/)/i.test(value)) return value
    return base + '/videos?f=' + encodeURIComponent(value.replace(/^\.?\//, ''))
  }

  function report(type, params) {
    params = params || {}
    var parts = ['type=' + encodeURIComponent(type)]
    for (var k in params) {
      if (Object.prototype.hasOwnProperty.call(params, k)) {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
      }
    }
    try {
      var sent = global.fetch(reportUrl + '?' + parts.join('&'), { method: 'POST' })
      if (sent && typeof sent.catch === 'function') sent.catch(function () {})
    } catch (e) { /* 回报失败不影响播放 */ }
  }

  function pauseLayer(video) {
    video.onended = null
    video.onerror = null
    if (video._loopEnd) {
      video.removeEventListener('timeupdate', video._loopEnd)
      video._loopEnd = null
    }
    try { video.pause() } catch (e) {}
  }

  function waitForFrame(video, timeout) {
    return new Promise(function (resolve) {
      if (video.readyState >= 3) { resolve(); return }
      var done = false
      var timer = global.setTimeout(finish, timeout || 4000)
      function finish() {
        if (done) return
        done = true
        global.clearTimeout(timer)
        video.removeEventListener('loadeddata', finish)
        video.removeEventListener('canplay', finish)
        video.removeEventListener('playing', finish)
        resolve()
      }
      video.addEventListener('loadeddata', finish)
      video.addEventListener('canplay', finish)
      video.addEventListener('playing', finish)
    })
  }

  function playClip(raw, opts) {
    opts = opts || {}
    var src = srcFor(raw)
    if (!src) return Promise.resolve(false)
    var loop = opts.loop === true
    var nodeId = String(opts.nodeId || '')
    var nextIndex = 1 - active
    var prev = layers[active]
    var next = layers[nextIndex]
    pauseLayer(next)
    return new Promise(function (resolve) {
      var settled = false
      function fail() { if (!settled) { settled = true; resolve(false) } }
      function ok() { if (!settled) { settled = true; resolve(true) } }
      try {
        next.src = src
        next.loop = loop
        next.muted = true
        next.defaultMuted = true
        next.playsInline = true
        next.preload = 'auto'
        next.style.opacity = '0'
        if (loop) {
          var lastT = 0
          next._loopEnd = function () {
            var t = next.currentTime
            if (lastT > 0 && t + 0.5 < lastT) report('loop_end', { node_id: nodeId })
            lastT = t
          }
          next.addEventListener('timeupdate', next._loopEnd)
          next.onended = null
        } else {
          next._loopEnd = null
          next.onended = function () { report('ended', { node_id: nodeId }) }
        }
        next.onerror = function () { fail() }
        next.style.zIndex = '2'
        prev.style.zIndex = '1'
        next.load()
        waitForFrame(next).then(function () {
          next.currentTime = 0
          var p
          try { p = next.play() } catch (e) { p = undefined }
          if (p && typeof p.then === 'function') p.then(finish, finish)
          else finish()
        })
      } catch (e) { fail() }

      function finish() {
        if (settled) return
        prev.onended = null
        prev.onerror = null
        var hadVisible = Number(prev.style.opacity) >= 1
        next.style.transition = hadVisible ? '' : 'none'
        next.style.opacity = '1'
        if (!hadVisible) { void next.offsetWidth; next.style.transition = '' }
        active = nextIndex
        var old = prev
        global.setTimeout(function () {
          if (old !== layers[active]) {
            old.style.opacity = '0'
            pauseLayer(old)
            old.removeAttribute('src')
            try { old.load() } catch (e) {}
          }
        }, crossfade + 80)
        ok()
      }
    })
  }

  function playNode(state) {
    var video = String(state.node_video || '')
    var nodeId = String(state.node_id || '')
    currentKey = nodeId + '|' + video
    if (!video) {
      pauseLayer(layers[active])
      layers[active].removeAttribute('src')
      try { layers[active].load() } catch (e) {}
      return
    }
    var my = ++token
    playClip(video, { loop: Boolean(state.node_loop), nodeId: nodeId }).then(function (okFlag) {
      if (!okFlag || my !== token) return
      report('playing', { node_id: nodeId })
    })
  }

  function renderBubble(state) {
    if (!bubbleEl) return
    var raw = String((state && state.bubble) || '').trim()
    var until = Number((state && state.bubble_until) || 0) * 1000
    var alive = Boolean(raw) && (!until || until > Date.now())
    var visible = showBubble && alive
    if (visible) {
      if (bubbleText.textContent !== raw) bubbleText.textContent = raw
      bubbleEl.classList.remove('fish-house-hidden')
    } else {
      bubbleEl.classList.add('fish-house-hidden')
    }
    if (bubbleTimer) { global.clearTimeout(bubbleTimer); bubbleTimer = 0 }
    if (visible && until > Date.now()) {
      bubbleTimer = global.setTimeout(function () {
        bubbleEl.classList.add('fish-house-hidden')
      }, until - Date.now())
    }
  }

  function setEnabled(on) {
    if (!doc.documentElement) return
    if (on) {
      doc.documentElement.setAttribute('data-fishhouse', 'on')
      if (layer) layer.style.display = ''
    } else {
      doc.documentElement.removeAttribute('data-fishhouse')
      if (layer) layer.style.display = 'none'
    }
  }

  function setTopmost(on) {
    if (!doc.documentElement) return
    if (on) doc.documentElement.setAttribute('data-fishhouse-top', 'on')
    else doc.documentElement.removeAttribute('data-fishhouse-top')
  }

  function applyState(state) {
    renderBubble(state)
    var seq = Number(state.seq || 0)
    if (seq === lastSeq) return
    lastSeq = seq
    var key = (state.node_id || '') + '|' + (state.node_video || '')
    if (key === currentKey && !layers[active].paused) return // 只是气泡变了，别重播
    playNode(state)
  }

  function poll() {
    var sent
    try { sent = global.fetch(stateUrl, { cache: 'no-store' }) } catch (e) { sent = undefined }
    if (sent && typeof sent.then === 'function') {
      sent
        .then(function (r) { return r && r.ok ? r.json() : null })
        .then(function (state) {
          if (state && typeof state === 'object') {
            setEnabled(state.enabled !== false)
            setTopmost(state.topmost === true)
            applyState(state)
          }
        })
        .catch(function () {})
    }
    pollTimer = global.setTimeout(poll, 700)
  }

  function mount() {
    // 尊重系统"减少动态效果"：常驻循环动画是这块设置主要管的东西。
    try {
      if (typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    } catch (e) { /* 拿不到就照常播 */ }

    if (!doc.body) { global.setTimeout(mount, 50); return }

    layer = el('div')
    layer.id = 'fish-house-backdrop'
    videoA = doc.createElement('video')
    videoB = doc.createElement('video')
    videoA.muted = true; videoA.defaultMuted = true; videoA.playsInline = true; videoA.preload = 'auto'
    videoB.muted = true; videoB.defaultMuted = true; videoB.playsInline = true; videoB.preload = 'auto'
    videoA.setAttribute('playsinline', ''); videoB.setAttribute('playsinline', '')
    videoA.setAttribute('muted', ''); videoB.setAttribute('muted', '')
    videoA.setAttribute('aria-hidden', 'true'); videoB.setAttribute('aria-hidden', 'true')
    var veil = el('div')
    veil.id = 'fish-house-veil'
    layer.appendChild(videoA)
    layer.appendChild(videoB)
    layer.appendChild(veil)
    doc.body.insertBefore(layer, doc.body.firstChild)
    layers = [videoA, videoB]

    bubbleEl = el('div')
    bubbleEl.id = 'fish-house-bubble'
    bubbleEl.classList.add('fish-house-hidden')
    bubbleText = el('span')
    bubbleEl.appendChild(bubbleText)
    doc.body.appendChild(bubbleEl)

    setEnabled(true)
    poll()
  }

  // 注入脚本落在 <body> 开头，body 一般已就绪；保险起见再兜一层。
  if (doc.body) mount()
  else if (typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', mount)
  else global.setTimeout(mount, 50)
})(typeof window !== 'undefined' ? window : globalThis)
