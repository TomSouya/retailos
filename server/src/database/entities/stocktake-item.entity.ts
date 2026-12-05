import {
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm'

/**
 * 盘点明细。countedStock 为 null 表示该 SKU 尚未录入。
 * diff 在录入时计算并落库，提交时按它做库存调整。
 */
@Entity('stocktake_items')
@Unique('UQ_stocktake_items_sku', ['stocktakeId', 'sku'])
@Index('IDX_stocktake_items_batch', ['stocktakeId'])
export class StocktakeItemEntity {
  @PrimaryGeneratedColumn({ type: 'int' })
  id: number

  @Column({ name: 'stocktake_id', type: 'varchar', length: 32 })
  stocktakeId: string

  @Column({ type: 'varchar', length: 32 })
  sku: string

  @Column({ type: 'varchar', length: 128 })
  name: string

  @Column({ type: 'varchar', length: 16 })
  unit: string

  @Column({ name: 'system_stock', type: 'int' })
  systemStock: number

  @Column({ name: 'counted_stock', type: 'int', nullable: true })
  countedStock: number | null

  @Column({ type: 'int', nullable: true })
  diff: number | null
}
