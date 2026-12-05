<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus/es/index'
import {
  createStocktake,
  fetchStocktake,
  fetchStocktakes,
  fetchStores,
  recordStocktake,
  submitStocktake,
} from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useInventoryStore } from '@/stores/inventory'

const auth = useAuthStore()
const inventory = useInventoryStore()

const list = ref([])
const loading = ref(false)
const detail = ref(null)
const drawerOpen = ref(false)
const createOpen = ref(false)
const creating = ref(false)
const saveBusy = ref(false)
const draft = reactive({ storeId: '', note: '' })
const counts = reactive({})

const canAdjust = computed(() => auth.can('inventory.adjust'))
const stores = ref([])

function statusLabel(status) {
  return status === 'submitted' ? '已提交' : '录入中'
}

function statusTag(status) {
  return status === 'submitted' ? 'success' : 'warning'
}

function recordedCount(row) {
  return (row.items || []).filter((item) => item.countedStock !== null).length
}

async function load() {
  if (!canAdjust.value && !auth.can('inventory.read')) return
  loading.value = true
  try {
    const data = await fetchStocktakes()
    list.value = data.stocktakes || []
  } catch (error) {
    ElMessage.error(error.message || '盘点单加载失败')
  } finally {
    loading.value = false
  }
}

async function openDetail(row) {
  try {
    const data = row.items?.length ? row : await fetchStocktake(row.id)
    detail.value = data
    Object.keys(counts).forEach((key) => delete counts[key])
    ;(data.items || []).forEach((item) => {
      counts[item.sku] = item.countedStock
    })
    drawerOpen.value = true
  } catch (error) {
    ElMessage.error(error.message || '盘点单详情加载失败')
  }
}

async function create() {
  if (!draft.storeId) {
    ElMessage.warning('请选择盘点门店')
    return
  }
  creating.value = true
  try {
    const created = await createStocktake({
      storeId: draft.storeId,
      note: draft.note,
    })
    ElMessage.success(`已创建 ${created.id}`)
    createOpen.value = false
    draft.note = ''
    await load()
    await openDetail(created)
  } catch (error) {
    ElMessage.error(error.message || '创建盘点单失败')
  } finally {
    creating.value = false
  }
}

async function saveCounts() {
  const items = Object.entries(counts)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([sku, countedStock]) => ({ sku, countedStock: Number(countedStock) }))
  if (!items.length) {
    ElMessage.warning('请先录入实盘数量')
    return
  }
  saveBusy.value = true
  try {
    detail.value = await recordStocktake(detail.value.id, items)
    ElMessage.success('实盘数量已保存')
    await load()
  } catch (error) {
    ElMessage.error(error.message || '保存失败')
  } finally {
    saveBusy.value = false
  }
}

async function submit() {
  await ElMessageBox.confirm(
    '提交后将按差异调整库存并写入流水，且不能修改。确认提交？',
    '提交盘点',
    { type: 'warning', confirmButtonText: '确认提交', cancelButtonText: '再检查一下' },
  )
  saveBusy.value = true
  try {
    detail.value = await submitStocktake(detail.value.id)
    ElMessage.success('盘点已提交，库存已按差异调整')
    await load()
    if (inventory.load) await inventory.load()
  } catch (error) {
    ElMessage.error(error.message || '提交失败')
  } finally {
    saveBusy.value = false
  }
}

const diffRows = computed(() =>
  (detail.value?.items || []).filter(
    (item) => item.countedStock !== null && Number(item.diff) !== 0,
  ),
)

onMounted(async () => {
  await load()
  try {
    const data = await fetchStores()
    stores.value = data.stores || []
  } catch {
    stores.value = []
  }
})
defineExpose({ load })
</script>

