import { Column, Entity, Index, PrimaryColumn } from 'typeorm'

/**
 * 盘点单。创建时快照当前库存为 system_stock，录入实盘后按差异调整。
 * 状态只有 draft / submitted 两态——PRD 只要求「盘点差异记录」，未要求审批流。
 */
@Entity('stocktakes')
@Index('IDX_stocktakes_store', ['storeId', 'createdAt'])
export class StocktakeEntity {
  @PrimaryColumn({ type: 'varchar', length: 32 })
  id: string

  @Column({ name: 'store_id', type: 'varchar', length: 16 })
  storeId: string

  @Column({ name: 'store_name', type: 'varchar', length: 64 })
  storeName: string

  @Column({ type: 'varchar', length: 16, default: 'draft' })
  status: string

  @Column({ type: 'varchar', length: 200, nullable: true })
  note: string | null

  @Column({ name: 'created_by', type: 'varchar', length: 32 })
  createdBy: string

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date

  @Column({
    name: 'submitted_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
  })
  submittedAt: Date | null

  @Column({ name: 'items_total', type: 'int', default: 0 })
  itemsTotal: number

  /** 有差异的 SKU 数（提交时回填） */
  @Column({ name: 'diff_total', type: 'int', default: 0 })
  diffTotal: number
}
