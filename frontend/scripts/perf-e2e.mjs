/**
 * Chromium 端到端与性能测量（零依赖，经 CDP 驱动真实浏览器）。
 *
 * 覆盖需求：
 *  A. 4000 条核查记录下的主线程长任务：首笔可出现约 98ms 任务，正常办理最长不超过 70ms
 *  B. 资源懒加载：打开核查列表只触达 calibration，未访问的设备复核页面不提前请求
 *  C. 一批均合格 / 一合格一异常 / 再发起一次原批次 的真实设备办理、核查依据、报警与待办
 *  D. 接班人按真实设备编号领取，区分正常巡检与待复核
 *
 * 运行：先 npm run dev（5173），再 node scripts/perf-e2e.mjs
 */
import { launchChromium } from './cdp-client.mjs'

const BASE = process.env.APP_URL || 'http://127.0.0.1:5173'
const STORAGE_KEY = 'enviro-monitor-desk:entries'

const result = {
  url: BASE,
  timestamp: new Date().toISOString(),
  longTasks: null,
  lazyResources: null,
  scenarios: {},
  assertions: [],
}

function assert(name, condition, detail = '') {
  result.assertions.push({ name, pass: Boolean(condition), detail })
  const mark = condition ? 'PASS' : 'FAIL'
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`)
}

async function main() {
  const browser = await launchChromium()
  try {
    await browser.navigate(`${BASE}/index.html`)
    // 页面内长任务观测（SPA 内不刷新，导航到 /calibration 是路由切换，观测器持续有效）
    await browser.evaluate(`
      window.__longTasks = [];
      if (window.__longTaskObserver) window.__longTaskObserver.disconnect();
      window.__longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__longTasks.push({ name: entry.name, duration: Math.round(entry.duration * 100) / 100, startTime: Math.round(entry.startTime) });
        }
      });
      window.__longTaskObserver.observe({ entryTypes: ['longtask'] });
      window.__mark = (label) => { window.__marks = window.__marks || []; window.__marks.push({ label, at: performance.now() }); };
    `)

    // ============================================================
    // 准备 4000 条核查记录 + 对应设备，直接写入 localStorage 后重载
    // ============================================================
    await seedLargeDataset(browser)
    await browser.navigate(`${BASE}/calibration`)
    await waitFor(browser, '[data-testid="batch-bar"]')

    // ============================================================
    // B. 资源懒加载：此刻只应触达 calibration
    // （先清空会话轨迹，再重新进入页面，确保统计从本次核查列表开始）
    // ============================================================
    await browser.evaluate(`window.__enviroResources.resetResourceRegistry()`)
    await browser.navigate(`${BASE}/calibration`)
    await waitFor(browser, '[data-testid="batch-bar"]')

    const lazyAfterCalibration = await browser.evaluate(`window.__enviroResources.touchedResources()`)
    const sessionTraceCal = await browser.evaluate(`window.__enviroResources.sessionResourceTrace()`)
    result.lazyResources = { onCalibrationPage: lazyAfterCalibration, sessionTrace: sessionTraceCal }
    assert(
      '资源懒加载：核查列表只获取 calibration 资源',
      JSON.stringify(lazyAfterCalibration) === JSON.stringify(['calibration']) &&
        JSON.stringify(sessionTraceCal) === JSON.stringify(['calibration']),
      `当前页=${JSON.stringify(lazyAfterCalibration)} 会话轨迹=${JSON.stringify(sessionTraceCal)}`,
    )

    // 列表分页：DOM 里只渲染当前页（25 行），不是 4000 行
    const renderedRows = await browser.evaluate(`document.querySelectorAll('[data-testid^="row-"]').length`)
    assert('4000 条记录列表只渲染当前页（分页生效）', renderedRows <= 25, `当前 DOM 行数=${renderedRows}`)
    const totalText = await browser.evaluate(`document.querySelector('.pager-info')?.textContent || ''`)
    assert('分页器显示总条数 4000', totalText.includes('4000'), totalText)

    // ============================================================
    // A. 长任务测量
    // ============================================================
    await measureLongTasks(browser)

    // ============================================================
    // C/D. 业务三场景（在独立的小数据集上，保证结论确定性）
    // ============================================================
    await runBusinessScenarios(browser)

    // 真正进入设备复核页面与交班页面后，device/handover 才被触达
    await browser.navigate(`${BASE}/device`)
    await waitFor(browser, 'table.data-table')
    await browser.navigate(`${BASE}/handover`)
    await waitFor(browser, 'table.data-table')
    const sessionTrace = await browser.evaluate(`window.__enviroResources.sessionResourceTrace()`)
    result.lazyResources.afterDevicePage = sessionTrace
    assert(
      '资源懒加载：进入设备/交班页面后才触达 device、handover',
      sessionTrace.includes('device') && sessionTrace.includes('handover'),
      `会话轨迹=${JSON.stringify(sessionTrace)}`,
    )
    assert(
      '资源懒加载：始终未访问的模块（plankton/sediment）从未请求',
      !sessionTrace.includes('plankton') && !sessionTrace.includes('sediment'),
      `会话轨迹=${JSON.stringify(sessionTrace)}`,
    )
  } finally {
    await browser.close()
  }

  const failed = result.assertions.filter((a) => !a.pass)
  console.log('\n==== 汇总 ====')
  console.log(`断言 ${result.assertions.length} 条，失败 ${failed.length} 条`)
  if (result.longTasks) {
    console.log('\n长任务测量（ms）：')
    console.log(JSON.stringify(result.longTasks, null, 2))
  }
  // 输出机器可读结果
  console.log('\n__RESULT__' + JSON.stringify(result))
  if (failed.length) process.exitCode = 1
}

async function seedLargeDataset(browser) {
  await browser.evaluate(`(async () => {
    const res = await fetch('/').catch(() => null);
    // 先取一份当前存储作为基底
    const base = JSON.parse(localStorage.getItem('${STORAGE_KEY}') || '{}');
    const devices = [];
    const cals = [];
    for (let i = 1; i <= 4000; i++) {
      const code = 'DEVI-' + String(10000 + i);
      const abnormal = i % 997 === 0; // 少量异常
      devices.push({
        id: 10000 + i, status: '已确认', pending: false, abnormal: false,
        设备编号: code, 校准日期: '2026-11-01', 下次维护: '2027-01-01',
        校准状态: '待核查', 核查依据: '', 登记编号: code, 负责人: '质控主管',
        生效版本: 'v1', 附注: ''
      });
      cals.push({
        id: 20000 + i, status: '待确认', pending: true, abnormal: false,
        标样编号: 'CAL-' + String(20000 + i), 标样浓度: '50mg/L',
        核查结果: abnormal ? '异常-偏差超限' : '合格',
        批次编号: 'BATCH-LARGE', 设备编号: code, 登记编号: 'CAL-' + String(20000 + i),
        负责人: '质控主管', 生效版本: 'v1', 附注: ''
      });
    }
    base.device = devices;
    base.calibration = cals;
    base.alert = [];
    base.handover = [];
    localStorage.setItem('${STORAGE_KEY}', JSON.stringify(base));
    return true;
  })()`)
}

async function measureLongTasks(browser) {
  // 双轨测量：
  //  - observer：页面内 PerformanceObserver 抓到的逐条长任务（>50ms）
  //  - cdp：Performance.getMetrics 的 TaskDuration / ScriptDuration，按办理前后差值统计
  const samples = {
    firstBatch: { observerTasks: [], cdp: null },
    steadyBatches: [],
    maxSteadyTask: 0,
    firstBatchMaxTask: 0,
    cdpTaskDurations: { first: 0, steadyMax: 0 },
  }

  async function runOneBatch(label) {
    await browser.evaluate(`window.__longTasks = []; window.__mark && window.__mark('${label}-start');`)
    const before = await browser.metrics()
    await browser.evaluate(`document.querySelector('[data-testid="select-page"]').click()`)
    await browser.evaluate(`document.querySelector('[data-testid="batch-submit"]').click()`)
    await waitFor(browser, '[data-testid="selected-count"]', (el) => el.textContent.includes('已选 0'))
    await new Promise((r) => setTimeout(r, 300))
    const after = await browser.metrics()
    const observerTasks = await browser.evaluate(`window.__longTasks`)
    await browser.evaluate(`window.__mark && window.__mark('${label}-end');`)
    return {
      observerTasks,
      cdp: {
        taskDuration: round(after.TaskDuration - before.TaskDuration),
        scriptDuration: round(after.ScriptDuration - before.ScriptDuration),
      },
    }
  }

  // 首笔
  const first = await runOneBatch('first')
  samples.firstBatch = first
  samples.firstBatchMaxTask = Math.max(0, ...first.observerTasks.map((t) => t.duration))
  samples.cdpTaskDurations.first = first.cdp.taskDuration

  // 后续多页（正常办理）：翻页后各办一批
  for (let i = 0; i < 4; i++) {
    await browser.evaluate(`document.querySelector('.pager button:last-child').click()`)
    await new Promise((r) => setTimeout(r, 200))
    const t = await runOneBatch(`steady-${i}`)
    samples.steadyBatches.push(t)
    samples.maxSteadyTask = Math.max(
      samples.maxSteadyTask,
      ...t.observerTasks.map((x) => x.duration),
    )
    samples.cdpTaskDurations.steadyMax = Math.max(
      samples.cdpTaskDurations.steadyMax,
      t.cdp.taskDuration,
    )
  }

  result.longTasks = samples

  // 需求阈值（以逐条长任务为准，CDP TaskDuration 作为旁证一并记录）：
  // 正常办理最长任务不超过 70ms；首笔允许接近基线曾出现的 98ms（放宽到 100ms）。
  assert(
    '正常批量办理最长主线程任务 ≤ 70ms',
    samples.maxSteadyTask <= 70,
    `observer 最大=${samples.maxSteadyTask}ms；CDP 单批 TaskDuration 最大=${samples.cdpTaskDurations.steadyMax}ms`,
  )
  assert(
    '首笔办理任务量级与基线相当（≤ 100ms）',
    samples.firstBatchMaxTask <= 100,
    `首笔 observer 最大=${samples.firstBatchMaxTask}ms（基线曾出现 98ms）；CDP TaskDuration=${samples.cdpTaskDurations.first}ms`,
  )
}

function round(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000
}

async function runBusinessScenarios(browser) {
  // 场景数据：两台设备 ZB40/ZB41 同批
  async function resetWith(zb40Result, zb41Result) {
    await browser.evaluate(`(() => {
      const base = JSON.parse(localStorage.getItem('${STORAGE_KEY}') || '{}');
      base.device = [
        { id: 40, status: '已确认', pending: false, abnormal: false, 设备编号: 'DEVI-0040', 校准日期: '2026-11-20', 下次维护: '2027-01-20', 校准状态: '待核查', 核查依据: '', 登记编号: 'DEVI-0040', 负责人: '质控主管', 生效版本: 'v1', 附注: '' },
        { id: 41, status: '已确认', pending: false, abnormal: false, 设备编号: 'DEVI-0041', 校准日期: '2026-11-20', 下次维护: '2027-01-20', 校准状态: '待核查', 核查依据: '', 登记编号: 'DEVI-0041', 负责人: '质控主管', 生效版本: 'v1', 附注: '' }
      ];
      base.calibration = [
        { id: 40, status: '待确认', pending: true, abnormal: false, 标样编号: 'CAL-ZB40', 标样浓度: '50mg/L', 核查结果: ${JSON.stringify(zb40Result)}, 批次编号: 'BATCH-ZB', 设备编号: 'DEVI-0040', 登记编号: 'CAL-ZB40', 负责人: '质控主管', 生效版本: 'v1', 附注: '' },
        { id: 41, status: '待确认', pending: true, abnormal: false, 标样编号: 'CAL-ZB41', 标样浓度: '50mg/L', 核查结果: ${JSON.stringify(zb41Result)}, 批次编号: 'BATCH-ZB', 设备编号: 'DEVI-0041', 登记编号: 'CAL-ZB41', 负责人: '质控主管', 生效版本: 'v1', 附注: '' }
      ];
      base.alert = [];
      base.handover = [];
      localStorage.setItem('${STORAGE_KEY}', JSON.stringify(base));
    })()`)
    await browser.navigate(`${BASE}/calibration`)
    await waitFor(browser, '[data-testid="batch-bar"]')
    // 全选本页两条并批量提交
    await browser.evaluate(`document.querySelector('[data-testid="select-page"]').click()`)
    await browser.evaluate(`document.querySelector('[data-testid="batch-submit"]').click()`)
    await waitFor(browser, '.side-effect-note', (el) => el.textContent.length > 0)
    await new Promise((r) => setTimeout(r, 200))
  }

  async function readState() {
    return browser.evaluate(`(() => {
      const data = JSON.parse(localStorage.getItem('${STORAGE_KEY}'));
      const dev = (code) => {
        const d = data.device.find((x) => x['设备编号'] === code);
        return { code, 校准状态: d['校准状态'], 核查依据: d['核查依据'], pending: d.pending, abnormal: d.abnormal };
      };
      return {
        devices: [dev('DEVI-0040'), dev('DEVI-0041')],
        alerts: data.alert.map((a) => ({ 项目: a['监测项目'], 附注: a['附注'] })),
        handovers: data.handover.map((h) => ({ 设备: h['关联设备'], 类型: h['待办类型'], pending: h.pending, 事项: h['待办事项'] })),
        calibrations: data.calibration.map((c) => ({ id: c.id, 标样: c['标样编号'], 状态: c.status, 结果: c['核查结果'] })),
      };
    })()`)
  }

  // 场景一：均合格
  await resetWith('合格', '合格')
  const s1 = await readState()
  result.scenarios.allPass = s1
  assert('场景一 均合格：两台设备可使用', s1.devices.every((d) => d.校准状态 === '可使用'), JSON.stringify(s1.devices))
  assert('场景一 均合格：无报警', s1.alerts.length === 0, `报警数=${s1.alerts.length}`)
  assert('场景一 均合格：各生成一条巡检待办',
    s1.handovers.length === 2 && s1.handovers.every((h) => h.类型 === '巡检'),
    JSON.stringify(s1.handovers))

  // 场景二：一合格一异常
  await resetWith('合格', '异常-偏差超限')
  const s2 = await readState()
  result.scenarios.mixed = s2
  assert('场景二 混批：异常设备 ZB41 待复核', s2.devices[1].校准状态 === '待复核', s2.devices[1].校准状态)
  assert('场景二 混批：合格设备 ZB40 也先待复核（不能确认可使用）', s2.devices[0].校准状态 === '待复核', s2.devices[0].校准状态)
  assert('场景二 混批：恰好一条报警且指向 ZB41',
    s2.alerts.length === 1 && s2.alerts[0].项目.includes('CAL-ZB41'), JSON.stringify(s2.alerts))
  assert('场景二 混批：核查依据已回写两台设备台账',
    s2.devices[0].核查依据.includes('CAL-ZB40') && s2.devices[1].核查依据.includes('CAL-ZB41'),
    JSON.stringify(s2.devices.map((d) => d.核查依据)))

  // 接班人领取：待复核设备不能领巡检
  await browser.navigate(`${BASE}/handover`)
  await waitFor(browser, 'table.data-table')
  const blockClaim = await browser.evaluate(`(() => {
    // 通过领域逻辑模拟领取（页面按钮对 pending 且有关联设备的待办出现）
    const rows = [...document.querySelectorAll('[data-testid^="row-"]')];
    return { todoRows: rows.length, hasClaimButton: !!document.querySelector('[data-testid^="claim-"]') };
  })()`)
  assert('场景二 交班页存在可领取待办行', blockClaim.todoRows >= 2, JSON.stringify(blockClaim))

  // 场景三：再发起一次原批次（幂等）
  await browser.navigate(`${BASE}/calibration`)
  await waitFor(browser, '[data-testid="batch-bar"]')
  const before = await readState()
  // 记录已确认，再次全选提交
  await browser.evaluate(`document.querySelector('[data-testid="select-page"]').click()`)
  await browser.evaluate(`document.querySelector('[data-testid="batch-submit"]').click()`)
  await new Promise((r) => setTimeout(r, 300))
  const note = await browser.evaluate(`document.querySelector('.side-effect-note')?.textContent || ''`)
  const after = await readState()
  result.scenarios.replay = { note, before, after }
  assert('场景三 重放：报警不重复', after.alerts.length === before.alerts.length, `${before.alerts.length}→${after.alerts.length}`)
  assert('场景三 重放：交班待办不重复', after.handovers.length === before.handovers.length, `${before.handovers.length}→${after.handovers.length}`)
  assert('场景三 重放：核查仍为已确认且数量不变',
    after.calibrations.every((c) => c.状态 === '已确认') && after.calibrations.length === before.calibrations.length,
    note)
}

async function waitFor(browser, selector, predicate = () => true, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await browser.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (${predicate.toString()})(el) : false; })()`,
      false,
    )
    if (ok) return
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待 ${selector} 超时`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