<template>
  <div class="stocktake-panel">
    <div class="panel-head">
      <div>
        <h4 class="panel-title">库存盘点</h4>
        <p class="panel-sub">
          创建时快照系统库存，录入实盘后按差异一次调整，差异写入库存流水与审计。
        </p>
      </div>
      <div class="panel-actions">
        <el-button size="small" :loading="loading" @click="load">刷新</el-button>
        <el-button
          v-if="canAdjust"
          size="small"
          type="primary"
          @click="createOpen = true"
        >
          新建盘点
        </el-button>
      </div>
    </div>

    <el-table v-loading="loading" :data="list" size="small" empty-text="还没有盘点单">
      <el-table-column prop="id" label="盘点单号" min-width="160" />
      <el-table-column prop="storeName" label="门店" width="120" />
      <el-table-column label="状态" width="86">
        <template #default="{ row }">
          <el-tag size="small" :type="statusTag(row.status)">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="SKU" width="72" align="right">
        <template #default="{ row }">{{ row.itemsTotal }}</template>
      </el-table-column>
      <el-table-column label="差异" width="72" align="right">
        <template #default="{ row }">
          <span :class="{ 'diff-hot': row.diffTotal > 0 }">{{ row.diffTotal }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="88">
        <template #default="{ row }">
          <el-button link type="primary" @click="openDetail(row)">
            {{ row.status === 'draft' ? '录入' : '查看' }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="createOpen" title="新建盘点单" width="420px">
      <el-form label-width="72px">
        <el-form-item label="门店">
          <el-select v-model="draft.storeId" placeholder="选择门店" filterable>
            <el-option
              v-for="store in stores"
              :key="store.id"
              :label="`${store.name}（${store.id}）`"
              :value="store.id"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="备注">
          <el-input
            v-model="draft.note"
            maxlength="200"
            show-word-limit
            placeholder="例如：月末全盘"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createOpen = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="create">
          创建并录入
        </el-button>
      </template>
    </el-dialog>

    <el-drawer v-model="drawerOpen" size="560px" :title="detail?.id || '盘点单'">
      <div v-if="detail" class="stocktake-detail">
        <div class="detail-meta">
          <span>{{ detail.storeName }}</span>
          <el-tag size="small" :type="statusTag(detail.status)">
            {{ statusLabel(detail.status) }}
          </el-tag>
          <span class="muted">{{ detail.createdBy }} · {{ detail.note || '无备注' }}</span>
        </div>

        <el-alert
          v-if="detail.status === 'submitted'"
          type="success"
          :closable="false"
          show-icon
          title="已提交"
          :description="`差异 ${detail.diffTotal} 个 SKU，库存已调整并写入流水`"
        />

        <el-table :data="detail.items" size="small" max-height="460">
          <el-table-column prop="sku" label="SKU" width="118" />
          <el-table-column prop="name" label="商品" min-width="150" />
          <el-table-column label="系统" width="64" align="right">
            <template #default="{ row }">{{ row.systemStock }}</template>
          </el-table-column>
          <el-table-column label="实盘" width="110">
            <template #default="{ row }">
              <el-input-number
                v-if="detail.status === 'draft'"
                v-model="counts[row.sku]"
                :min="0"
                :max="100000"
                :controls="false"
                size="small"
                placeholder="未录入"
                class="count-input"
              />
              <span v-else class="tabular">{{ row.countedStock ?? '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="差异" width="72" align="right">
            <template #default="{ row }">
              <span
                v-if="row.countedStock !== null"
                class="tabular"
                :class="row.diff > 0 ? 'diff-plus' : row.diff < 0 ? 'diff-minus' : ''"
              >
                {{ row.diff > 0 ? `+${row.diff}` : row.diff }}
              </span>
              <span v-else class="muted">—</span>
            </template>
          </el-table-column>
        </el-table>

        <div v-if="detail.status === 'draft'" class="detail-foot">
          <span class="muted">
            已录入 {{ detail.items.filter((item) => item.countedStock !== null).length }} /
            {{ detail.itemsTotal }}，其中差异 {{ diffRows.length }} 个
          </span>
          <div>
            <el-button :loading="saveBusy" @click="saveCounts">保存实盘</el-button>
            <el-button type="primary" :loading="saveBusy" @click="submit">
              提交并调整库存
            </el-button>
          </div>
        </div>
      </div>
    </el-drawer>
  </div>
</template>

<style scoped>
.stocktake-panel {
  padding: 4px 0 6px;
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 10px;
}

.panel-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.panel-sub {
  margin: 2px 0 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.6;
}

.panel-actions {
  display: flex;
  gap: 8px;
  flex: none;
}

.detail-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 12px;
}

.detail-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
}

.count-input {
  width: 100%;
}

.diff-hot,
.diff-plus {
  color: var(--danger);
  font-weight: 600;
}

.diff-minus {
  color: var(--warning);
  font-weight: 600;
}

.muted {
  color: var(--muted);
  font-size: 11px;
}
</style>
