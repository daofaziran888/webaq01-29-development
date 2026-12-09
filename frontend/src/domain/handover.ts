import { listRows, rowsOf, saveRows } from '@/data/local-store'
import { getCalibrationState } from '@/domain/device'
import type { EntryRow, HandoverTodoKind } from '@/data/types'

export const MODULE = 'handover'
export const ENTITY = '班次交班'
export const NAME = '班次交班'
export const OPERATION_TERM = "确认交班"
export const FIELDS = ["交班人员", "接班人员", "待办事项", "待办类型", "关联设备", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["交班人员", "接班人员", "待办事项"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"确认交班": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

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

// === 校准状态驱动的交班待办（写入者：calibration/device→handover） ===

function nextHandoverId(): number {
  return Math.max(0, ...rowsOf('handover').map((r) => Number(r.id) || 0)) + 1
}

/**
 * 同一设备、同一待办类型、同一来源批次只允许存在一条未领取待办。
 * 并发确认或重放同一批核查时不会重复生成接班任务。
 */
export function findOpenTodo(deviceCode: string, kind: HandoverTodoKind, refKey = ''): EntryRow | undefined {
  const code = String(deviceCode || '')
  return rowsOf('handover').find((r) =>
    r.pending &&
    String(r['关联设备'] || '') === code &&
    String(r['待办类型'] || '') === kind &&
    (refKey === '' || String(r['批次依据'] || '') === refKey),
  )
}

/**
 * 按设备校准状态生成/刷新接班待办：
 * - 可使用 → 正常「巡检」任务
 * - 待复核 → 「复核」任务（接班人领到的就是待复核而非巡检）
 * 已存在同设备同类型未领取任务时直接复用，不重复生成。
 */
export function ensureHandoverTodoForDevice(
  deviceRow: EntryRow,
  options: { refKey?: string; note?: string; shiftLeader?: string } = {},
): { todo: EntryRow; created: boolean } {
  const deviceCode = String(deviceRow['设备编号'] || '')
  const state = getCalibrationState(deviceRow)
  const kind: HandoverTodoKind = state === '待复核' ? '复核' : '巡检'
  const refKey = options.refKey ?? ''

  const existing = findOpenTodo(deviceCode, kind, refKey)
  if (existing) return { todo: existing, created: false }

  const id = nextHandoverId()
  const todo: EntryRow = {
    id,
    status: '草稿',
    pending: true,
    abnormal: kind === '复核',
    交班人员: options.shiftLeader || String(deviceRow['负责人'] || '当前班次'),
    接班人员: '下一班次',
    待办事项:
      kind === '复核'
        ? `设备 ${deviceCode} 标样核查存疑，接班后需复核本批标样是否影响该设备`
        : `设备 ${deviceCode} 校准合格，接班后按常规巡检领取`,
    待办类型: kind,
    关联设备: deviceCode,
    批次依据: refKey,
    登记编号: `HAND-${String(id).padStart(4, '0')}`,
    负责人: String(deviceRow['负责人'] || '值班员'),
    生效版本: `v1.${id}`,
    附注: options.note || `由设备 ${deviceCode} 校准状态「${state}」驱动`,
  }
  saveRows('handover', [...rowsOf('handover'), todo])
  return { todo, created: true }
}

/** 报警驱动的交班待办，同样按报警来源去重（写入者：alert→handover）。 */
export function ensureHandoverTodoForAlert(alertRow: EntryRow): { todo: EntryRow; created: boolean } {
  const refKey = `报警#${alertRow.id}`
  const existing = findOpenTodo('', '报警处置', refKey)
  if (existing) return { todo: existing, created: false }

  const id = nextHandoverId()
  const todo: EntryRow = {
    id,
    status: '草稿',
    pending: true,
    abnormal: true,
    交班人员: String(alertRow['负责人'] || '当前班次'),
    接班人员: '下一班次',
    待办事项: `超标报警待处理：${alertRow['监测项目']} - ${alertRow['超标倍数']}`,
    待办类型: '报警处置',
    关联设备: '',
    批次依据: refKey,
    登记编号: `HAND-${String(id).padStart(4, '0')}`,
    负责人: String(alertRow['通知对象'] || '值班员'),
    生效版本: `v1.${id}`,
    附注: refKey,
  }
  saveRows('handover', [...rowsOf('handover'), todo])
  return { todo, created: true }
}

/**
 * 接班人按真实设备编号领取待办，领取前实时核对设备当前校准状态：
 * 设备是「可使用」领到的是正常巡检，设备是「待复核」领到的是待复核任务。
 * 已领取（pending=false）的任务不能重复领取。
 */
export function claimTodoByDevice(
  deviceCode: string,
  receiver: string,
): { ok: boolean; message: string; kind: HandoverTodoKind | null; todo: EntryRow | null } {
  const code = String(deviceCode || '')
  const todos = rowsOf('handover')
  const index = todos.findIndex((r) => r.pending && String(r['关联设备'] || '') === code)
  if (index < 0) {
    return { ok: false, message: `设备 ${code} 当前没有可领取的接班任务`, kind: null, todo: null }
  }

  const device = rowsOf('device').find((d) => String(d['设备编号']) === code)
  const state = device ? getCalibrationState(device) : '待核查'
  if (state === '待复核') {
    return {
      ok: false,
      message: `设备 ${code} 处于待复核状态，不能领取巡检，请先办理复核任务`,
      kind: '复核',
      todo: todos[index],
    }
  }
  if (state !== '可使用') {
    return {
      ok: false,
      message: `设备 ${code} 尚未完成核查（${state}），暂不能领取`,
      kind: null,
      todo: todos[index],
    }
  }

  const claimed: EntryRow = {
    ...todos[index],
    status: '已确认',
    pending: false,
    接班人员: receiver || String(todos[index]['接班人员'] || '接班人'),
    附注: `${String(todos[index]['附注'] || '')}；已由 ${receiver || '接班人'} 领取`.trim(),
  }
  const next = [...todos]
  next[index] = claimed
  saveRows('handover', next)
  return {
    ok: true,
    message: `已领取设备 ${code} 的正常巡检任务`,
    kind: String(claimed['待办类型']) as HandoverTodoKind,
    todo: claimed,
  }
}

/** 领取复核任务（待复核设备只能走复核通道，复核通过后才能再领巡检）。 */
export function claimReviewTodo(
  deviceCode: string,
  receiver: string,
): { ok: boolean; message: string; todo: EntryRow | null } {
  const code = String(deviceCode || '')
  const todos = rowsOf('handover')
  const index = todos.findIndex(
    (r) => r.pending && String(r['关联设备'] || '') === code && String(r['待办类型']) === '复核',
  )
  if (index < 0) {
    return { ok: false, message: `设备 ${code} 没有待领取的复核任务`, todo: null }
  }
  const claimed: EntryRow = {
    ...todos[index],
    status: '已确认',
    pending: false,
    接班人员: receiver || String(todos[index]['接班人员'] || '接班人'),
    附注: `${String(todos[index]['附注'] || '')}；复核任务已由 ${receiver || '接班人'} 领取`.trim(),
  }
  const next = [...todos]
  next[index] = claimed
  saveRows('handover', next)
  return { ok: true, message: `已领取设备 ${code} 的待复核任务`, todo: claimed }
}

// === 既有交班汇总能力（保留） ===

/** 获取交班人员的未处理超标报警（消费者：handover→alert）。 */
export function getUnresolvedAlertsForHandover(personName: string): EntryRow[] {
  return listRows('alert').filter((r) =>
    String(r['通知对象']).includes(personName) && r.pending
  )
}

/** 获取交班人员的设备维护提醒（消费者：handover→device）。 */
export function getDevicesForHandover(personName: string): EntryRow[] {
  return listRows('device').filter((r) =>
    String(r['负责人']).includes(personName) && r.pending
  )
}

/** 获取待审核列表（消费者：handover→audit）。 */
export function getPendingAuditsForHandover(): EntryRow[] {
  return listRows('audit').filter((r) => r.pending)
}

/** 交班确认时汇总所有待办（消费者-转换者：handover→多模块聚合）。 */
export function handoverSummaryForPerson(personName: string) {
  const alerts = getUnresolvedAlertsForHandover(personName)
  const devices = getDevicesForHandover(personName)
  const audits = getPendingAuditsForHandover()

  return {
    personName,
    unmatchedAlerts: alerts.length,
    unmatchedDevices: devices.length,
    pendingAudits: audits.length,
    totalPendingItems: alerts.length + devices.length + audits.length,
  }
}

/** 交班后自动生成对接人巡检提醒（写入者：handover→patrol 间接通知）。 */
export function generateHandoverPatrolReminder(handoverRow: EntryRow): { message: string; affectedDevices: number } {
  const devices = getDevicesForHandover(String(handoverRow['交班人员'] || ''))
  const overdueDevices = devices.filter((d) => {
    try { return new Date(String(d['下次维护'] || '')) < new Date() } catch { return false }
  })
  return {
    message: overdueDevices.length > 0
      ? `接班后需优先巡检 ${overdueDevices.length} 台超期设备`
      : '无超期设备，按常规路径巡查',
    affectedDevices: overdueDevices.length,
  }
}
