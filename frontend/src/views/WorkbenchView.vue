<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
        <button
          v-if="hasCrossModules"
          class="btn"
          data-testid="toggle-cross"
          type="button"
          @click="showCrossPanel = !showCrossPanel"
        >
          {{ showCrossPanel ? '收起' : '展开' }}关联数据
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <!-- 跨模块关联面板：只有手动展开才获取关联模块资源 -->
    <div v-if="showCrossPanel && crossModules.length > 0" class="cross-panel" data-testid="cross-panel">
      <h4>跨模块关联数据</h4>
      <div v-for="mod in crossModules" :key="mod.moduleKey" class="cross-section">
        <h5>{{ mod.label }} ({{ mod.rows.length }} 条)</h5>
        <table v-if="mod.rows.length > 0" class="data-table compact">
          <thead>
            <tr>
              <th v-for="col in mod.columns" :key="col">{{ col }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in mod.rows.slice(0, 5)" :key="i">
              <td v-for="col in mod.columns" :key="col">{{ r[col] ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cross-empty">暂无关联数据</p>
      </div>
    </div>

    <form class="filter-bar" @submit.prevent="reload(1)">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <!-- 批量办理栏：多选核查记录后一次提交 -->
    <div v-if="supportsBatch" class="batch-bar" data-testid="batch-bar">
      <label class="batch-select-all">
        <input
          type="checkbox"
          data-testid="select-page"
          :checked="pageAllSelected"
          :indeterminate="pageSomeSelected && !pageAllSelected"
          @change="togglePageSelection"
        />
        本页全选
      </label>
      <span class="batch-count" data-testid="selected-count">已选 {{ selectedIds.size }} 条（跨页保留）</span>
      <button
        class="btn primary"
        data-testid="batch-submit"
        type="button"
        :disabled="batchRunning || selectedIds.size === 0"
        @click="submitBatch"
      >
        {{ batchRunning ? '批量提交中…' : `批量${batchAction}（${selectedIds.size}）` }}
      </button>
      <button class="btn ghost" type="button" :disabled="selectedIds.size === 0" @click="selectedIds.clear()">
        清空选择
      </button>
    </div>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-if="supportsBatch" class="col-check">选择</th>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="row in rows"
          :key="String(row.id)"
          :data-testid="`row-${row.id}`"
          :data-status="String(row.status)"
        >
          <td v-if="supportsBatch" class="col-check">
            <input
              type="checkbox"
              :data-testid="`select-row-${row.id}`"
              :value="Number(row.id)"
              v-model="selectedRowValues"
            />
          </td>
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runActionWithSideEffect(action, row)"
            >
              {{ action }}
            </button>
            <button
              v-if="meta.key === 'handover' && row.pending && String(row['关联设备'])"
              class="link"
              type="button"
              :data-testid="`claim-${row.id}`"
              @click="claimRow(row)"
            >
              领取
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + (supportsBatch ? 2 : 1)" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <!-- 分页：4000 条记录也只渲染当前页，主线程不被长列表拖住 -->
    <nav v-if="totalPages > 1" class="pager" data-testid="pager">
      <button class="btn" type="button" :disabled="page === 1" @click="reload(page - 1)">上一页</button>
      <span class="pager-info">第 {{ page }} / {{ totalPages }} 页，共 {{ total }} 条</span>
      <button class="btn" type="button" :disabled="page >= totalPages" @click="reload(page + 1)">下一页</button>
    </nav>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="sideEffectNote" class="side-effect-note">{{ sideEffectNote }}</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

import {
  createEntry,
  DEFAULT_PAGE_SIZE,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
  runBatchAction,
} from '@/api/local-service'
import type { EntryRow } from '@/data/types'
import { allRows } from '@/data/local-store'
import { touchResource } from '@/data/resources'

// 跨模块消费者
import { getWaterRecordsForStation, getAirRecordsForStation, getNoiseRecordsForStation, getPatrolPathsForStation, getAlertSummaryForStation, getDevicesForStation } from '@/domain/station'
import { submitWaterWithAlertCheck } from '@/domain/water'
import { checkNoiseAndAlert } from '@/domain/noise'
import { checkAirAndAlert } from '@/domain/air'
import { createAuditForLabReport } from '@/domain/lab'
import { sectionMonitoringSnapshot } from '@/domain/flow'
import { buildSampleTrace, suggestCalibrationForSample } from '@/domain/transfer'
import { createHandoverTodoForOverdueDevice, reviewDevice } from '@/domain/device'
import { createHandoverOnAlertConfirm } from '@/domain/alert'
import { createAuditOnMonthlyConfirm } from '@/domain/monthly'
import { claimReviewTodo, claimTodoByDevice, generateHandoverPatrolReminder } from '@/domain/handover'
import { rejectAuditAndRevert } from '@/domain/audit'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = DEFAULT_PAGE_SIZE
const errorMessage = ref('')
const sideEffectNote = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const showCrossPanel = ref(false)

// 批量办理：目前标样核查支持多选一次提交，选择跨页保留
const supportsBatch = computed(() => props.moduleKey === 'calibration')
const batchAction = computed(() => (props.moduleKey === 'calibration' ? '完成核查' : meta.actions[0]))
const selectedIds = ref<Set<number>>(new Set())
const batchRunning = ref(false)
// v-model 绑定的复选框值（当前页），与 selectedIds 双向同步
const selectedRowValues = ref<number[]>([])

const pageAllSelected = computed(
  () => rows.value.length > 0 && rows.value.every((r) => selectedIds.value.has(Number(r.id))),
)
const pageSomeSelected = computed(() => rows.value.some((r) => selectedIds.value.has(Number(r.id))))

watch(selectedRowValues, (values) => {
  const pageIds = new Set(rows.value.map((r) => Number(r.id)))
  const next = new Set(selectedIds.value)
  for (const id of pageIds) next.delete(id)
  for (const id of values) next.add(id)
  selectedIds.value = next
})

watch(rows, () => {
  selectedRowValues.value = rows.value
    .map((r) => Number(r.id))
    .filter((id) => selectedIds.value.has(id))
})

function togglePageSelection() {
  const pageIds = rows.value.map((r) => Number(r.id))
  const next = new Set(selectedIds.value)
  if (pageAllSelected.value) {
    for (const id of pageIds) next.delete(id)
  } else {
    for (const id of pageIds) next.add(id)
  }
  selectedIds.value = next
  selectedRowValues.value = pageIds.filter((id) => next.has(id))
}

async function submitBatch() {
  if (selectedIds.value.size === 0) return
  batchRunning.value = true
  errorMessage.value = ''
  try {
    const ids = [...selectedIds.value]
    const result = await runBatchAction(props.moduleKey, ids, batchAction.value)
    sideEffectNote.value = result.message
    if (!result.ok) errorMessage.value = result.message
    selectedIds.value = new Set()
    selectedRowValues.value = []
    await reload(page.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '批量办理失败'
  } finally {
    batchRunning.value = false
  }
}

// 跨模块关联
const hasCrossModules = computed(() => {
  return ['station', 'patrol', 'flow', 'transfer', 'handover'].includes(props.moduleKey)
})

const crossModules = ref<Array<{ moduleKey: string; label: string; columns: string[]; rows: EntryRow[] }>>([])

function buildCrossPanelData() {
  crossModules.value = []
  const data = allRows()

  if (props.moduleKey === 'station') {
    // 选取第一条已确认站点
    const confirmedStation = rows.value.find((r) => r.status === '已确认')
    if (confirmedStation) {
      const code = String(confirmedStation['站点编号'] || '')
      crossModules.value = [
        {
          moduleKey: 'water',
          label: '关联水质记录',
          columns: ['采样点位', '溶解氧值', '浊度读数', 'status'],
          rows: getWaterRecordsForStation(code),
        },
        {
          moduleKey: 'air',
          label: '关联气体分析',
          columns: ['监测点位', '二氧化硫', '氮氧化物', 'status'],
          rows: getAirRecordsForStation(code),
        },
        {
          moduleKey: 'noise',
          label: '关联噪声监测',
          columns: ['监测点位', '分贝读数', '监测时段', 'status'],
          rows: getNoiseRecordsForStation(code),
        },
        {
          moduleKey: 'patrol',
          label: '关联巡查路径',
          columns: ['起点编号', '终点编号', '路径长度', 'status'],
          rows: getPatrolPathsForStation(code),
        },
        {
          moduleKey: 'device',
          label: '关联监测设备',
          columns: ['设备编号', '校准日期', '下次维护', 'status'],
          rows: getDevicesForStation(code),
        },
      ]
      const alertSummary = getAlertSummaryForStation(code)
      if (alertSummary.total > 0) {
        crossModules.value.push({
          moduleKey: 'alert',
          label: `超标报警汇总 (共${alertSummary.total}条)`,
          columns: [],
          rows: [],
        })
      }
    }
  } else if (props.moduleKey === 'patrol') {
    const confirmedPatrol = rows.value.find((r) => r.status === '已确认')
    if (confirmedPatrol) {
      const start = String(confirmedPatrol['起点编号'] || '')
      const end = String(confirmedPatrol['终点编号'] || '')
      crossModules.value = [
        {
          moduleKey: 'water',
          label: '路径覆盖水质记录',
          columns: ['采样点位', '溶解氧值', '浊度读数', 'status'],
          rows: (data['water'] || []).filter((r) => {
            const pt = String(r['采样点位'] || '')
            return pt.includes(start) || pt.includes(end)
          }),
        },
      ]
    }
  } else if (props.moduleKey === 'flow') {
    const confirmedFlow = rows.value.find((r) => r.status === '已确认')
    if (confirmedFlow) {
      const section = String(confirmedFlow['断面编号'] || '')
      const snap = sectionMonitoringSnapshot(section)
      crossModules.value = [
        {
          moduleKey: 'summary',
          label: `断面 ${section} 综合监测`,
          columns: [],
          rows: [],
        },
      ]
      void snap
    }
  } else if (props.moduleKey === 'transfer') {
    const confirmedTransfer = rows.value.find((r) => r.status === '已确认')
    if (confirmedTransfer) {
      const sampleCode = String(confirmedTransfer['样品编号'] || '')
      const trace = buildSampleTrace(sampleCode)
      crossModules.value = [
        {
          moduleKey: 'trace',
          label: `样品 ${sampleCode} 追溯链路 (${trace.totalTransferSteps}步流转)`,
          columns: [],
          rows: [],
        },
      ]
    }
  } else if (props.moduleKey === 'handover') {
    const handover = rows.value[rows.value.length - 1]
    if (handover) {
      const person = String(handover['交班人员'] || '')
      // 展开时才获取设备/报警/审核资源，不提前请求
      touchResource('device', 'cross-handover')
      touchResource('alert', 'cross-handover')
      touchResource('audit', 'cross-handover')
      crossModules.value = [
        {
          moduleKey: 'device',
          label: `可领取设备（按真实设备编号）`,
          columns: ['设备编号', '校准状态', '核查依据', 'status'],
          rows: allRows()['device'].filter((d) => String(d['负责人']).includes(person) || d.pending),
        },
      ]
    }
  }
}

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function resetFilters() {
  filters.value = {}
  void reload(1)
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload(1)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runActionWithSideEffect(action: string, row: EntryRow) {
  errorMessage.value = ''
  sideEffectNote.value = ''
  try {
    // 标样核查的「完成核查」统一走批量编排：单条也享受幂等、并发锁与设备/交班回写
    if (props.moduleKey === 'calibration' && action === '完成核查') {
      const result = await runBatchAction('calibration', [Number(row.id)], '完成核查')
      sideEffectNote.value = result.message
      if (!result.ok) errorMessage.value = result.message
      await reload(page.value)
      return
    }

    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)

    // 执行跨模块副作用
    const note = applyCrossModuleSideEffect(action, row)
    if (note) sideEffectNote.value = note

    await reload(page.value)
    if (showCrossPanel.value) buildCrossPanelData()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

/** 接班人按真实设备编号领取：可使用→正常巡检，待复核→引导先领复核。 */
async function claimRow(row: EntryRow) {
  errorMessage.value = ''
  const deviceCode = String(row['关联设备'] || '')
  const kind = String(row['待办类型'] || '')
  const receiver = '接班人'
  if (kind === '复核') {
    const r = claimReviewTodo(deviceCode, receiver)
    sideEffectNote.value = r.message
    // 领走复核任务后，可直接在此办理设备复核（默认通过：核验这批标样不影响本台）
    if (r.ok) {
      const review = reviewDevice(deviceCode, true, '接班复核确认本台不受本批标样影响')
      sideEffectNote.value = `${r.message}；${review.message}`
    }
  } else {
    const r = claimTodoByDevice(deviceCode, receiver)
    sideEffectNote.value = r.message
    if (!r.ok) errorMessage.value = r.message
  }
  await reload(page.value)
}

function applyCrossModuleSideEffect(action: string, row: EntryRow): string {
  const notes: string[] = []

  // 水质记录提交确认 → 触发超标报警检查
  if (props.moduleKey === 'water' && action === '提交确认') {
    const { alert } = submitWaterWithAlertCheck(row)
    if (alert) notes.push(`自动生成超标报警 #${alert.id}`)
  }

  // 噪声监测提交确认 → 触发噪声报警
  if (props.moduleKey === 'noise' && action === '提交确认') {
    const alert = checkNoiseAndAlert(row)
    if (alert) notes.push(`噪声超标，已生成报警 #${alert.id}`)
  }

  // 气体分析提交确认 → 触发空气质控报警
  if (props.moduleKey === 'air' && action === '提交确认') {
    const alert = checkAirAndAlert(row)
    if (alert) notes.push(`气体超标，已生成报警 #${alert.id}`)
  }

  // 分析报告生成 → 触发审核
  if (props.moduleKey === 'lab' && action === '生成报告') {
    const audit = createAuditForLabReport(row)
    if (audit) notes.push(`已生成审核任务 #${audit.id}`)
  }

  // 监测月报提交 → 触发审核
  if (props.moduleKey === 'monthly' && action === '提交月报') {
    const audit = createAuditOnMonthlyConfirm(row)
    if (audit) notes.push(`已生成审核任务 #${audit.id}`)
  }

  // 超标报警确认 → 生成班次交班（幂等去重）
  if (props.moduleKey === 'alert' && action === '发出报警') {
    const todo = createHandoverOnAlertConfirm(row)
    if (todo) notes.push(`已生成交班待办 #${todo.id}`)
  }

  // 样品流转确认 → 生成标样核查建议
  if (props.moduleKey === 'transfer' && action === '提交确认') {
    const sampleCode = String(row['样品编号'] || '')
    const cal = suggestCalibrationForSample(sampleCode)
    if (cal) notes.push(`建议标样核查 #${cal.id}`)
  }

  // 设备确认 → 检测过期生成交班
  if (props.moduleKey === 'device' && action === '提交确认') {
    createHandoverTodoForOverdueDevice(row)
    const overdue = new Date(String(row['下次维护'] || '')).getTime() < Date.now()
    if (overdue) notes.push(`设备已过期，自动生成交班待办`)
  }

  // 审核不通过 → 撤回关联记录
  if (props.moduleKey === 'audit' && action === '提交审核') {
    const { revertCount } = rejectAuditAndRevert(row)
    if (revertCount > 0) notes.push(`审核不通过，已撤回 ${revertCount} 条关联记录`)
  }

  // 班次交班确认 → 生成巡检提醒
  if (props.moduleKey === 'handover' && action === '确认交班') {
    const { message } = generateHandoverPatrolReminder(row)
    notes.push(message)
  }

  return notes.join('；')
}

let requestNumber = 0
async function reload(targetPage = page.value) {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value, targetPage, pageSize)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    page.value = payload.page
    if (showCrossPanel.value) buildCrossPanelData()
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

watch(showCrossPanel, (val) => {
  if (val) buildCrossPanelData()
})

onMounted(() => reload(1))
</script>
