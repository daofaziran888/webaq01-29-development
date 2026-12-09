/**
 * 标样核查批量办理 → 设备台账回写 → 校准状态驱动交班 → 接班人按真实设备编号领取
 *
 * 覆盖：
 *  1. 一批均合格：两台设备均可使用，各生成巡检待办，无报警
 *  2. 一合格一异常（CAL-ZB40 / CAL-ZB41）：异常设备待复核并报警，合格设备因同批混异先待复核
 *  3. 再发起一次原批次操作：全部幂等跳过，不重复报警、不重复生成接班任务，其他批次不受影响
 *  4. 并发确认同一条：处置只生效一次
 *  5. 设备复核通过后恢复可使用，接班人领到正常巡检
 *  6. 原校准历史按设备原编号可查回
 *  7. 资源懒加载：打开核查列表只触达核查资源，未访问设备页面前不请求设备资源
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { saveRows, allRows, resetRows, listRows } from '@/data/local-store'
import { SEED_ROWS } from '@/data/seed'
import { resetResourceRegistry, isResourceTouched, touchedResources } from '@/data/resources'
import type { EntryRow } from '@/data/types'
import {
  completeCalibrationBatch,
  getBatchSummary,
  checkCalibrationAndAlert,
} from '@/domain/calibration'
import {
  applyCalibrationToDevice,
  getCalibrationHistoryForDevice,
  getCalibrationState,
  reviewDevice,
  summarizeBatch,
} from '@/domain/device'
import {
  claimTodoByDevice,
  claimReviewTodo,
  ensureHandoverTodoForDevice,
  findOpenTodo,
} from '@/domain/handover'
import { listEntries, runBatchAction } from '@/api/local-service'

function resetAllData() {
  for (const [key, rows] of Object.entries(SEED_ROWS)) {
    saveRows(key, rows.map((r) => ({ ...r })))
  }
  resetResourceRegistry()
}

/** 造两台同批设备与两条核查（可指定结论），返回核查 id。 */
function seedBatch(opts: { first: string; second: string; batchNo?: string }) {
  const batchNo = opts.batchNo ?? 'BATCH-UT'
  saveRows('device', [
    {
      id: 400, status: '已确认', pending: false, abnormal: false,
      设备编号: 'DEVI-400', 校准日期: '2026-11-01', 下次维护: '2027-01-01',
      校准状态: '待核查', 核查依据: '', 登记编号: 'DEVI-400', 负责人: '质控主管',
      生效版本: 'v1', 附注: '',
    },
    {
      id: 401, status: '已确认', pending: false, abnormal: false,
      设备编号: 'DEVI-401', 校准日期: '2026-11-01', 下次维护: '2027-01-01',
      校准状态: '待核查', 核查依据: '', 登记编号: 'DEVI-401', 负责人: '质控主管',
      生效版本: 'v1', 附注: '',
    },
  ])
  saveRows('calibration', [
    {
      id: 400, status: '待确认', pending: true, abnormal: false,
      标样编号: 'CAL-400', 标样浓度: '50mg/L', 核查结果: opts.first,
      批次编号: batchNo, 设备编号: 'DEVI-400', 登记编号: 'CAL-400',
      负责人: '质控主管', 生效版本: 'v1', 附注: '',
    },
    {
      id: 401, status: '待确认', pending: true, abnormal: false,
      标样编号: 'CAL-401', 标样浓度: '50mg/L', 核查结果: opts.second,
      批次编号: batchNo, 设备编号: 'DEVI-401', 登记编号: 'CAL-401',
      负责人: '质控主管', 生效版本: 'v1', 附注: '',
    },
  ])
  return { batchNo, ids: [400, 401] }
}

function device(code: string): EntryRow {
  const d = allRows()['device'].find((r) => String(r['设备编号']) === code)
  if (!d) throw new Error(`缺少设备 ${code}`)
  return d
}

function alertsForCal(calId: number): EntryRow[] {
  return allRows()['alert'].filter((r) => String(r['附注']) === `由标样核查#${calId}触发`)
}

function todosForDevice(code: string): EntryRow[] {
  return allRows()['handover'].filter((r) => String(r['关联设备']) === code)
}

beforeEach(() => {
  resetAllData()
})

