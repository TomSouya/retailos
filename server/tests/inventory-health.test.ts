import { describe, expect, it } from 'vitest'
import {
  coverageOf,
  riskBandOf,
  sellThroughOf,
  turnoverOf,
} from '../src/analytics/inventory-health'

describe('turnoverOf', () => {
  it('无成本时返回 null，而不是 0（零会被读成「周转极快」）', () => {
    expect(turnoverOf(1000, 0, 30)).toBeNull()
    expect(turnoverOf(1000, -1, 30)).toBeNull()
  })

  it('按窗口天数缩放', () => {
    expect(turnoverOf(6000, 2000, 30)).toBe(90)
    expect(turnoverOf(6000, 2000, 10)).toBe(30)
  })

  it('结果保留一位小数', () => {
    expect(turnoverOf(1000, 333, 30)).toBe(90.1)
  })
})

describe('sellThroughOf', () => {
  it('无销量无库存时为 0', () => {
    expect(sellThroughOf(0, 0)).toBe(0)
  })

  it('只有库存时售罄率为 0，不是 100', () => {
    expect(sellThroughOf(0, 100)).toBe(0)
  })

  it('正常比例保留一位小数', () => {
    expect(sellThroughOf(30, 70)).toBe(30)
    expect(sellThroughOf(1, 3)).toBe(25)
  })
})

describe('riskBandOf', () => {
  const base = {
    skuCount: 10,
    lowStockCount: 0,
    outOfStockCount: 0,
    slowMoverCount: 0,
    turnoverDays: 30,
  }

  it('有缺货即 risk', () => {
    expect(riskBandOf({ ...base, outOfStockCount: 1 })).toBe('risk')
  })

  it('呆滞占比达到 40% 即 risk', () => {
    expect(riskBandOf({ ...base, slowMoverCount: 4 })).toBe('risk')
    expect(riskBandOf({ ...base, slowMoverCount: 3 })).not.toBe('risk')
  })

  it('低库存占比达到 30% 为 watch', () => {
    expect(riskBandOf({ ...base, lowStockCount: 3 })).toBe('watch')
  })

  it('周转超过 90 天为 watch', () => {
    expect(riskBandOf({ ...base, turnoverDays: 91 })).toBe('watch')
  })

  it('turnoverDays 为 null 时不参与判定', () => {
    expect(riskBandOf({ ...base, turnoverDays: null })).toBe('healthy')
  })

  it('一切正常为 healthy', () => {
    expect(riskBandOf(base)).toBe('healthy')
  })
})

describe('coverageOf', () => {
  it('50 家门店全部有库存且有销量才算完整', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `S${i + 1}`)
    expect(
      coverageOf({
        storesInScope: 50,
        inventoryStoreIds: ids,
        salesStoreIds: ids,
      }),
    ).toEqual({
      storesInScope: 50,
      storesWithInventory: 50,
      storesWithSales: 50,
      complete: true,
    })
  })

  it('缺任一家门店库存即不完整', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `S${i + 1}`)
    expect(
      coverageOf({
        storesInScope: 50,
        inventoryStoreIds: ids.slice(0, 49),
        salesStoreIds: ids,
      }).complete,
    ).toBe(false)
  })

  it('有效点少于 5 个不给出图', () => {
    expect(
      coverageOf({
        storesInScope: 3,
        inventoryStoreIds: ['S1', 'S2', 'S3'],
        salesStoreIds: ['S1', 'S2', 'S3'],
      }).complete,
    ).toBe(false)
  })

  it('重复记录不重复计数', () => {
    expect(
      coverageOf({
        storesInScope: 2,
        inventoryStoreIds: ['S1', 'S1', 'S2'],
        salesStoreIds: ['S1', 'S2'],
      }).storesWithInventory,
    ).toBe(2)
  })

  it('范围内没有门店时为不完整', () => {
    expect(
      coverageOf({ storesInScope: 0, inventoryStoreIds: [], salesStoreIds: [] })
        .complete,
    ).toBe(false)
  })
})
