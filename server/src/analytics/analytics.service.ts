import { ForbiddenException, Injectable } from '@nestjs/common'
import { cachedDashboard, dashboardCacheKey } from '../common/dashboard-cache'
import { InjectRepository } from '@nestjs/typeorm'
import { In, MoreThanOrEqual, Repository } from 'typeorm'
import { InventoryItemEntity } from '../database/entities/inventory-item.entity'
import { ProductEntity } from '../database/entities/product.entity'
import { SalesOrderEntity } from '../database/entities/sales-order.entity'
import { StoreEntity } from '../database/entities/store.entity'
import {
  hasPermission,
  scopeTypeOf,
} from '../domain/permissions'
import { Actor } from '../domain/types'
import {
  type InventoryHealthStore,
  coverageOf,
  riskBandOf,
  sellThroughOf,
  turnoverOf,
} from './inventory-health'

type RangeKey = 'today' | 'week' | 'month'
type Granularity = 'hour' | 'day' | 'month'

/**
 * 统计窗口。range 是相对周期（今日/本周/本月），month/year 是明确周期（2026-11 / 2026）。
 * 明确周期优先于 range，并且环比对象取「上一个自然月 / 上一个自然年」。
 */
interface Period {
  key: string
  label: string
  start: Date
  end: Date
  previousStart: Date
  days: number
  granularity: Granularity
  /** 窗口结束时间仍晚于现在 => 最后一格是进行中的周期，数值未固定 */
  current: boolean
}

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/
const YEAR_PATTERN = /^(\d{4})$/

const RANGE_LABELS: Record<RangeKey, string> = {
  today: '今日',
  week: '本周',
  month: '本月',
}

