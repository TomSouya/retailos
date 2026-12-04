import { STORES } from './data'

const STORE_PROFILES: Record<string, { phone: string; openedAt: string }> = {
  S001: { phone: '021-6200 1001', openedAt: '2022-03-18' },
  S002: { phone: '021-6400 2002', openedAt: '2022-06-25' },
  S003: { phone: '021-5800 3003', openedAt: '2023-01-12' },
  S004: { phone: '0571-8800 4004', openedAt: '2023-04-20' },
  S005: { phone: '020-3800 5005', openedAt: '2022-11-08' },
  S006: { phone: '0755-8600 6006', openedAt: '2023-07-16' },
  S007: { phone: '028-6600 7007', openedAt: '2024-01-28' },
  S008: { phone: '023-6300 8008', openedAt: '2024-05-30' },
}

export const STORE_SEED = STORES.map((store) => ({
  id: store.id,
  name: store.name,
  city: store.city,
  region: store.region,
  manager: store.manager,
  phone: STORE_PROFILES[store.id]?.phone || '—',
  status: store.status,
  openedAt: STORE_PROFILES[store.id]?.openedAt || '2024-01-01',
}))

const BASE_MEMBER_SEED = [
  {
    id: 'MB-0001',
    name: '张女士',
    phone: '13800001001',
    level: 'gold',
    storeId: 'S001',
    points: 2860,
    joinedAt: '2024-06-12 10:20',
    status: 'normal',
  },
  {
    id: 'MB-0002',
    name: '李女士',
    phone: '13800001002',
    level: 'gold',
    storeId: 'S002',
    points: 1980,
    joinedAt: '2024-09-03 15:45',
    status: 'normal',
  },
  {
    id: 'MB-0003',
    name: '王先生',
    phone: '13800001003',
    level: 'diamond',
    storeId: 'S003',
    points: 5620,
    joinedAt: '2023-11-20 09:10',
    status: 'normal',
  },
  {
    id: 'MB-0004',
    name: '赵女士',
    phone: '13800001004',
    level: 'silver',
    storeId: 'S001',
    points: 860,
    joinedAt: '2025-03-15 18:30',
    status: 'normal',
  },
  {
    id: 'MB-0005',
    name: '陈先生',
    phone: '13800001005',
    level: 'silver',
    storeId: 'S004',
    points: 1120,
    joinedAt: '2024-12-01 12:05',
    status: 'normal',
  },
  {
    id: 'MB-0006',
    name: '林女士',
    phone: '13800001006',
    level: 'gold',
    storeId: 'S005',
    points: 2400,
    joinedAt: '2024-02-08 11:50',
    status: 'normal',
  },
  {
    id: 'MB-0007',
    name: '何先生',
    phone: '13800001007',
    level: 'basic',
    storeId: 'S007',
    points: 320,
    joinedAt: '2026-05-22 14:10',
    status: 'dormant',
  },
  {
    id: 'MB-0008',
    name: '周女士',
    phone: '13800001008',
    level: 'basic',
    storeId: 'S006',
    points: 180,
    joinedAt: '2025-08-09 16:40',
    status: 'dormant',
  },
]

/**
 * 会员：原有 8 位保留为「高保真样本」，其余门店按确定性规则各生成 2 位。
 * 不补齐的话，50 家门店里只有 7 家有会员，会员订单占比会被稀释到个位数，
 * 看起来像「会员体系失效」，实际是数据没铺开。
 */
function buildMembers() {
  const covered = new Set(BASE_MEMBER_SEED.map((item) => item.storeId))
  const levels = ['gold', 'silver', 'normal'] as const
  const surnames = ['李', '王', '陈', '刘', '杨', '黄', '周', '吴', '徐', '孙', '马', '朱']
  const titles = ['女士', '先生']
  const generated: Array<Record<string, any>> = []
  let sequence = BASE_MEMBER_SEED.length

  STORES.filter((store) => !covered.has(store.id)).forEach((store, storeIndex) => {
    for (let index = 0; index < 2; index += 1) {
      sequence += 1
      const seed = storeIndex * 13 + index * 7
      generated.push({
        id: `MB-${String(sequence).padStart(4, '0')}`,
        name: `${surnames[seed % surnames.length]}${titles[seed % titles.length]}`,
        phone: `139${String(10000000 + seed * 137 + Number(store.id.slice(1)) * 971).slice(-8)}`,
        level: levels[seed % levels.length],
        storeId: store.id,
        points: 200 + ((seed * 53) % 2600),
        joinedAt: `2025-${String((seed % 12) + 1).padStart(2, '0')}-${String((seed % 27) + 1).padStart(2, '0')} 10:00`,
        status: 'normal',
      })
    }
  })

  return [...BASE_MEMBER_SEED, ...generated]
}

export const MEMBER_SEED = buildMembers()
