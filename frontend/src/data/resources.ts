/**
 * 浏览器资源懒加载登记表。
 *
 * 本地数据虽然都落在同一个 localStorage 键里，但业务上把每个模块视为一份独立资源：
 * 打开某个模块列表时只「获取」该模块当前会用到的资源，没访问的设备复核页面不会提前请求。
 * 这里用 touch 计数和访问日志把这件事显式化，测试和 Chromium 性能脚本可以直接核对。
 */

const RESOURCE_KEYS = [
  'station', 'water', 'noise', 'air', 'soil', 'patrol', 'device', 'lab', 'photo',
  'flow', 'plankton', 'sediment', 'alert', 'transfer', 'calibration', 'monthly',
  'handover', 'audit',
] as const

export type ModuleResourceKey = (typeof RESOURCE_KEYS)[number]

export type ResourceAccessRecord = {
  resource: string
  at: number
  reason: string
}

const touchCounts = new Map<string, number>()
const accessLog: ResourceAccessRecord[] = []
const touchedAt = new Map<string, number>()

/**
 * 跨整页导航持久化的已访问资源（sessionStorage）。
 * 内存里的 touchCounts 在整页刷新后会重置，但「本次浏览器会话访问过哪些模块资源」
 * 需要跨导航累计，才能核对未访问页面从未发起请求。
 */
const SESSION_KEY = 'enviro-monitor-desk:resource-trace'

function readSessionTrace(): string[] {
  if (typeof window === 'undefined' || !window.sessionStorage) return []
  try {
    return JSON.parse(window.sessionStorage.getItem(SESSION_KEY) || '[]') as string[]
  } catch {
    return []
  }
}

function writeSessionTrace(keys: string[]): void {
  if (typeof window !== 'undefined' && window.sessionStorage) {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(keys))
  }
}

/** 声明当前页面需要使用某模块资源；未被声明的模块不会被提前请求。 */
export function touchResource(key: string, reason = 'view'): void {
  touchCounts.set(key, (touchCounts.get(key) ?? 0) + 1)
  touchedAt.set(key, Date.now())
  accessLog.push({ resource: key, at: Date.now(), reason })
  // 控制日志规模（4000 条批量操作也不会无限增长）
  if (accessLog.length > 5000) accessLog.splice(0, accessLog.length - 5000)

  const trace = readSessionTrace()
  if (!trace.includes(key)) {
    trace.push(key)
    writeSessionTrace(trace)
  }
}

export function resourceTouchCount(key: string): number {
  return touchCounts.get(key) ?? 0
}

export function isResourceTouched(key: string): boolean {
  return touchCounts.has(key)
}

export function touchedResources(): string[] {
  return [...touchedAt.keys()]
}

export function resourceAccessLog(): readonly ResourceAccessRecord[] {
  return accessLog
}

/** 只返回当前已经获取过的资源键（用于断言未访问页面没有提前请求）。 */
export function listTouchedResourceKeys(): string[] {
  return RESOURCE_KEYS.filter((key) => touchCounts.has(key))
}

export function resetResourceRegistry(): void {
  touchCounts.clear()
  accessLog.length = 0
  touchedAt.clear()
  if (typeof window !== 'undefined' && window.sessionStorage) {
    window.sessionStorage.removeItem(SESSION_KEY)
  }
}

/** 本次浏览器会话累计访问过的资源（跨整页导航保留，按首次访问顺序）。 */
export function sessionResourceTrace(): string[] {
  return readSessionTrace()
}
