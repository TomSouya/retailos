import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm'
import { DataSource, In, Repository } from 'typeorm'
import { AuditService } from '../audit/audit.service'
import { InventoryItemEntity } from '../database/entities/inventory-item.entity'
import { StockMovementEntity } from '../database/entities/stock-movement.entity'
import { StocktakeEntity } from '../database/entities/stocktake.entity'
import { StocktakeItemEntity } from '../database/entities/stocktake-item.entity'
import { ensurePermission } from '../domain/permissions'
import { scopedStores } from '../domain/rbac'
import { Actor } from '../domain/types'

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function dateKey(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

@Injectable()
export class StocktakeService {
  constructor(
    @InjectRepository(StocktakeEntity)
    private readonly stocktakes: Repository<StocktakeEntity>,
    @InjectRepository(StocktakeItemEntity)
    private readonly items: Repository<StocktakeItemEntity>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly auditService: AuditService,
  ) {}

  private toDto(entity: StocktakeEntity, rows?: StocktakeItemEntity[]) {
    return {
      id: entity.id,
      storeId: entity.storeId,
      storeName: entity.storeName,
      status: entity.status,
      note: entity.note || '',
      createdBy: entity.createdBy,
      createdAt: entity.createdAt,
      submittedAt: entity.submittedAt,
      itemsTotal: entity.itemsTotal,
      diffTotal: entity.diffTotal,
      items: (rows || []).map((row) => ({
        sku: row.sku,
        name: row.name,
        unit: row.unit,
        systemStock: row.systemStock,
        countedStock: row.countedStock,
        diff: row.diff,
      })),
    }
  }

  private async load(actor: Actor, id: string) {
    ensurePermission(actor, 'inventory.read', '查看盘点单')
    const entity = await this.stocktakes.findOne({ where: { id } })
    if (!entity) throw new NotFoundException('盘点单不存在')
    const allowed = scopedStores(actor).some(
      (store) => store.id === entity.storeId,
    )
    if (!allowed) {
      throw new ForbiddenException('当前角色无权查看该门店的盘点单')
    }
    const rows = await this.items.find({
      where: { stocktakeId: id },
      order: { id: 'ASC' },
    })
    return { entity, rows }
  }

  async list(actor: Actor, query: { storeId?: string; status?: string } = {}) {
    ensurePermission(actor, 'inventory.read', '查看盘点单')
    const stores = scopedStores(actor)
    if (!stores.length) return []

    let scope = stores
    if (query.storeId) {
      scope = scope.filter((store) => store.id === query.storeId)
      if (!scope.length) {
        throw new ForbiddenException('当前角色无权查看该门店的盘点单')
      }
    }

    const where: Record<string, unknown> = {
      storeId: In(scope.map((store) => store.id)),
    }
    if (query.status) where.status = query.status

    const rows = await this.stocktakes.find({
      where,
      order: { createdAt: 'DESC' },
      take: 100,
    })
    return rows.map((row) => this.toDto(row))
  }

  async detail(actor: Actor, id: string) {
    const { entity, rows } = await this.load(actor, id)
    return this.toDto(entity, rows)
  }

  /** 创建盘点单：把该店当前库存快照进明细，后续只录实盘数 */
  async create(actor: Actor, body: { storeId?: string; note?: string }) {
    ensurePermission(actor, 'inventory.adjust', '创建盘点单')

    const storeId = String(body.storeId || '').trim()
    if (!storeId) throw new BadRequestException('请选择盘点门店')

    const store = scopedStores(actor).find((item) => item.id === storeId)
    if (!store) {
      throw new ForbiddenException('当前角色无权盘点该门店')
    }

    const note = String(body.note || '').trim()
    if (note.length > 200) {
      throw new BadRequestException('备注不能超过 200 字')
    }

    const inventory = await this.dataSource
      .getRepository(InventoryItemEntity)
      .find({ where: { storeId }, order: { sku: 'ASC' } })
    if (!inventory.length) {
      throw new BadRequestException('该门店没有库存记录，无法盘点')
    }

    const now = new Date()
    const id = `ST-${dateKey(now)}-${String(Date.now()).slice(-6)}`

    const entity = this.stocktakes.create({
      id,
      storeId,
      storeName: store.name,
      status: 'draft',
      note: note || null,
      createdBy: actor.name,
      createdAt: now,
      submittedAt: null,
      itemsTotal: inventory.length,
      diffTotal: 0,
    })

    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(StocktakeEntity).save(entity)
      await manager.getRepository(StocktakeItemEntity).save(
        inventory.map((item) =>
          manager.getRepository(StocktakeItemEntity).create({
            stocktakeId: id,
            sku: item.sku,
            name: item.name,
            unit: item.unit,
            systemStock: Number(item.stock),
            countedStock: null,
            diff: null,
          }),
        ),
      )
    })

    await this.auditService.record({
      actor: actor.name,
      role: actor.label,
      action: '创建盘点单',
      object: `${store.name} · ${id}（${inventory.length} 个 SKU）`,
      result: 'success',
      approvalId: '—',
    })

    return this.detail(actor, id)
  }

  /** 录入实盘数量：只接受已快照的 SKU，负数与超范围直接拒绝 */
  async record(
    actor: Actor,
    id: string,
    body: { items?: Array<{ sku?: string; countedStock?: number }> },
  ) {
    ensurePermission(actor, 'inventory.adjust', '录入盘点结果')
    const { entity } = await this.load(actor, id)
    if (entity.status !== 'draft') {
      throw new BadRequestException('盘点单已提交，不能再修改')
    }

    const patches = Array.isArray(body?.items) ? body.items : []
    if (!patches.length) throw new BadRequestException('没有需要录入的 SKU')

    const rows = await this.items.find({ where: { stocktakeId: id } })
    const bySku = new Map(rows.map((row) => [row.sku, row]))

    for (const patch of patches) {
      const sku = String(patch?.sku || '').trim()
      const row = bySku.get(sku)
      if (!row) throw new BadRequestException(`SKU ${sku} 不在本次盘点范围内`)
      const counted = Number(patch?.countedStock)
      if (!Number.isInteger(counted) || counted < 0) {
        throw new BadRequestException(`SKU ${sku} 的实盘数量必须是非负整数`)
      }
      if (counted > 100000) {
        throw new BadRequestException(`SKU ${sku} 的实盘数量超出上限`)
      }
      row.countedStock = counted
      row.diff = counted - Number(row.systemStock)
    }

    await this.items.save(
      patches
        .map((patch) => bySku.get(String(patch?.sku || '').trim()))
        .filter((row): row is StocktakeItemEntity => Boolean(row)),
    )

    return this.detail(actor, id)
  }

  /**
   * 提交盘点：按差异调整库存并写流水。
   * 差异为 0 的 SKU 不动；未录入的 SKU 视为「未盘点」，不参与调整。
   */
  async submit(actor: Actor, id: string) {
    ensurePermission(actor, 'inventory.adjust', '提交盘点单')
    const { entity, rows } = await this.load(actor, id)
    if (entity.status !== 'draft') {
      throw new BadRequestException('盘点单已提交，不能重复提交')
    }

    const counted = rows.filter((row) => row.countedStock !== null)
    if (!counted.length) {
      throw new BadRequestException('还没有录入任何实盘数量')
    }

    const diffs = counted.filter((row) => Number(row.diff) !== 0)
    const now = new Date()

    await this.dataSource.transaction(async (manager) => {
      const inventoryRepository = manager.getRepository(InventoryItemEntity)
      const movementRepository = manager.getRepository(StockMovementEntity)

      for (const row of diffs) {
        const item = await inventoryRepository.findOne({
          where: { storeId: entity.storeId, sku: row.sku },
          lock: { mode: 'pessimistic_write' },
        })
        if (!item) continue

        const beforeStock = Number(item.stock)
        const delta = Number(row.diff)
        const afterStock = beforeStock + delta
        if (afterStock < 0) {
          throw new BadRequestException(
            `SKU ${row.sku} 调整后库存为负（系统 ${beforeStock}，差异 ${delta}）`,
          )
        }

        item.stock = afterStock
        item.updatedAt = now
        await inventoryRepository.save(item)

        await movementRepository.save(
          movementRepository.create({
            id: `MV-${dateKey(now)}-${String(Date.now()).slice(-6)}${row.id}`.slice(0, 32),
            storeId: entity.storeId,
            storeName: entity.storeName,
            sku: row.sku,
            name: row.name,
            type: 'stocktake',
            quantity: delta,
            beforeStock,
            afterStock,
            refId: entity.id,
            operator: actor.name,
            note: `盘点差异调整（实盘 ${row.countedStock}）`,
            createdAt: now,
          }),
        )
      }

      entity.status = 'submitted'
      entity.submittedAt = now
      entity.diffTotal = diffs.length
      await manager.getRepository(StocktakeEntity).save(entity)
    })

    await this.auditService.record({
      actor: actor.name,
      role: actor.label,
      action: '提交盘点单',
      object: `${entity.storeName} · ${entity.id}（录入 ${counted.length}，差异 ${diffs.length}）`,
      result: 'success',
      approvalId: '—',
    })

    return this.detail(actor, id)
  }
}
