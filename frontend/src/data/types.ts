/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  [field: string]: string | number | boolean
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: { action: string; source: string; match_field: string; source_status: string; message: string } | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
}

/** 批量办理中单条记录的处置回执。 */
export type BatchItemResult = {
  id: number
  ok: boolean
  message: string
  /** 是否在本次调用中真正落盘（重放/并发抢占时为 false，保证只生效一次）。 */
  applied: boolean
}

/** 一次批量提交的汇总回执。 */
export type BatchActionResult = {
  ok: boolean
  message: string
  /** 请求条数（去重后实际参与调度的记录数）。 */
  requested: number
  /** 真正发生状态流转的条数，重放同一批次不会再增加。 */
  applied: number
  /** 被跳过的条数（已确认、已撤回等不可再办理的状态）。 */
  skipped: number
  items: BatchItemResult[]
  /** 本次办理新产生的报警 id（仅异常首次确认时生成）。 */
  alertIds: number[]
  /** 本次办理新产生的交班待办 id。 */
  handoverIds: number[]
  /** 受影响设备编号（按真实设备编号去重）。 */
  deviceCodes: string[]
}

/** 设备校准状态：由标样核查结论驱动。 */
export type DeviceCalibrationState = '待核查' | '可使用' | '待复核'

/** 接班人在班次交班里能领到的待办类型。 */
export type HandoverTodoKind = '巡检' | '复核' | '报警处置'

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}
