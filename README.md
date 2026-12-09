# 环境监测记录

登记流域监测点位与水质分析数据，管理样品流转与超标报警，生成监测月报。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 监测站点 | `station` | 监测站点 | 站点编号、所属流域、监测类型 |
| 水质记录 | `water` | 水质记录 | 采样点位、溶解氧值、浊度读数 |
| 噪声监测 | `noise` | 噪声监测 | 监测点位、分贝读数、监测时段 |
| 气体分析 | `air` | 气体分析 | 监测点位、二氧化硫、氮氧化物 |
| 土壤检测 | `soil` | 土壤检测 | 采样编号、有机质、重金属 |
| 巡查路径 | `patrol` | 巡查路径 | 起点编号、终点编号、路径长度 |
| 监测设备 | `device` | 监测设备 | 设备编号、校准日期、下次维护 |
| 分析报告 | `lab` | 分析报告 | 样本编号、检测指标、分析方法 |
| 现场照片 | `photo` | 现场照片 | 拍摄对象、拍摄时段、照片序号 |
| 流量测定 | `flow` | 流量测定 | 断面编号、流速读数、过流面积 |
| 浮游生物 | `plankton` | 浮游生物 | 采样编号、优势种群、密度计数 |
| 底泥记录 | `sediment` | 底泥记录 | 断面编号、泥层厚度、有机质值 |
| 超标报警 | `alert` | 超标报警 | 监测项目、超标倍数、通知对象 |
| 样品流转 | `transfer` | 样品流转 | 样品编号、接收单位、送样日期 |
| 标样核查 | `calibration` | 标样核查 | 标样编号、批次编号、设备编号、核查结果 |
| 监测月报 | `monthly` | 监测月报 | 统计月份、流域名称、达标率 |
| 班次交班 | `handover` | 班次交班 | 交班人员、接班人员、待办类型、关联设备 |
| 数据审核 | `audit` | 数据审核 | 审核编号、审核结论、审核日期 |

## 标样核查批量办理

标样核查支持多选记录后一次提交批量办理（`src/domain/calibration.ts` 的
`completeCalibrationBatch`），整条链路如下：

1. **批量确认**：勾选同一批次（`批次编号`）的多条核查一次提交，单条办理也走同一套编排。
2. **设备台账回写**：结论按真实设备编号回写到监测设备台账的「校准状态」「核查依据」，
   设备原编号不变，原校准历史始终可按原编号查回（`getCalibrationHistoryForDevice`）。
3. **同批混异保护**：同一批标样里只要有一条异常结论，整批发往设备的结论都按存疑处理——
   异常设备和「自己合格但同批混异」的设备都置为「待复核」，绝不能直接确认可使用；
   全批合格才置「可使用」。
4. **报警幂等**：异常结论按核查记录 id 去重生成一条超标报警，重放/并发不重复报警。
5. **校准状态驱动交班**：可使用设备生成「巡检」待办，待复核设备生成「复核」待办，
   同设备同类型同批次只保留一条未领取任务。接班人按真实设备编号领取：
   待复核设备不能领巡检，需先领取并办理复核（`reviewDevice`），复核通过恢复可使用后才能领巡检。
6. **并发与重放**：批次锁 + 行级在途锁保证同一核查并发确认只生效一次；再发起一次原批次时
   已确认记录全部跳过（applied=0），不新增报警/待办，其他批次不受影响。

### 性能与资源懒加载

- 列表分页（默认每页 25 条），4000 条核查记录也只渲染当前页 DOM。
- 资源按模块懒加载（`src/data/resources.ts`）：打开核查列表只获取 calibration 资源，
  未访问的设备复核页面不会提前请求；访问轨迹在会话内累计并挂到
  `window.__enviroResources`，可在浏览器控制台核对。
- Chromium 端到端与长任务测量：先 `npm run dev`，再 `npm run perf:e2e`
  （零依赖 CDP 脚本 `scripts/perf-e2e.mjs`）。实测 4000 条记录下正常批量办理
  单批主线程 TaskDuration 约 7~8ms，无超过 50ms 的长任务（需求阈值：正常办理 ≤70ms，
  首笔不超过基线曾出现的 98ms 量级）。最近一次结果见 `scripts/perf-e2e-result.json`。

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `enviro-monitor-desk:entries` 这一项，或调用 `resetModule(模块)`。