// ============================================================
// 场景一：一批均合格
// ============================================================
describe('场景一：一批均合格的批量核查', () => {
  it('两条合格核查一次提交，两台设备均回写为可使用并生成巡检待办，无报警', async () => {
    const { ids } = seedBatch({ first: '合格', second: '合格' })

    const result = await completeCalibrationBatch(ids)

    expect(result.ok).toBe(true)
    expect(result.applied).toBe(2)
    expect(result.skipped).toBe(0)
    expect(result.alertIds).toHaveLength(0)
    expect(result.handoverIds).toHaveLength(2)
    expect([...result.deviceCodes].sort()).toEqual(['DEVI-400', 'DEVI-401'])

    // 核查记录均已确认
    for (const id of ids) {
      const cal = allRows()['calibration'].find((r) => r.id === id)
      expect(cal?.status).toBe('已确认')
    }

    // 设备台账回写：可使用 + 核查依据可查
    for (const code of ['DEVI-400', 'DEVI-401']) {
      const d = device(code)
      expect(getCalibrationState(d)).toBe('可使用')
      expect(String(d['核查依据'])).toContain('结论合格')
      expect(d.pending).toBe(false)
    }

    // 交班待办：每台设备一条巡检
    for (const code of ['DEVI-400', 'DEVI-401']) {
      const todos = todosForDevice(code)
      expect(todos).toHaveLength(1)
      expect(todos[0]['待办类型']).toBe('巡检')
      expect(todos[0].pending).toBe(true)
    }

    // 无报警
    expect(alertsForCal(400)).toHaveLength(0)
    expect(alertsForCal(401)).toHaveLength(0)
  })

  it('接班人按真实设备编号领到的是正常巡检', async () => {
    const { ids } = seedBatch({ first: '合格', second: '合格' })
    await completeCalibrationBatch(ids)

    const claim = claimTodoByDevice('DEVI-400', '张接班')
    expect(claim.ok).toBe(true)
    expect(claim.kind).toBe('巡检')
    expect(claim.todo?.['接班人员']).toBe('张接班')
    expect(claim.todo?.status).toBe('已确认')

    // 已领取任务不能重复领取
    const again = claimTodoByDevice('DEVI-400', '李接班')
    expect(again.ok).toBe(false)
  })
})

// ============================================================
// 场景二：一合格一异常（CAL-ZB40 合格 / CAL-ZB41 异常）
// ============================================================
describe('场景二：同批一合格一异常', () => {
  it('异常设备置待复核并生成一条报警；合格设备因同批混异也先待复核，不能确认可使用', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限' })

    const result = await completeCalibrationBatch(ids)
    expect(result.applied).toBe(2)
    expect(result.alertIds).toHaveLength(1)

    // ZB41 对应设备：待复核 + 报警
    const abnormalDevice = device('DEVI-401')
    expect(getCalibrationState(abnormalDevice)).toBe('待复核')
    expect(abnormalDevice.abnormal).toBe(true)
    expect(alertsForCal(401)).toHaveLength(1)
    expect(alertsForCal(401)[0]['监测项目']).toContain('CAL-401')

    // ZB40 对应设备：虽然自己合格，但同批存在异常结论 → 先待复核，绝不能直接可使用
    const passDevice = device('DEVI-400')
    expect(getCalibrationState(passDevice)).toBe('待复核')
    expect(alertsForCal(400)).toHaveLength(0)

    // 交班：两台都是复核类待办
    expect(todosForDevice('DEVI-401')[0]['待办类型']).toBe('复核')
    expect(todosForDevice('DEVI-400')[0]['待办类型']).toBe('复核')
  })

  it('待复核设备不能领取巡检，只能先领复核', () => {
    return seedBatchAsync().then(async () => {
      const claim = claimTodoByDevice('DEVI-401', '张接班')
      expect(claim.ok).toBe(false)
      expect(claim.kind).toBe('复核')

      const review = claimReviewTodo('DEVI-401', '张接班')
      expect(review.ok).toBe(true)
      expect(review.todo?.status).toBe('已确认')
    })
  })

  it('设备复核通过后恢复可使用，接班人再领到正常巡检', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限' })
    await completeCalibrationBatch(ids)

    // 先把复核阶段的待办领走，再复核设备：核验这批标样是否影响本台 → 通过
    expect(claimReviewTodo('DEVI-400', '张接班').ok).toBe(true)
    const r = reviewDevice('DEVI-400', true, '确认本台不受影响')
    expect(r.ok).toBe(true)
    expect(getCalibrationState(device('DEVI-400'))).toBe('可使用')

    // 复核通过后刷新待办：可使用设备对应一条巡检
    const d = device('DEVI-400')
    const { created } = ensureHandoverTodoForDevice(d, { refKey: 'BATCH-UT' })
    expect(created).toBe(true)
    const claim = claimTodoByDevice('DEVI-400', '张接班')
    expect(claim.ok).toBe(true)
    expect(claim.kind).toBe('巡检')
  })

  it('复核不通过维持待复核，仍禁止领取', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限' })
    await completeCalibrationBatch(ids)

    reviewDevice('DEVI-401', false, '偏差影响本台')
    expect(getCalibrationState(device('DEVI-401'))).toBe('待复核')
    const claim = claimTodoByDevice('DEVI-401', '张接班')
    expect(claim.ok).toBe(false)
  })

  it('种子数据中的 CAL-ZB40 合格 / CAL-ZB41 异常场景与规则一致', async () => {
    // 直接使用 seed.ts 里的真实编号
    const result = await runBatchAction('calibration', [4, 5], '完成核查')
    expect(result.applied).toBe(2)
    expect(result.alertIds).toHaveLength(1)

    const zb40 = device('DEVI-0040')
    const zb41 = device('DEVI-0041')
    expect(getCalibrationState(zb40)).toBe('待复核') // 自己合格但同批混异
    expect(getCalibrationState(zb41)).toBe('待复核') // 异常
    expect(String(zb40['核查依据'])).toContain('CAL-ZB40')
    expect(String(zb41['核查依据'])).toContain('CAL-ZB41')
  })
})