const SEVERITY_ORDER: Record<string, number> = {
  high: 0,
  medium: 1,
  low: 2,
}

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function addDays(date: Date, days: number) {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
  )
}

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function formatDay(date: Date) {
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatDateTime(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatClock(date: Date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function dayKey(date: Date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

function round(value: number) {
  return Math.round(value * 100) / 100
}

/**
 * 把入参解析成统计窗口。优先级：month > year > range。
 * 相对周期沿用「今日 / 近 7 天 / 近 30 天」，明确周期走自然月 / 自然年。
 */
export function resolvePeriodInput(input: {
  range?: string
  month?: string
  year?: string
}): Period {
  const monthInput = String(input.month || '').trim()
  const monthMatch = MONTH_PATTERN.exec(monthInput)
  if (monthMatch) {
    const year = Number(monthMatch[1])
    const monthIndex = Number(monthMatch[2]) - 1
    const start = new Date(year, monthIndex, 1)
    const end = new Date(year, monthIndex + 1, 1)
    return {
      key: monthInput,
      label: `${year} 年 ${monthIndex + 1} 月`,
      start,
      end,
      previousStart: new Date(year, monthIndex - 1, 1),
      days: Math.round((end.getTime() - start.getTime()) / 86400000),
      granularity: 'day',
      current: end.getTime() > Date.now(),
    }
  }

  const yearInput = String(input.year || '').trim()
  const yearMatch = YEAR_PATTERN.exec(yearInput)
  if (yearMatch) {
    const year = Number(yearMatch[1])
    const start = new Date(year, 0, 1)
    const end = new Date(year + 1, 0, 1)
    return {
      key: yearInput,
      label: `${year} 年`,
      start,
      end,
      previousStart: new Date(year - 1, 0, 1),
      days: Math.round((end.getTime() - start.getTime()) / 86400000),
      granularity: 'month',
      current: end.getTime() > Date.now(),
    }
  }

  // 相对周期一律按「自然周期至今」，与标签（今日/本周/本月）保持一致。
  // 原实现 week=近 7 天、month=近 30 天，会让模型把 30 天窗口说成「本月」，数字对不上。
  const range = normalizeRangeKey(input.range)
  const today = startOfDay(new Date())
  const end = addDays(today, 1)

  if (range === 'today') {
    return {
      key: range,
      label: RANGE_LABELS[range],
      start: today,
      end,
      previousStart: addDays(today, -1),
      days: 1,
      granularity: 'hour',
      current: true,
    }
  }

  if (range === 'week') {
    // 周一为一周起点
    const offset = (today.getDay() + 6) % 7
    const start = addDays(today, -offset)
    const days = Math.round((end.getTime() - start.getTime()) / 86400000)
    return {
      key: range,
      label: RANGE_LABELS[range],
      start,
      end,
      previousStart: addDays(start, -7),
      days,
      granularity: 'day',
      current: true,
    }
  }

  const start = new Date(today.getFullYear(), today.getMonth(), 1)
  const days = Math.round((end.getTime() - start.getTime()) / 86400000)
  return {
    key: range,
    label: RANGE_LABELS[range],
    start,
    end,
    previousStart: new Date(today.getFullYear(), today.getMonth() - 1, 1),
    days,
    granularity: 'day',
    current: true,
  }
}

function normalizeRangeKey(value?: string): RangeKey {
  return value === 'today' || value === 'month' ? value : 'week'
}

@Injectable()
export class AnalyticsService {
  constructor(
    @InjectRepository(SalesOrderEntity)
    private readonly ordersRepository: Repository<SalesOrderEntity>,
    @InjectRepository(StoreEntity)
    private readonly storesRepository: Repository<StoreEntity>,
    @InjectRepository(InventoryItemEntity)
    private readonly inventoryRepository: Repository<InventoryItemEntity>,
    @InjectRepository(ProductEntity)
    private readonly productsRepository: Repository<ProductEntity>,
  ) {}

  private normalizeRange(value?: string): RangeKey {
    return normalizeRangeKey(value)
  }

  private resolvePeriod(input: {
    range?: string
    month?: string
    year?: string
  }): Period {
    return resolvePeriodInput(input)
  }

  private net(order: SalesOrderEntity) {
    return Math.max(
      Number(order.amount) - Number(order.refundedAmount || 0),
      0,
    )
  }

  private metrics(orders: SalesOrderEntity[]) {
    const sales = round(orders.reduce((sum, item) => sum + this.net(item), 0))
    const count = orders.length
    return {
      sales,
      orders: count,
      aov: count ? round(sales / count) : 0,
    }
  }

  private delta(current: number, previous: number): number | null {
    if (!previous) return null
    return round(((current - previous) / previous) * 100)
  }

  private cogsOf(
    order: SalesOrderEntity,
    costBySku: Map<string, number>,
  ) {
    const amount = Number(order.amount)
    const ratio = amount > 0 ? this.net(order) / amount : 0
    return (order.items || []).reduce(
      (sum, item) =>
        sum +
        Number(item.quantity) * (costBySku.get(item.sku) || 0) * ratio,
      0,
    )
  }

  private periodCogs(
    orders: SalesOrderEntity[],
    costBySku: Map<string, number>,
  ) {
    return round(
      orders.reduce(
        (sum, order) => sum + this.cogsOf(order, costBySku),
        0,
      ),
    )
  }

  private unitsSoldOf(
    orders: SalesOrderEntity[],
  ) {
    return orders.reduce((sum, order) => {
      const amount = Number(order.amount)
      const ratio = amount > 0 ? this.net(order) / amount : 0
      return (
        sum +
        (order.items || []).reduce(
          (itemSum, item) =>
            itemSum + Number(item.quantity) * ratio,
          0,
        )
      )
    }, 0)
  }

  private memberShare(orders: SalesOrderEntity[]) {
    if (!orders.length) return 0
    const memberOrders = orders.filter((order) => {
      const name = String(order.memberName || '').trim()
      return name && name !== '到店顾客'
    }).length
    return round((memberOrders / orders.length) * 100)
  }

  private async scopedStores(actor: Actor) {
    if (!hasPermission(actor, 'dashboard.read')) {
      throw new ForbiddenException('当前角色无权查看经营驾驶舱')
    }

    const stores = await this.storesRepository.find({ order: { id: 'ASC' } })
    const scopeType = scopeTypeOf(actor.key)
    if (scopeType === 'global') return stores
    if (scopeType === 'store') {
      return stores.filter((store) => store.id === actor.storeId)
    }
    return stores.filter((store) => store.region === actor.region)
  }

  /** 当前权限范围内最早一笔订单的日期（无数据返回 null） */
  private async dataStart(actor: Actor) {
    const stores = await this.scopedStores(actor)
    if (!stores.length) return null
    const earliest = await this.ordersRepository.findOne({
      where: { storeId: In(stores.map((store) => store.id)) },
      order: { createdAt: 'ASC' },
    })
    if (!earliest) return null
    const date = earliest.createdAt
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }

  private async collect(
    actor: Actor,
    period: Period,
    storeId?: string,
  ) {
    let stores = await this.scopedStores(actor)
    if (storeId) {
      stores = stores.filter((store) => store.id === storeId)
      if (!stores.length) {
        throw new ForbiddenException('当前角色无权查看该门店')
      }
    }

    const days = period.days
    const today = startOfDay(new Date())
    const currentStart = period.start
    const previousStart = period.previousStart
    const end = period.end

    if (!stores.length) {
      return {
        stores,
        current: [] as SalesOrderEntity[],
        previous: [] as SalesOrderEntity[],
        currentStart,
        today,
        days,
      }
    }

    const previousEnd = addDays(previousStart, days)
    const rows = await this.ordersRepository.find({
      where: {
        storeId: In(stores.map((store) => store.id)),
        createdAt: MoreThanOrEqual(previousStart),
      },
      relations: { items: true },
      order: { createdAt: 'ASC' },
    })

    const inWindow = rows.filter((row) => row.createdAt < end)
    return {
      stores,
      current: inWindow.filter((row) => row.createdAt >= currentStart),
      // 环比取等长的上一周期（如本月 1–3 日 vs 上月 1–3 日），不是整个上一周期
      previous: inWindow.filter(
        (row) => row.createdAt >= previousStart && row.createdAt < previousEnd,
      ),
      currentStart,
      today,
      days,
    }
  }

  private storeSales(
    ctx: {
      current: SalesOrderEntity[]
      previous: SalesOrderEntity[]
      stores: StoreEntity[]
    },
    costBySku: Map<string, number> = new Map(),
  ) {
    return ctx.stores.map((store) => {
      const currentOrders = ctx.current.filter(
        (order) => order.storeId === store.id,
      )
      const previousOrders = ctx.previous.filter(
        (order) => order.storeId === store.id,
      )
      const current = this.metrics(currentOrders)
      const previous = this.metrics(previousOrders)
      const cogs = this.periodCogs(currentOrders, costBySku)
      const grossProfit = round(current.sales - cogs)
      return {
        id: store.id,
        name: store.name,
        region: store.region,
        sales: current.sales,
        orders: current.orders,
        aov: current.aov,
        grossProfit,
        grossMargin: current.sales
          ? round((grossProfit / current.sales) * 100)
          : 0,
        delta: this.delta(current.sales, previous.sales),
        status: store.status,
      }
    })
  }

  private trendBuckets(
    ctx: {
      current: SalesOrderEntity[]
      currentStart: Date
      days: number
    },
    period: Period,
    costBySku: Map<string, number> = new Map(),
  ) {
    // 每个桶同时给出销售额与毛利额：两者同量纲，前端可叠在同一根轴上，不必引入双 Y 轴
    const summarize = (orders: SalesOrderEntity[]) => {
      const sales = round(
        orders.reduce((sum, order) => sum + this.net(order), 0),
      )
      return {
        sales,
        grossProfit: round(sales - this.periodCogs(orders, costBySku)),
      }
    }

    if (period.granularity === 'month') {
      // 自然年：按 12 个月分桶，空月份补 0
      const year = period.start.getFullYear()
      const labels = Array.from(
        { length: 12 },
        (_, index) => `${year}-${pad(index + 1)}`,
      )
      const buckets = labels.map((_, index) =>
        summarize(
          ctx.current.filter((order) => order.createdAt.getMonth() === index),
        ),
      )
      return {
        labels,
        sales: buckets.map((bucket) => bucket.sales),
        grossProfit: buckets.map((bucket) => bucket.grossProfit),
      }
    }

    if (period.granularity === 'hour') {
      const hours = Array.from({ length: 14 }, (_, index) => 8 + index)
      const buckets = hours.map((hour) =>
        summarize(
          ctx.current.filter((order) => order.createdAt.getHours() === hour),
        ),
      )
      return {
        labels: hours.map((hour) => `${pad(hour)}:00`),
        sales: buckets.map((bucket) => bucket.sales),
        grossProfit: buckets.map((bucket) => bucket.grossProfit),
      }
    }

    const labels: string[] = []
    const buckets: Array<{ sales: number; grossProfit: number }> = []
    for (let index = 0; index < ctx.days; index += 1) {
      const day = addDays(ctx.currentStart, index)
      labels.push(formatDay(day))
      buckets.push(
        summarize(
          ctx.current.filter((order) => dayKey(order.createdAt) === dayKey(day)),
        ),
      )
    }
    return {
      labels,
      sales: buckets.map((bucket) => bucket.sales),
      grossProfit: buckets.map((bucket) => bucket.grossProfit),
    }
  }

  async dashboard(
    actor: Actor,
    rangeInput?: string,
    options: { month?: string; year?: string; storeId?: string } = {},
  ) {
    const key = dashboardCacheKey(actor, rangeInput, options)
    return cachedDashboard(key, () => this.computeDashboard(actor, rangeInput, options))
  }

  /** 未命中缓存时的真实聚合逻辑 */
  private async computeDashboard(
    actor: Actor,
    rangeInput?: string,
    options: { month?: string; year?: string; storeId?: string } = {},
  ) {
    const range = this.normalizeRange(rangeInput)
    const period = this.resolvePeriod({ range, ...options })
    // 门店下钻：传入 storeId 后所有指标按该店重算；越权由 collect 抛 403
    const ctx = await this.collect(actor, period, options.storeId)
    const current = this.metrics(ctx.current)
    const previous = this.metrics(ctx.previous)
    const memberShare = this.memberShare(ctx.current)
    const previousMemberShare = this.memberShare(ctx.previous)

    const products = await this.productsRepository.find()
    const costBySku = new Map(
      products.map((product) => [
        product.id,
        Number(product.costPrice || 0),
      ]),
    )
    const storeRows = this.storeSales(ctx, costBySku)
    const storeIds = ctx.stores.map((store) => store.id)
    const inventory = storeIds.length
      ? await this.inventoryRepository.find({
          where: { storeId: In(storeIds) },
        })
      : []

    const inventoryValue = round(
      inventory.reduce(
        (sum, item) =>
          sum +
          Math.max(item.stock, 0) * (costBySku.get(item.sku) || 0),
        0,
      ),
    )
    const unitsStock = inventory.reduce(
      (sum, item) => sum + Math.max(item.stock, 0),
      0,
    )
    const cogs = this.periodCogs(ctx.current, costBySku)
    const previousCogs = this.periodCogs(ctx.previous, costBySku)
    const grossProfit = round(current.sales - cogs)
    const previousGrossProfit = round(previous.sales - previousCogs)
    const grossMargin = current.sales
      ? round((grossProfit / current.sales) * 100)
      : 0
    const unitsSold = Math.round(this.unitsSoldOf(ctx.current))
    const turnoverDays =
      cogs > 0
        ? round((inventoryValue * ctx.days) / cogs)
        : null
    const sellThrough =
      unitsSold + unitsStock > 0
        ? round((unitsSold / (unitsSold + unitsStock)) * 100)
        : 0

    const ranking = storeRows
      .map((row) => {
        const items = inventory.filter((item) => item.storeId === row.id)
        const lowStock = items.filter(
          (item) => item.stock < item.safetyStock,
        ).length
        const outStock = items.filter((item) => item.stock <= 0).length

        let status = row.status
        if (outStock > 0) status = 'danger'
        else if (
          lowStock > 0 ||
          (row.delta !== null && row.delta <= -15)
        ) {
          status = 'warning'
        }

        return { ...row, status, lowStock, outStock }
      })
      .sort((a, b) => b.sales - a.sales)

    const nowText = formatClock(new Date())
    const anomalies = ranking
      .flatMap((row) => {
        const list: Array<Record<string, any>> = []
        if (row.outStock > 0) {
          list.push({
            id: `${row.id}-out`,
            store: row.name,
            region: row.region,
            type: '缺货风险',
            detail: `${row.outStock} 个 SKU 已缺货，${row.lowStock} 个低于安全库存`,
            severity: 'high',
            time: nowText,
          })
        } else if (row.lowStock > 0) {
          list.push({
            id: `${row.id}-stock`,
            store: row.name,
            region: row.region,
            type: '库存预警',
            detail: `${row.lowStock} 个 SKU 低于安全库存`,
            severity: 'medium',
            time: nowText,
          })
        }
        if (row.delta !== null && row.delta <= -15) {
          list.push({
            id: `${row.id}-sales`,
            store: row.name,
            region: row.region,
            type: '销售下滑',
            detail: `销售额环比 ${row.delta}%，低于上一周期`,
            severity: row.delta <= -30 ? 'high' : 'medium',
            time: nowText,
          })
        }
        return list
      })
      .sort(
        (a, b) =>
          SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
      )
      .slice(0, 5)

    const categoryBySku = new Map(
      products.map((product) => [product.id, product.category]),
    )
    const productSales = new Map<
      string,
      { name: string; sales: number; sku: string }
    >()

    for (const order of ctx.current) {
      const amount = Number(order.amount)
      const ratio = amount > 0 ? this.net(order) / amount : 0
      for (const item of order.items || []) {
        const entry = productSales.get(item.sku) || {
          sku: item.sku,
          name: item.name,
          sales: 0,
        }
        entry.sales += Number(item.amount) * ratio
        productSales.set(item.sku, entry)
      }
    }

    const productRows = [...productSales.values()]
      .map((item) => ({ ...item, sales: round(item.sales) }))
      .sort((a, b) => b.sales - a.sales)
      .slice(0, 5)
    const maxProductSales = productRows[0]?.sales || 0

    return {
      range: period.key,
      rangeLabel: period.label,
      period: {
        key: period.key,
        label: period.label,
        granularity: period.granularity,
        start: `${period.start.getFullYear()}-${pad(period.start.getMonth() + 1)}-${pad(period.start.getDate())}`,
        days: period.days,
        current: period.current,
      },
      // 数据的实际起点：年视图有 9 个空桶，必须告诉前端从哪个月开始才有记录
      dataStart: await this.dataStart(actor),
      updatedAt: formatDateTime(new Date()),
      kpis: {
        sales: current.sales,
        orders: current.orders,
        aov: current.aov,
        memberShare,
        grossProfit,
        grossMargin,
        cogs,
        salesDelta: this.delta(current.sales, previous.sales),
        ordersDelta: this.delta(current.orders, previous.orders),
        aovDelta: this.delta(current.aov, previous.aov),
        memberShareDelta: this.delta(memberShare, previousMemberShare),
        grossProfitDelta: this.delta(grossProfit, previousGrossProfit),
      },
      operations: {
        cogs,
        grossProfit,
        grossMargin,
        inventoryValue,
        turnoverDays,
        sellThrough,
        unitsSold,
        unitsStock,
      },
      trend: this.trendBuckets(ctx, period, costBySku),
      ranking: ranking.slice(0, 6).map((row, index) => ({
        rank: index + 1,
        id: row.id,
        name: row.name,
        region: row.region,
        sales: row.sales,
        orders: row.orders,
        aov: row.aov,
        grossProfit: row.grossProfit,
        grossMargin: row.grossMargin,
        delta: row.delta,
        status: row.status,
      })),
      anomalies,
      topProducts: productRows.map((item) => ({
        name: item.name,
        category: categoryBySku.get(item.sku) || '其他',
        sales: item.sales,
        share: maxProductSales
          ? Math.round((item.sales / maxProductSales) * 100)
          : 0,
      })),
      storePulse: ranking.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        sales: row.sales,
      })),
    }
  }

  async summary(
    actor: Actor,
    input: { storeId?: string; range?: string; month?: string; year?: string } = {},
  ) {
    const period = this.resolvePeriod(input)
    const ctx = await this.collect(actor, period, input.storeId)
    const current = this.metrics(ctx.current)
    const previous = this.metrics(ctx.previous)
    const products = await this.productsRepository.find()
    const costBySku = new Map(
      products.map((product) => [
        product.id,
        Number(product.costPrice || 0),
      ]),
    )
    const cogs = this.periodCogs(ctx.current, costBySku)
    const grossProfit = round(current.sales - cogs)
    const scope = input.storeId
      ? ctx.stores[0]?.name || '门店'
      : ctx.stores.length === 1
        ? ctx.stores[0].name
        : actor.scope

    return {
      ...current,
      delta: this.delta(current.sales, previous.sales),
      cogs,
      grossProfit,
      grossMargin: current.sales
        ? round((grossProfit / current.sales) * 100)
        : 0,
      stores: ctx.stores.length,
      scope,
    }
  }

  async trend(
    actor: Actor,
    input: { storeId?: string; range?: string; month?: string; year?: string } = {},
  ) {
    const period = this.resolvePeriod(input)
    const ctx = await this.collect(actor, period, input.storeId)
    const products = await this.productsRepository.find()
    const costBySku = new Map(
      products.map((product) => [product.id, Number(product.costPrice || 0)]),
    )
    return {
      ...this.trendBuckets(ctx, period, costBySku),
      scope: input.storeId
        ? ctx.stores[0]?.name || '门店'
        : actor.scope,
    }
  }

  /**
   * 按店库存健康度。只做读操作，权限范围与驾驶舱一致。
   * 库存缺失的门店不伪装成「周转 0 天」——turnoverOf 在无成本时返回 null。
   */
  async inventoryHealth(
    actor: Actor,
    input: { storeId?: string; range?: string; month?: string; year?: string } = {},
  ) {
    const period = this.resolvePeriod(input)
    let stores = await this.scopedStores(actor)
    if (input.storeId) {
      stores = stores.filter((store) => store.id === input.storeId)
      if (!stores.length) throw new ForbiddenException('当前角色无权查看该门店')
    }

    const storeIds = stores.map((store) => store.id)
    const periodDto = {
      key: period.key,
      label: period.label,
      granularity: period.granularity,
      start: `${period.start.getFullYear()}-${pad(period.start.getMonth() + 1)}-${pad(period.start.getDate())}`,
      days: period.days,
      current: period.current,
    }

    if (!storeIds.length) {
      return {
        period: periodDto,
        coverage: coverageOf({
          storesInScope: 0,
          inventoryStoreIds: [],
          salesStoreIds: [],
        }),
        totals: {
          inventoryValue: 0,
          unitsStock: 0,
          unitsSold: 0,
          skuCount: 0,
          lowStockCount: 0,
          outOfStockCount: 0,
          sellThrough: 0,
          turnoverDays: null,
          slowMoverCount: 0,
        },
        stores: [] as InventoryHealthStore[],
      }
    }

    const [inventory, products, orders] = await Promise.all([
      this.inventoryRepository.find({ where: { storeId: In(storeIds) } }),
      this.productsRepository.find(),
      this.ordersRepository.find({
        where: {
          storeId: In(storeIds),
          createdAt: MoreThanOrEqual(period.start),
        },
        relations: { items: true },
        order: { createdAt: 'ASC' },
      }),
    ])
    const inWindow = orders.filter((order) => order.createdAt < period.end)
    const costBySku = new Map(
      products.map((product) => [product.id, Number(product.costPrice || 0)]),
    )

    const storesDto = stores.map((store): InventoryHealthStore => {
      const items = inventory.filter((item) => item.storeId === store.id)
      const storeOrders = inWindow.filter((order) => order.storeId === store.id)
      const soldBySku = new Map<string, number>()
      storeOrders.forEach((order) =>
        (order.items || []).forEach((item) => {
          soldBySku.set(
            item.sku,
            (soldBySku.get(item.sku) || 0) + Number(item.quantity || 0),
          )
        }),
      )

      const inventoryValue = round(
        items.reduce(
          (sum, item) =>
            sum + Math.max(item.stock, 0) * (costBySku.get(item.sku) || 0),
          0,
        ),
      )
      const unitsStock = items.reduce(
        (sum, item) => sum + Math.max(item.stock, 0),
        0,
      )
      const unitsSold = Math.round(this.unitsSoldOf(storeOrders))
      const cogs = this.periodCogs(storeOrders, costBySku)
      const turnoverDays = turnoverOf(inventoryValue, cogs, period.days)
      const lowStockCount = items.filter(
        (item) => item.safetyStock > 0 && Math.max(item.stock, 0) < item.safetyStock,
      ).length
      const outOfStockCount = items.filter(
        (item) => Math.max(item.stock, 0) === 0,
      ).length
      const slowMoverCount = items.filter(
        (item) =>
          Math.max(item.stock, 0) > 0 && !(soldBySku.get(item.sku) || 0),
      ).length

      const base = {
        storeId: store.id,
        storeName: store.name,
        region: store.region,
        inventoryValue,
        unitsStock,
        unitsSold,
        skuCount: items.length,
        lowStockCount,
        outOfStockCount,
        sellThrough: sellThroughOf(unitsSold, unitsStock),
        turnoverDays,
        slowMoverCount,
      }
      return { ...base, riskBand: riskBandOf(base) }
    })

    const totalInventoryValue = round(
      storesDto.reduce((sum, row) => sum + row.inventoryValue, 0),
    )
    const totalUnitsStock = storesDto.reduce(
      (sum, row) => sum + row.unitsStock,
      0,
    )
    const totalUnitsSold = storesDto.reduce(
      (sum, row) => sum + row.unitsSold,
      0,
    )

    return {
      period: periodDto,
      coverage: coverageOf({
        storesInScope: stores.length,
        inventoryStoreIds: inventory.map((item) => item.storeId),
        salesStoreIds: inWindow.map((order) => order.storeId),
      }),
      totals: {
        inventoryValue: totalInventoryValue,
        unitsStock: totalUnitsStock,
        unitsSold: totalUnitsSold,
        skuCount: new Set(inventory.map((item) => item.sku)).size,
        lowStockCount: storesDto.reduce((sum, row) => sum + row.lowStockCount, 0),
        outOfStockCount: storesDto.reduce(
          (sum, row) => sum + row.outOfStockCount,
          0,
        ),
        sellThrough: sellThroughOf(totalUnitsSold, totalUnitsStock),
        turnoverDays: turnoverOf(
          totalInventoryValue,
          this.periodCogs(inWindow, costBySku),
          period.days,
        ),
        slowMoverCount: storesDto.reduce(
          (sum, row) => sum + row.slowMoverCount,
          0,
        ),
      },
      stores: storesDto,
    }
  }

  async ranking(
    actor: Actor,
    input: { range?: string; month?: string; year?: string } = {},
  ) {
    const period = this.resolvePeriod(input)
    const ctx = await this.collect(actor, period)
    const products = await this.productsRepository.find()
    const costBySku = new Map(
      products.map((product) => [
        product.id,
        Number(product.costPrice || 0),
      ]),
    )
    return this.storeSales(ctx, costBySku)
      .sort((a, b) => b.sales - a.sales)
      .slice(0, 6)
      .map((row, index) => ({ ...row, rank: index + 1 }))
  }
}
