/**
 * 极简 Chrome DevTools Protocol 客户端（零第三方依赖）。
 * 只用 Node 内置 WebSocket/fetch 完成：开页面、执行 JS、收集 Performance 长任务与资源访问。
 */
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * @typedef {Object} CdpTarget
 * @property {() => Promise<void>} close
 * @property {<T = unknown>(expression: string, awaitPromise?: boolean) => Promise<T>} evaluate
 * @property {(url: string) => Promise<void>} navigate
 * @property {() => Promise<Record<string, number>>} metrics
 */

/**
 * @returns {Promise<CdpTarget>}
 */
export async function launchChromium() {
  const userDataDir = await mkdtemp(join(tmpdir(), 'enviro-cdp-'))
  const port = 9300 + Math.floor(Math.random() * 200)
  const chrome = spawn(
    '/usr/bin/chromium',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )

  // 等待 devtools 端口就绪
  const base = `http://127.0.0.1:${port}`
  await waitFor(async () => {
    const r = await fetch(`${base}/json/version`).then((x) => x.ok).catch(() => false)
    return r
  }, 30_000)

  const page = await fetch(`${base}/json/new?about:blank`, { method: 'PUT' })
    .then((r) => r.json())
    .catch(async () => {
      // 部分版本不允许 PUT 新建，退化为取现有 page target
      const list = await fetch(`${base}/json`).then((r) => r.json())
      return list.find((t) => t.type === 'page')
    })

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = () => resolve(null)
    ws.onerror = reject
  })

  let nextId = 1
  const pending = new Map()
  const events = []
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.exceptionDetails) p.reject(new Error(JSON.stringify(msg.exceptionDetails)))
      else p.resolve(msg.result ?? null)
    } else if (msg.method) {
      events.push(msg)
    }
  }

  function send(method, params = {}) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Performance.enable')
  await send('Performance.setTimeDomain', { timeDomain: 'threadTicks' })

  /** 读取 CDP 原生性能指标（含 longTasks 计数与总时长），不受页面导航影响。 */
  async function metrics() {
    const r = await send('Performance.getMetrics')
    return Object.fromEntries((r.metrics ?? []).map((m) => [m.name, m.value]))
  }

  async function evaluate(expression, awaitPromise = true) {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    })
    // CDP 完整消息为 { result: { result: { type, value } } }，send 返回第一层 result
    return r?.result?.value
  }

  async function navigate(url) {
    await send('Page.navigate', { url })
    await waitFor(async () => {
      const ready = await evaluate('document.readyState === "complete"', false)
      return ready
    }, 30_000)
  }

  async function close() {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    chrome.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    rmSync(userDataDir, { recursive: true, force: true })
  }

  return { close, evaluate, navigate, metrics }
}

async function waitFor(condition, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      if (await condition()) return
    } catch (e) {
      lastError = e
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`等待条件超时：${lastError ?? ''}`)
}
