import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import { touchResource } from '@/data/resources'
import type { ActionResult, BatchActionResult, BatchItemResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import { completeCalibrationBatch } from '@/domain/calibration'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

// 列表默认每页条数：4000 条记录也只渲染当前页，避免一次性撑爆主线程。
export const DEFAULT_PAGE_SIZE = 25

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

/** 列表读取：只获取当前模块会用到的浏览器资源，并按页切片。 */
export function listEntries(
  key: string,
  filters: Record<string, string> = {},
  page = 1,
  size = DEFAULT_PAGE_SIZE,
): PageResult {
  touchResource(key, `listEntries:${page}`)
  const matched = filterRows(listRows(key), filters)
  const safeSize = Math.max(1, size)
  const safePage = Math.max(1, page)
  const start = (safePage - 1) * safeSize
  return {
    items: matched.slice(start, start + safeSize),
    total: matched.length,
    page: safePage,
    size: safeSize,
  }
}

/** 不带分页的全量匹配结果（筛选/批量选择需要跨页 id 时使用，仍只触达当前模块资源）。 */
export function listAllMatched(key: string, filters: Record<string, string> = {}): EntryRow[] {
  touchResource(key, 'listAllMatched')
  return filterRows(listRows(key), filters)
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

/**
 * 批量动作入口。
 * 标样核查的「完成核查」走专属批量编排（设备回写、报警、交班待办、幂等与并发锁都在领域层）；
 * 其他模块按通用状态机逐条落盘。
 */
export async function runBatchAction(
  key: string,
  ids: number[],
  action: string,
): Promise<BatchActionResult> {
  const meta = moduleMeta(key)
  if (!domainFor(key).actionTarget(action)) {
    return {
      ok: false,
      message: `${meta.entity}没有登记「${action}」这个动作`,
      requested: ids.length,
      applied: 0,
      skipped: ids.length,
      items: [],
      alertIds: [],
      handoverIds: [],
      deviceCodes: [],
    }
  }

  if (key === 'calibration' && action === '完成核查') {
    return completeCalibrationBatch(ids)
  }

  return genericBatch(key, ids, action)
}

function genericBatch(key: string, ids: number[], action: string): BatchActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action) as string
  const rows = listRows(key)
  const idSet = new Set(ids.map((v) => Number(v)))
  const items: BatchItemResult[] = []
  let applied = 0
  const next = rows.map((row) => {
    if (!idSet.has(Number(row.id))) return row
    if (row.status === target) {
      items.push({ id: Number(row.id), ok: true, applied: false, message: `#${row.id} 已是「${target}」，跳过` })
      return row
    }
    if (row.status === '已撤回') {
      items.push({ id: Number(row.id), ok: false, applied: false, message: `#${row.id} 已撤回，不能办理` })
      return row
    }
    applied += 1
    items.push({ id: Number(row.id), ok: true, applied: true, message: `#${row.id} 已${action}` })
    const lastStatus = meta.statuses[meta.statuses.length - 1]
    return {
      ...row,
      status: target,
      pending: target !== lastStatus && target !== '已确认',
      abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
    }
  })
  saveRows(key, next)
  return {
    ok: true,
    message: `${meta.entity}批量${action}：提交 ${ids.length} 条，实际处置 ${applied} 条`,
    requested: ids.length,
    applied,
    skipped: ids.length - applied,
    items,
    alertIds: [],
    handoverIds: [],
    deviceCodes: [],
  }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
