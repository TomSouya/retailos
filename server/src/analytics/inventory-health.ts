/**
 * 库存健康度的纯计算函数。
 * 单独成文件是为了让口径可以脱离数据库单测——这些数据一旦算错，
 * 前端看到的「周转 0 天、售罄 100%」会像真的一样可信。
 */

export type RiskBand = 'healthy' | 'watch' | 'risk'

export interface InventoryHealthStore {
  storeId: string
  storeName: string
  region: string
  inventoryValue: number
  unitsStock: number
  unitsSold: number
  skuCount: number
  lowStockCount: number
  outOfStockCount: number
  sellThrough: number
  turnoverDays: number | null
  slowMoverCount: number
  riskBand: RiskBand
}

export interface Coverage {
  storesInScope: number
  storesWithInventory: number
  storesWithSales: number
  /** 至少 5 个有效点才值得画散点图 */
  complete: boolean
}

const round1 = (value: number) => Math.round(value * 10) / 10

/** 周转天数 = 库存成本 × 窗口天数 / 期间成本；无成本时不能返回 0 */
export function turnoverOf(
  inventoryValue: number,
  cogs: number,
  days: number,
): number | null {
  if (!cogs || cogs <= 0) return null
  return round1((inventoryValue * days) / cogs)
}

/** 数量口径，与驾驶舱 operations.sellThrough 一致 */
export function sellThroughOf(unitsSold: number, unitsStock: number): number {
  if (unitsSold <= 0 && unitsStock <= 0) return 0
  return round1((unitsSold / (unitsSold + unitsStock)) * 100)
}

export function riskBandOf(input: {
  skuCount: number
  lowStockCount: number
  outOfStockCount: number
  slowMoverCount: number
  turnoverDays: number | null
}): RiskBand {
  if (input.outOfStockCount > 0) return 'risk'
  if (input.skuCount > 0 && input.slowMoverCount / input.skuCount >= 0.4) {
    return 'risk'
  }
  if (input.skuCount > 0 && input.lowStockCount / input.skuCount >= 0.3) {
    return 'watch'
  }
  if (input.turnoverDays !== null && input.turnoverDays > 90) return 'watch'
  return 'healthy'
}

export function coverageOf(input: {
  storesInScope: number
  inventoryStoreIds: string[]
  salesStoreIds: string[]
}): Coverage {
  const storesWithInventory = new Set(input.inventoryStoreIds).size
  const storesWithSales = new Set(input.salesStoreIds).size
  return {
    storesInScope: input.storesInScope,
    storesWithInventory,
    storesWithSales,
    complete:
      input.storesInScope > 0 &&
      storesWithInventory >= input.storesInScope &&
      storesWithInventory >= 5,
  }
}
