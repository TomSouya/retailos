<script setup>
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { fetchInventoryHealth } from '@/api/client'
import { formatCompact, formatCurrency, formatNumber } from '@/utils/format'

const BaseChart = defineAsyncComponent(
  () => import('@/components/BaseChart.vue'),
)

const props = defineProps({
  range: { type: String, default: 'month' },
  year: { type: [String, Number], default: undefined },
})

const BAND_COLOR = {
  healthy: '#0b8a5f',
  watch: '#a86600',
  risk: '#c4321f',
}
const BAND_LABEL = { healthy: '健康', watch: '关注', risk: '风险' }

const data = ref(null)
const loading = ref(false)
const error = ref('')
const selectedId = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    const params = { range: props.range }
    if (props.year) params.year = String(props.year)
    data.value = await fetchInventoryHealth(params)
  } catch (nextError) {
    error.value = nextError.message || '库存健康度加载失败'
    data.value = null
  } finally {
    loading.value = false
  }
}

onMounted(load)
watch(() => [props.range, props.year], load)

const rows = computed(() => data.value?.stores || [])
const coverage = computed(
  () =>
    data.value?.coverage || {
      storesInScope: 0,
      storesWithInventory: 0,
      storesWithSales: 0,
      complete: false,
    },
)
const totals = computed(() => data.value?.totals || {})
const plottable = computed(() => rows.value.filter((row) => row.turnoverDays !== null))
const maxInventoryValue = computed(() =>
  Math.max(...plottable.value.map((row) => Number(row.inventoryValue) || 0), 1),
)

const selected = computed(
  () => rows.value.find((row) => row.storeId === selectedId.value) || null,
)

// 按低库存数量排序，让最需要处理的情况排前面
const attentionRows = computed(() =>
  [...rows.value]
    .sort(
      (a, b) =>
        b.outOfStockCount - a.outOfStockCount ||
        b.lowStockCount - a.lowStockCount ||
        b.inventoryValue - a.inventoryValue,
    )
    .slice(0, 5),
)

const chartOption = computed(() => ({
  color: [BAND_COLOR.healthy, BAND_COLOR.watch, BAND_COLOR.risk],
  tooltip: {
    trigger: 'item',
    backgroundColor: '#0b0f17',
    borderWidth: 0,
    padding: [8, 10],
    textStyle: { color: '#f5f7fa', fontSize: 11 },
    formatter: (params) => {
      const row = params.data?.store
      if (!row) return ''
      return [
        `<strong>${row.storeName}</strong> · ${row.region}`,
        `周转天数：${row.turnoverDays} 天`,
        `售罄率：${row.sellThrough}%`,
        `库存金额：${formatCurrency(row.inventoryValue)}`,
        `风险：${BAND_LABEL[row.riskBand] || row.riskBand}`,
      ].join('<br/>')
    },
  },
  grid: { left: 8, right: 20, top: 18, bottom: 8, containLabel: true },
  xAxis: {
    type: 'value',
    name: '周转天数 →',
    nameLocation: 'middle',
    nameGap: 26,
    nameTextStyle: { color: '#8a93a2', fontSize: 10 },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: '#6b7483', fontSize: 10 },
    splitLine: { lineStyle: { color: '#eef1f5', type: 'dashed' } },
  },
  yAxis: {
    type: 'value',
    name: '售罄率 %',
    nameTextStyle: { color: '#8a93a2', fontSize: 10 },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: '#6b7483', fontSize: 10 },
    splitLine: { lineStyle: { color: '#eef1f5', type: 'dashed' } },
  },
  series: [
    {
      name: '门店',
      type: 'scatter',
      data: plottable.value.map((row) => ({
        value: [row.turnoverDays, row.sellThrough],
        name: row.storeName,
        store: row,
        // 气泡大小表示库存金额，避免与颜色编码的风险等级混淆
        symbolSize:
          7 + (Number(row.inventoryValue) / maxInventoryValue.value) * 19,
        itemStyle: {
          color: BAND_COLOR[row.riskBand] || '#6b7483',
          opacity: 0.88,
          borderColor: '#ffffff',
          borderWidth: 1.5,
        },
      })),
    },
  ],
}))

function onChartClick(params) {
  const row = params?.data?.store
  if (row) selectedId.value = row.storeId
}

function onRowClick(row) {
  selectedId.value = row.storeId
}

