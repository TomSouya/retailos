import { MigrationInterface, QueryRunner } from 'typeorm'

/**
 * 库存盘点：盘点单 + 明细两张表。
 * 明细用 (stocktake_id, sku) 唯一约束防止同一单重复录入同一 SKU。
 */
export class Stocktake1700000014000 implements MigrationInterface {
  name = 'Stocktake1700000014000'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS \`stocktakes\` (
        \`id\` varchar(32) NOT NULL,
        \`store_id\` varchar(16) NOT NULL,
        \`store_name\` varchar(64) NOT NULL,
        \`status\` varchar(16) NOT NULL DEFAULT 'draft',
        \`note\` varchar(200) NULL,
        \`created_by\` varchar(32) NOT NULL,
        \`created_at\` datetime(3) NOT NULL,
        \`submitted_at\` datetime(3) NULL,
        \`items_total\` int NOT NULL DEFAULT 0,
        \`diff_total\` int NOT NULL DEFAULT 0,
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_stocktakes_store\` (\`store_id\`, \`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `)

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS \`stocktake_items\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`stocktake_id\` varchar(32) NOT NULL,
        \`sku\` varchar(32) NOT NULL,
        \`name\` varchar(128) NOT NULL,
        \`unit\` varchar(16) NOT NULL,
        \`system_stock\` int NOT NULL,
        \`counted_stock\` int NULL,
        \`diff\` int NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`UQ_stocktake_items_sku\` (\`stocktake_id\`, \`sku\`),
        INDEX \`IDX_stocktake_items_batch\` (\`stocktake_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `stocktake_items`')
    await queryRunner.query('DROP TABLE IF EXISTS `stocktakes`')
  }
}