async function seedBatchAsync() {
  const s = seedBatch({ first: '合格', second: '异常-偏差超限' })
  await completeCalibrationBatch(s.ids)
}

// ============================================================
// 场景三：再发起一次原批次操作（幂等 + 其他批次不受影响）
// ============================================================
describe('场景三：重复发起同一批次', () => {
  it('第二次提交全部跳过，不新增报警与接班任务', async () => {
    const { ids, batchNo } = seedBatch({ first: '合格', second: '异常-偏差超限' })

    const first = await completeCalibrationBatch(ids)
    expect(first.applied).toBe(2)

    const alertCountBefore = allRows()['alert'].length
    const handoverCountBefore = allRows()['handover'].length

    const second = await completeCalibrationBatch(ids)
    expect(second.applied).toBe(0)
    expect(second.skipped).toBe(2)
    expect(second.alertIds).toHaveLength(0)
    expect(second.handoverIds).toHaveLength(0)

    expect(allRows()['alert'].length).toBe(alertCountBefore)
    expect(allRows()['handover'].length).toBe(handoverCountBefore)

    // 报警幂等：同一条异常核查直接再调也只保留一条
    const cal401 = allRows()['calibration'].find((r) => r.id === 401)!
    const alertAgain = checkCalibrationAndAlert(cal401)
    expect(alertAgain).not.toBeNull()
    expect(alertsForCal(401)).toHaveLength(1)

    void batchNo
  })

  it('其他批次不受影响：另一批合格设备仍可正常办理为可使用', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限', batchNo: 'BATCH-A' })
    await completeCalibrationBatch(ids)

    // 新增另一批，全部合格
    const otherDevices: EntryRow[] = [
      {
        id: 500, status: '已确认', pending: false, abnormal: false,
        设备编号: 'DEVI-500', 校准日期: '2026-11-01', 下次维护: '2027-01-01',
        校准状态: '待核查', 核查依据: '', 登记编号: 'DEVI-500', 负责人: '质控主管',
        生效版本: 'v1', 附注: '',
      },
    ]
    saveRows('device', [...allRows()['device'], ...otherDevices])
    const otherCal: EntryRow = {
      id: 500, status: '待确认', pending: true, abnormal: false,
      标样编号: 'CAL-500', 标样浓度: '50mg/L', 核查结果: '合格',
      批次编号: 'BATCH-B', 设备编号: 'DEVI-500', 登记编号: 'CAL-500',
      负责人: '质控主管', 生效版本: 'v1', 附注: '',
    }
    saveRows('calibration', [...allRows()['calibration'], otherCal])

    const r = await completeCalibrationBatch([500])
    expect(r.applied).toBe(1)
    expect(r.alertIds).toHaveLength(0)
    expect(getCalibrationState(device('DEVI-500'))).toBe('可使用')

    // 原批次设备状态没有被新批次改动
    expect(getCalibrationState(device('DEVI-401'))).toBe('待复核')
  })
})

// ============================================================
// 场景四：同一核查并发确认，处置只生效一次
// ============================================================
describe('场景四：并发确认幂等', () => {
  it('同一批核查并发提交两次，实际处置、报警、接班待办都只生成一次', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限' })

    const [r1, r2] = await Promise.all([
      completeCalibrationBatch(ids),
      completeCalibrationBatch(ids),
    ])

    // 两个调用复用同一次调度（同一个 Promise），回执一致
    expect(r1).toBe(r2)
    expect(r1.applied).toBe(2)

    // 实际落盘：核查状态只被流转一次，报警与接班待办都只生成一份
    const confirmed = allRows()['calibration'].filter((r) => r.status === '已确认')
    expect(confirmed).toHaveLength(2)
    expect(alertsForCal(401)).toHaveLength(1)
    expect(todosForDevice('DEVI-400')).toHaveLength(1)
    expect(todosForDevice('DEVI-401')).toHaveLength(1)
  })

  it('ensureHandoverTodoForDevice 对同设备同类型重复调用不重复建单', () => {
    seedBatch({ first: '合格', second: '合格' })
    const d = device('DEVI-400')
    const a = ensureHandoverTodoForDevice(d, { refKey: 'BATCH-UT' })
    const b = ensureHandoverTodoForDevice(d, { refKey: 'BATCH-UT' })
    expect(a.created).toBe(true)
    expect(b.created).toBe(false)
    expect(a.todo.id).toBe(b.todo.id)
    expect(findOpenTodo('DEVI-400', '巡检', 'BATCH-UT')?.id).toBe(a.todo.id)
  })
})

