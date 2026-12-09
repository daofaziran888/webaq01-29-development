import { listRows, rowsOf, saveRows } from '@/data/local-store'
import type {
  BatchActionResult,
  BatchItemResult,
  EntryRow,
} from '@/data/types'
import {
  applyCalibrationToDevice,
  isAbnormalResult,
  isPassResult,
  summarizeBatch,
} from '@/domain/device'
import { ensureHandoverTodoForDevice } from '@/domain/handover'

export const MODULE = 'calibration'
export const ENTITY = '标样核查'
export const NAME = '标样核查'
export const OPERATION_TERM = "完成核查"
export const FIELDS = ["标样编号", "标样浓度", "核查结果", "批次编号", "设备编号", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["标样编号", "标样浓度", "核查结果"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"完成核查": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// === 批次与结论 ===

/** 取同一批次的全部核查记录（没有批次编号的记录自成一批）。 */
export function getCalibrationBatch(calRow: EntryRow): EntryRow[] {
  const batchNo = String(calRow['批次编号'] || '')
  if (!batchNo) return [calRow]
  return rowsOf('calibration').filter((r) => String(r['批次编号'] || '') === batchNo)
}

/** 一批实际核查结果的结论汇总：合格数、异常数、是否混有不同来源结论。 */
export function getBatchSummary(calRow: EntryRow) {
  return summarizeBatch(getCalibrationBatch(calRow))
}

// === 并发控制：同一核查并发确认时处置只生效一次 ===

// 单条记录的在途处置锁：同一事件循环内并发确认同一条时复用同一个结果。
const rowLocks = new Map<number, Promise<ProcessOutcome>>()
// 批次级在途锁：按 id 集合指纹登记，整批并发提交（含重复提交同一批）复用同一次调度。
const batchLocks = new Map<string, Promise<BatchActionResult>>()

// === 报警（幂等：同一条核查重复确认不会重复报警） ===

/**
 * 核查结果异常时触发报警（写入者：calibration→alert）。
 * 按核查记录 id 去重：重复提交同一批/同一条时返回既有报警，不再新增。
 */
export function checkCalibrationAndAlert(calRow: EntryRow): EntryRow | null {
  const result = String(calRow['核查结果'] || '')
  if (!isAbnormalResult(result)) return null
  const alertRows = listRows('alert')
  const dedupeKey = `由标样核查#${calRow.id}触发`
  const existing = alertRows.find((r) => String(r['附注'] || '') === dedupeKey)
  if (existing) return existing

  const id = Math.max(0, ...alertRows.map((r) => Number(r.id) || 0)) + 1
  const alert: EntryRow = {
    id,
    status: '草稿',
    pending: true,
    abnormal: true,
    监测项目: `标样核查-${calRow['标样编号']}`,
    超标倍数: `核查结果：${result}（标样浓度：${calRow['标样浓度']}）`,
    通知对象: String(calRow['负责人'] || '质控主管'),
    登记编号: `ALRT-${String(id).padStart(4, '0')}`,
    负责人: String(calRow['负责人'] || '系统'),
    生效版本: `v1.${id}`,
    附注: dedupeKey,
  }
  saveRows('alert', [...alertRows, alert])
  return alert
}

// === 单条核查处置（批量办理的最小单元，整体只允许成功落盘一次） ===

type ProcessOutcome = {
  item: BatchItemResult
  alertId: number | null
  handoverId: number | null
  deviceCode: string | null
}

function processOne(id: number): ProcessOutcome {
  const calRows = rowsOf('calibration')
  const index = calRows.findIndex((r) => Number(r.id) === id)
  if (index < 0) {
    return {
      item: { id, ok: false, applied: false, message: `没有找到核查记录 #${id}` },
      alertId: null,
      handoverId: null,
      deviceCode: null,
    }
  }
  const current = calRows[index]

  // 幂等：已确认记录不再重复处置，实际处置只生效一次；已撤回不允许办理。
  if (current.status === '已确认') {
    return {
      item: { id, ok: true, applied: false, message: `核查 #${id} 已确认过，处置保持一次生效` },
      alertId: null,
      handoverId: null,
      deviceCode: String(current['设备编号'] || '') || null,
    }
  }
  if (current.status === '已撤回') {
    return {
      item: { id, ok: false, applied: false, message: `核查 #${id} 已撤回，不能办理` },
      alertId: null,
      handoverId: null,
      deviceCode: null,
    }
  }

  // 同批结论汇总：批次里只要混有异常结论，合格设备也先落「待复核」。
  const summary = summarizeBatch(getCalibrationBatch(current))
  const abnormal = isAbnormalResult(String(current['核查结果'] || ''))

  const confirmed: EntryRow = { ...current, status: '已确认', pending: false, abnormal }
  const nextCalRows = [...calRows]
  nextCalRows[index] = confirmed
  saveRows('calibration', nextCalRows)

  // 异常 → 报警（函数内部按核查 id 幂等去重）
  const alert = checkCalibrationAndAlert(confirmed)

  // 结论回写设备台账：校准状态 + 核查依据，设备原编号不变
  const device = applyCalibrationToDevice(confirmed, { batchHasAbnormal: summary.batchHasAbnormal })

  // 校准状态驱动交班待办：可使用→巡检，待复核→复核；同设备同类型同批次去重
  let handoverId: number | null = null
  if (device) {
    const r = ensureHandoverTodoForDevice(device, {
      refKey: String(confirmed['批次编号'] || `核查#${confirmed.id}`),
      note: `由标样核查#${confirmed.id} 批量办理生成`,
    })
    if (r.created) handoverId = Number(r.todo.id)
  }

  return {
    item: {
      id,
      ok: true,
      applied: true,
      message: abnormal
        ? `核查 #${id} 结论异常，设备已置为待复核并生成报警`
        : summary.batchHasAbnormal
          ? `核查 #${id} 合格，但同批存在异常结论，设备先置待复核`
          : `核查 #${id} 合格，设备可使用`,
    },
    alertId: alert ? Number(alert.id) : null,
    handoverId,
    deviceCode: device ? String(device['设备编号']) : (String(confirmed['设备编号'] || '') || null),
  }
}

/**
 * 带行级在途锁的单条处置。
 * 本地数据层是同步的：同步完成处置后把结果放进锁表，并在当前微任务结束后释放，
 * 同一事件循环内并发确认同一核查的调用复用同一结果，处置（报警/回写/待办）只执行一次；
 * 之后的重放由 processOne 的「已确认」幂等分支兜底。
 */
function processOneLocked(id: number): Promise<ProcessOutcome> {
  const inFlight = rowLocks.get(id)
  if (inFlight) return inFlight
  const outcome = processOne(id)
  const job = Promise.resolve(outcome)
  rowLocks.set(id, job)
  // 双层微任务后释放：调用方 await 的续体在第一层微任务跑完，
  // 因此同事件循环内发起的并发确认（即使先 await 过）仍能命中复用。
  queueMicrotask(() => {
    queueMicrotask(() => {
      if (rowLocks.get(id) === job) rowLocks.delete(id)
    })
  })
  return job
}

function aggregate(outcomes: ProcessOutcome[]): BatchActionResult {
  const applied = outcomes.filter((o) => o.item.applied).length
  const skipped = outcomes.length - applied
  const alertIds = [...new Set(outcomes.map((o) => o.alertId).filter((v): v is number => v !== null))]
  const handoverIds = [...new Set(outcomes.map((o) => o.handoverId).filter((v): v is number => v !== null))]
  const deviceCodes = [...new Set(outcomes.map((o) => o.deviceCode).filter((v): v is string => v !== null))]
  return {
    ok: outcomes.every((o) => o.item.ok),
    message:
      `批量核查完成：提交 ${outcomes.length} 条，实际处置 ${applied} 条，跳过 ${skipped} 条` +
      (alertIds.length ? `，报警 ${alertIds.length} 条` : '') +
      (handoverIds.length ? `，接班待办 ${handoverIds.length} 条` : ''),
    requested: outcomes.length,
    applied,
    skipped,
    items: outcomes.map((o) => o.item),
    alertIds,
    handoverIds,
    deviceCodes,
  }
}

/**
 * 多选核查记录一次提交的批量办理。
 * - 同一批次并发确认时复用同一个批次 Promise（批次锁），不重复生成接班任务
 * - 同一条记录在不同批次里并发确认时复用行锁，处置只生效一次
 * - 重复发起同一批次：已确认记录全部跳过（applied=0），不新增报警/待办，其他批次不受影响
 *
 * 注意：本函数刻意不声明为 async，确保命中批次锁时原样返回同一个 Promise 实例，
 * 调用方可以用引用相等判断是否复用了同一次调度。
 */
export function completeCalibrationBatch(rawIds: number[]): Promise<BatchActionResult> {
  const ids = [...new Set(rawIds.map((v) => Number(v)).filter((v) => Number.isInteger(v)))]
  if (ids.length === 0) {
    return Promise.resolve({
      ok: false,
      message: '未选择任何核查记录',
      requested: 0,
      applied: 0,
      skipped: 0,
      items: [],
      alertIds: [],
      handoverIds: [],
      deviceCodes: [],
    })
  }

  // 批次指纹：同一组 id 的并发提交复用同一次调度
  const fingerprint = ids.join('|')
  const inFlightBatch = batchLocks.get(fingerprint)
  if (inFlightBatch) return inFlightBatch

  const job = Promise.all(ids.map((id) => processOneLocked(id))).then((outcomes) =>
    aggregate(outcomes),
  )
  batchLocks.set(fingerprint, job)
  // 双层微任务后释放，保证同事件循环内的并发提交（含先 await 的）命中同一把锁；
  // 之后的顺序重放走 processOne 的「已确认」幂等分支。
  queueMicrotask(() => {
    queueMicrotask(() => {
      if (batchLocks.get(fingerprint) === job) batchLocks.delete(fingerprint)
    })
  })
  return job
}

/** 单条「完成核查」动作走同一套带锁编排，保证单办与批办行为一致、并发只生效一次。 */
export async function completeCalibrationOne(id: number): Promise<BatchActionResult> {
  const outcome = await processOneLocked(Number(id))
  return aggregate([outcome])
}

// === 兼容保留的跨模块查询 ===

/** 获取标样关联的监测设备（消费者：calibration→device，旧版模糊匹配）。 */
export function getDeviceForCalibration(calCode: string): EntryRow[] {
  return listRows('device').filter((r) =>
    String(r['设备编号']).includes(calCode.substring(4, 8))
  )
}

/** 获取标样关联的样品流转（消费者：calibration→transfer）。 */
export function getTransferForCalibration(calCode: string): EntryRow[] {
  return listRows('transfer').filter((r) =>
    String(r['样品编号']).includes(calCode.substring(4, 8))
  )
}

/** 旧版设备备查回执（批量办理上线后保留兼容，真实回写以 applyCalibrationToDevice 为准）。 */
export function updateDeviceOnCalibration(caLRow: EntryRow): { deviceCount: number; message: string } {
  const devices = getDeviceForCalibration(String(caLRow['标样编号']))
  return {
    deviceCount: devices.length,
    message: devices.length > 0
      ? `关联设备 ${devices.map((d) => d['设备编号']).join('、')} 已完成备查`
      : '无关联设备',
  }
}

/** 标样核查完成率统计（转换者：calibration→按状态聚合）。 */
export function calibrationCompletionRate(): { total: number; completed: number; pending: number; rate: number } {
  const recs = listRows('calibration')
  const completed = recs.filter((r) => r.status === '已确认').length
  return {
    total: recs.length,
    completed,
    pending: recs.filter((r) => r.status !== '已确认').length,
    rate: recs.length > 0 ? completed / recs.length : 0,
  }
}

/** 便捷判断：核查结论是否合格（对外暴露与设备域一致的判定）。 */
export function calibrationPassed(calRow: EntryRow): boolean {
  return isPassResult(String(calRow['核查结果'] || ''))
}
