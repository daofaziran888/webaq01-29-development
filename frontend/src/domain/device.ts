import { listRows, rowsOf, saveRows } from '@/data/local-store'
import type { DeviceCalibrationState, EntryRow } from '@/data/types'

export const MODULE = 'device'
export const ENTITY = '监测设备'
export const NAME = '监测设备'
export const OPERATION_TERM = "登记设备"
export const FIELDS = ["设备编号", "校准日期", "下次维护", "校准状态", "核查依据", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["设备编号", "校准日期", "下次维护"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"登记设备": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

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

// === 校准状态机（由标样核查结论驱动，写入者：calibration→device） ===

export const CALIBRATION_STATES: DeviceCalibrationState[] = ['待核查', '可使用', '待复核']

/** 判断核查结论是否异常。 */
export function isAbnormalResult(result: string): boolean {
  const text = String(result || '')
  return text.includes('异常') || text.includes('不合格') || text.includes('偏差')
}

/** 判断核查结论是否为明确合格。 */
export function isPassResult(result: string): boolean {
  return String(result || '').includes('合格') && !isAbnormalResult(result)
}

/**
 * 一批核查结论汇总：同一批标样里只要存在异常结论，整批发往设备的结论就是存疑。
 * 返回 batchHasAbnormal，用于决定合格设备是直接「可使用」还是先「待复核」。
 */
export function summarizeBatch(calRows: EntryRow[]): {
  total: number
  abnormal: number
  passed: number
  batchHasAbnormal: boolean
} {
  const abnormal = calRows.filter((r) => isAbnormalResult(String(r['核查结果']))).length
  const passed = calRows.filter((r) => isPassResult(String(r['核查结果']))).length
  return { total: calRows.length, abnormal, passed, batchHasAbnormal: abnormal > 0 }
}

/** 设备当前校准状态，未回写过的设备默认「待核查」。 */
export function getCalibrationState(deviceRow: EntryRow): DeviceCalibrationState {
  const state = String(deviceRow['校准状态'] || '')
  return (CALIBRATION_STATES as string[]).includes(state)
    ? (state as DeviceCalibrationState)
    : '待核查'
}

/** 设备台账里查看本台设备实际使用标样的核查依据（回写内容）。 */
export function getCalibrationBasis(deviceRow: EntryRow): string {
  return String(deviceRow['核查依据'] || '')
}

/**
 * 按设备原编号查回全部校准历史（消费者：device→calibration）。
 * 设备编号在整个生命周期不被改写，历史核查始终能按原编号追溯，其他批次不受影响。
 */
export function getCalibrationHistoryForDevice(deviceCode: string): EntryRow[] {
  const code = String(deviceCode || '')
  return listRows('calibration')
    .filter((r) => String(r['设备编号'] || '') === code)
    .sort((a, b) => Number(a.id) - Number(b.id))
}

/** 旧版模糊关联（CALI-xxxx → DEVI-xxxx 的包含匹配），保留兼容。 */
export function getCalibrationsForDevice(deviceCode: string): EntryRow[] {
  return listRows('calibration').filter((r) =>
    String(r['标样编号']).includes(deviceCode.substring(0, 5))
  )
}

/** 检查设备是否已过期未校准（消费者：device→自身时间计算）。 */
export function isMaintenanceOverdue(deviceRow: EntryRow): boolean {
  const nextMaintenance = String(deviceRow['下次维护'] || '')
  if (!nextMaintenance) return false
  const date = new Date(nextMaintenance)
  if (isNaN(date.getTime())) return false
  return date < new Date()
}

function basisText(calRow: EntryRow): string {
  return [
    `批次${calRow['批次编号'] || '-'}`,
    `标样${calRow['标样编号']}`,
    `结论${calRow['核查结果']}`,
    `核查#${calRow.id}`,
  ].join('/')
}

/**
 * 把一条已确认核查的结论回写到对应设备台账。
 * - 异常结论 → 设备「待复核」（同一批有不同来源结论时，异常设备绝不能确认为可使用）
 * - 合格结论 + 同批存在异常 → 「待复核」，等复核这批标样是否影响本台
 * - 合格结论 + 同批全部合格 → 「可使用」
 * 设备编号本身不变，只更新校准状态与核查依据，原校准历史仍按原编号可查。
 */
export function applyCalibrationToDevice(
  calRow: EntryRow,
  batchSummary: { batchHasAbnormal: boolean },
): EntryRow | null {
  const deviceCode = String(calRow['设备编号'] || '')
  if (!deviceCode) return null
  const devices = rowsOf('device')
  const index = devices.findIndex((d) => String(d['设备编号']) === deviceCode)
  if (index < 0) return null

  const result = String(calRow['核查结果'] || '')
  let state: DeviceCalibrationState
  if (isAbnormalResult(result)) {
    state = '待复核'
  } else if (batchSummary.batchHasAbnormal) {
    state = '待复核'
  } else {
    state = '可使用'
  }

  const updated: EntryRow = {
    ...devices[index],
    '校准状态': state,
    '核查依据': basisText(calRow),
    pending: state !== '可使用',
    abnormal: state === '待复核',
  }
  const next = [...devices]
  next[index] = updated
  saveRows('device', next)
  return updated
}

/**
 * 设备复核：对「待复核」设备核验本批标样是否影响本台。
 * - 复核通过（确认本台不受影响）→ 「可使用」，允许下一班领取巡检
 * - 复核不通过 → 维持「待复核」并登记原因，继续禁止领取
 * 复核依据追加到台账，历史记录不删除。
 */
export function reviewDevice(
  deviceCode: string,
  pass: boolean,
  note = '',
): { ok: boolean; message: string; device: EntryRow | null } {
  const devices = rowsOf('device')
  const index = devices.findIndex((d) => String(d['设备编号']) === deviceCode)
  if (index < 0) return { ok: false, message: `没有找到设备 ${deviceCode}`, device: null }

  const device = devices[index]
  if (getCalibrationState(device) !== '待复核') {
    return { ok: false, message: `设备 ${deviceCode} 当前不是待复核状态，无需复核`, device }
  }

  const stamp = `复核${pass ? '通过' : '不通过'}（${new Date().toISOString().slice(0, 10)}${note ? `：${note}` : ''}）`
  const updated: EntryRow = {
    ...device,
    '校准状态': pass ? '可使用' : '待复核',
    '核查依据': `${String(device['核查依据'] || '')}；${stamp}`,
    pending: !pass,
    abnormal: !pass,
  }
  const next = [...devices]
  next[index] = updated
  saveRows('device', next)
  return {
    ok: true,
    message: pass
      ? `设备 ${deviceCode} 复核通过，已恢复可使用`
      : `设备 ${deviceCode} 复核不通过，维持待复核`,
    device: updated,
  }
}

/** 设备到期时自动生成班次交班待办（写入者：device→handover）。 */
export function createHandoverTodoForOverdueDevice(deviceRow: EntryRow): void {
  if (!isMaintenanceOverdue(deviceRow)) return
  const handoverRows = listRows('handover')
  const id = Math.max(0, ...handoverRows.map((r) => Number(r.id) || 0)) + 1
  const todo: EntryRow = {
    id,
    status: '草稿',
    pending: true,
    abnormal: true,
    交班人员: String(deviceRow['负责人'] || '设备管理员'),
    接班人员: '维护班组',
    待办事项: `设备 ${deviceRow['设备编号']} 已过期未维护，校准日期：${deviceRow['校准日期']}，下次维护：${deviceRow['下次维护']}`,
    待办类型: '复核',
    关联设备: String(deviceRow['设备编号']),
    登记编号: `HAND-${String(id).padStart(4, '0')}`,
    负责人: String(deviceRow['负责人'] || '设备管理员'),
    生效版本: `v1.${id}`,
    附注: `由设备#${deviceRow.id}自动生成`,
  }
  saveRows('handover', [...handoverRows, todo])
}
