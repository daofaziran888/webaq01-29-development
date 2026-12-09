import { listRows, saveRows } from '@/data/local-store'
import { ensureHandoverTodoForAlert } from '@/domain/handover'
import type { EntryRow } from '@/data/types'

export const MODULE = 'alert'
export const ENTITY = '超标报警'
export const NAME = '超标报警'
export const OPERATION_TERM = "发出报警"
export const FIELDS = ["监测项目", "超标倍数", "通知对象", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["监测项目", "超标倍数", "通知对象"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"发出报警": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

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

// === 跨模块业务逻辑 ===

/** 按通知对象汇总报警（转换者：alert→按对象聚合） */
export function alertSummaryByTarget(): Record<string, number> {
  const recs = listRows('alert')
  const summary: Record<string, number> = {}
  for (const r of recs) {
    const target = String(r['通知对象'] || '未指定')
    summary[target] = (summary[target] || 0) + 1
  }
  return summary
}

/** 按监测项目分类报警（转换者：alert→按项目聚合） */
export function alertSummaryByProject(): Record<string, number> {
  const recs = listRows('alert')
  const summary: Record<string, number> = {}
  for (const r of recs) {
    const project = String(r['监测项目'] || '未知')
    summary[project] = (summary[project] || 0) + 1
  }
  return summary
}

/** 确认报警后生成班次交班待办（写入者：alert→handover，按报警来源幂等去重）。 */
export function createHandoverOnAlertConfirm(alertRow: EntryRow): EntryRow | null {
  if (alertRow.status !== '已确认') return null
  const { todo } = ensureHandoverTodoForAlert(alertRow)
  return todo
}

/** 获取报警关联的审核记录（消费者：alert→audit） */
export function getAuditForAlert(alertRow: EntryRow): EntryRow[] {
  return listRows('audit').filter((r) =>
    String(r['附注'] || '').includes(`报警#${alertRow.id}`)
  )
}

/** 报警等级分类（转换者：报警严重度分类） */
export function alertSeverityDistribution() {
  const recs = listRows('alert')
  const result = { critical: 0, warning: 0, info: 0 }
  for (const r of recs) {
    const factor = String(r['超标倍数'] || '')
    if (factor.includes('毒性') || factor.includes('严重')) result.critical++
    else if (r.abnormal) result.warning++
    else result.info++
  }
  return result
}