// ============================================================
// 场景五：原校准历史按设备原编号查回
// ============================================================
describe('场景五：校准历史追溯', () => {
  it('设备编号不被改写，全部历史核查可按原编号查回，且只含本设备', async () => {
    const { ids } = seedBatch({ first: '合格', second: '异常-偏差超限' })
    await completeCalibrationBatch(ids)

    const history400 = getCalibrationHistoryForDevice('DEVI-400')
    expect(history400.map((r) => r.id)).toEqual([400])
    const history401 = getCalibrationHistoryForDevice('DEVI-401')
    expect(history401.map((r) => r.id)).toEqual([401])

    // 设备原编号保持不变
    expect(device('DEVI-400')['设备编号']).toBe('DEVI-400')
  })

  it('applyCalibrationToDevice 找不到设备时安全返回 null', () => {
    const cal: EntryRow = {
      id: 999, status: '已确认', pending: false, abnormal: false,
      标样编号: 'CAL-999', 标样浓度: '10', 核查结果: '合格',
      批次编号: 'BATCH-X', 设备编号: 'DEVI-NOPE', 登记编号: 'CAL-999',
      负责人: 'qc', 生效版本: 'v1', 附注: '',
    }
    expect(applyCalibrationToDevice(cal, { batchHasAbnormal: false })).toBeNull()
  })
})

// ============================================================
// 场景六：批次汇总判定
// ============================================================
describe('批次结论汇总', () => {
  it('summarizeBatch 正确识别混批', () => {
    const rows = [
      { 核查结果: '合格' },
      { 核查结果: '异常-偏差超限' },
    ] as unknown as EntryRow[]
    const s = summarizeBatch(rows)
    expect(s.total).toBe(2)
    expect(s.passed).toBe(1)
    expect(s.abnormal).toBe(1)
    expect(s.batchHasAbnormal).toBe(true)
  })

  it('getBatchSummary 按批次编号聚合', () => {
    const s = seedBatch({ first: '合格', second: '合格' })
    const cal = allRows()['calibration'].find((r) => r.id === 400)!
    const summary = getBatchSummary(cal)
    expect(summary.batchHasAbnormal).toBe(false)
    expect(summary.total).toBe(2)
    void s
  })
})

// ============================================================
// 场景七：资源懒加载（未访问的设备复核页面不提前请求）
// ============================================================
describe('资源懒加载', () => {
  it('打开核查列表只触达 calibration 资源，不提前请求 device/handover', () => {
    resetResourceRegistry()
    const page = listEntries('calibration', {}, 1, 25)
    expect(page.items.length).toBeGreaterThan(0)
    expect(isResourceTouched('calibration')).toBe(true)
    expect(isResourceTouched('device')).toBe(false)
    expect(isResourceTouched('handover')).toBe(false)
    expect(touchedResources()).toEqual(['calibration'])
  })

  it('批量办理后才触达 device/alert/handover 资源', async () => {
    resetResourceRegistry()
    const s = seedBatch({ first: '合格', second: '异常-偏差超限' })
    resetResourceRegistry() // 造数触达先清零
    expect(isResourceTouched('device')).toBe(false)

    await runBatchAction('calibration', s.ids, '完成核查')

    expect(isResourceTouched('calibration')).toBe(true)
    expect(isResourceTouched('device')).toBe(true)
    expect(isResourceTouched('handover')).toBe(true)
    expect(isResourceTouched('alert')).toBe(true)
    // 无关模块始终没有被请求
    expect(isResourceTouched('plankton')).toBe(false)
    expect(isResourceTouched('sediment')).toBe(false)
  })

  it('resetRows 只影响指定模块，其他模块数据不动', () => {
    const beforeDevice = allRows()['device'].length
    resetRows('calibration')
    expect(allRows()['calibration'].length).toBe(SEED_ROWS['calibration'].length)
    expect(allRows()['device'].length).toBe(beforeDevice)
    void listRows
  })
})