function riskTag(band) {
  return band === 'risk' ? 'danger' : band === 'watch' ? 'warning' : 'success'
}
</script>

<template>
  <section class="card health-card" v-loading="loading">
    <div class="card-head">
      <div>
        <h3 class="card-title">门店库存健康度</h3>
        <p class="card-subtitle">周转天数 × 售罄率 · 气泡大小=库存金额</p>
      </div>
      <span class="pill" :class="coverage.complete ? '' : 'is-warn'">
        {{ coverage.storesWithInventory }}/{{ coverage.storesInScope }} 门店有库存
      </span>
    </div>

    <div v-if="error" class="health-empty">
      {{ error }}
    </div>
    <div v-else-if="!rows.length" class="health-empty">
      当前范围没有库存数据。
    </div>

    <template v-else>
      <div v-if="!coverage.complete" class="coverage-warning">
        库存数据仅覆盖 {{ coverage.storesWithInventory }}/{{ coverage.storesInScope }}
        家门店，图表已停用，避免把无记录的门店误读成「周转 0 天」。
      </div>

      <div class="health-body">
        <div class="health-chart">
          <BaseChart
            v-if="coverage.complete"
            :option="chartOption"
            height="280px"
            @chart-click="onChartClick"
          />
          <div v-else class="health-placeholder" aria-hidden="true">
            <span>数据覆盖不足，暂不展示散点图</span>
          </div>
        </div>

        <div class="health-side">
          <div class="health-kpis">
            <div>
              <span>库存金额</span>
              <strong class="tabular">{{ formatCurrency(totals.inventoryValue || 0) }}</strong>
            </div>
            <div>
              <span>周转天数</span>
              <strong class="tabular">
                {{ totals.turnoverDays === null ? '—' : `${totals.turnoverDays} 天` }}
              </strong>
            </div>
            <div>
              <span>缺货 SKU</span>
              <strong class="tabular">{{ formatNumber(totals.outOfStockCount || 0) }}</strong>
            </div>
            <div>
              <span>呆滞 SKU</span>
              <strong class="tabular">{{ formatNumber(totals.slowMoverCount || 0) }}</strong>
            </div>
          </div>

          <div v-if="selected" class="health-selected">
            <strong>{{ selected.storeName }}</strong>
            <span>
              周转 {{ selected.turnoverDays }} 天 · 售罄 {{ selected.sellThrough }}% ·
              低库存 {{ selected.lowStockCount }} · 缺货 {{ selected.outOfStockCount }}
            </span>
          </div>

          <el-table :data="attentionRows" size="small" @row-click="onRowClick">
            <el-table-column label="门店" min-width="88">
              <template #default="{ row }">
                <span class="cell-link">{{ row.storeName }}</span>
              </template>
            </el-table-column>
            <el-table-column label="库存额" align="right" min-width="82">
              <template #default="{ row }">
                <span class="tabular">{{ formatCompact(row.inventoryValue) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="62">
              <template #default="{ row }">
                <el-tag size="small" effect="light" :type="riskTag(row.riskBand)">
                  {{ BAND_LABEL[row.riskBand] }}
                </el-tag>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.health-card {
  margin-top: 16px;
}

.health-body {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(280px, 0.6fr);
  gap: 16px;
  padding: 0 18px 18px;
}

.health-chart {
  min-width: 0;
}

.health-placeholder {
  display: grid;
  height: 280px;
  place-items: center;
  border: 1px dashed var(--line);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-size: 12px;
}

.health-side {
  min-width: 0;
}

.health-kpis {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-bottom: 10px;
}

.health-kpis > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}

.health-kpis span {
  color: var(--muted);
  font-size: 10px;
}

.health-kpis strong {
  font-size: 13px;
}

.health-selected {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 8px;
  padding: 7px 10px;
  border-left: 2px solid var(--accent);
  background: var(--accent-soft);
  border-radius: 0 var(--radius-xs) var(--radius-xs) 0;
  font-size: 11px;
  color: var(--text-soft);
}

.health-selected strong {
  color: var(--text);
  font-size: 12px;
}

.cell-link {
  cursor: pointer;
  color: var(--accent);
}

.coverage-warning {
  margin: 0 18px 12px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--warning-soft);
  color: var(--warning);
  font-size: 11px;
  line-height: 1.6;
}

.health-empty {
  padding: 36px 18px;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}

@media (max-width: 900px) {
  .health-body {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
