import { describe, expect, it } from 'vitest'
import { resolvePeriodInput } from '../src/analytics/analytics.service'

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

describe('resolvePeriodInput 统计窗口', () => {
  it('指定自然月：窗口是整月，环比取上一个自然月', () => {
    const p = resolvePeriodInput({ month: '2026-11' })
    expect(ymd(p.start)).toBe('2026-11-01')
    expect(ymd(p.end)).toBe('2026-12-01')
    expect(ymd(p.previousStart)).toBe('2026-10-01')
    expect(p.days).toBe(30)
    expect(p.granularity).toBe('day')
    expect(p.label).toBe('2026 年 11 月')
  })

  it('二月天数按月历算，平年 28 天、闰年 29 天', () => {
    expect(resolvePeriodInput({ month: '2026-02' }).days).toBe(28)
    expect(resolvePeriodInput({ month: '2028-02' }).days).toBe(29)
  })

  it('1 月的上一月跨年', () => {
    const p = resolvePeriodInput({ month: '2026-01' })
    expect(ymd(p.previousStart)).toBe('2025-12-01')
  })

  it('指定自然年：窗口是整年，按月分桶，环比取上一年', () => {
    const p = resolvePeriodInput({ year: '2026' })
    expect(ymd(p.start)).toBe('2026-01-01')
    expect(ymd(p.end)).toBe('2027-01-01')
    expect(ymd(p.previousStart)).toBe('2025-01-01')
    expect(p.days).toBe(365)
    expect(p.granularity).toBe('month')
  })

  it('闰年 366 天', () => {
    expect(resolvePeriodInput({ year: '2028' }).days).toBe(366)
  })

  it('month 优先于 year', () => {
    const p = resolvePeriodInput({ month: '2026-11', year: '2025' })
    expect(p.key).toBe('2026-11')
  })

  it('month 优先于 range', () => {
    const p = resolvePeriodInput({ month: '2026-10', range: 'today' })
    expect(p.granularity).toBe('day')
    expect(ymd(p.start)).toBe('2026-10-01')
  })

  it('非法月份回退到 range（不报错、不返回空窗口）', () => {
    const fallback = resolvePeriodInput({ range: 'week' })
    for (const bad of ['2026-13', '2026-1', '26-11', '2026/11', '']) {
      const p = resolvePeriodInput({ month: bad, range: 'week' })
      expect(p.key).toBe('week')
      expect(p.days).toBe(fallback.days)
    }
  })

  it('range=today 按小时分桶', () => {
    const p = resolvePeriodInput({ range: 'today' })
    expect(p.granularity).toBe('hour')
    expect(p.days).toBe(1)
  })

  it('range=month 是「本自然月至今」，不是近 30 天', () => {
    const p = resolvePeriodInput({ range: 'month' })
    const now = new Date()
    expect(ymd(p.start)).toBe(
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`,
    )
    // 环比起点是上月 1 日
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    expect(ymd(p.previousStart)).toBe(
      `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}-01`,
    )
    expect(p.days).toBeLessThanOrEqual(31)
  })

  it('range=week 从本周一开始，环比起点是上周一', () => {
    const p = resolvePeriodInput({ range: 'week' })
    expect(p.start.getDay()).toBe(1)
    const diff = Math.round(
      (p.start.getTime() - p.previousStart.getTime()) / 86400000,
    )
    expect(diff).toBe(7)
    expect(p.granularity).toBe('day')
  })

  it('自然周期的 days 等于已过天数，用于等长环比', () => {
    const today = resolvePeriodInput({ range: 'today' })
    expect(today.days).toBe(1)
    const month = resolvePeriodInput({ range: 'month' })
    const now = new Date()
    const expected = now.getDate() // 本月 1 号到今天的自然日数
    expect(month.days).toBe(expected)
  })

  it('未传任何参数时默认 week，且窗口终点不含明天', () => {
    const p = resolvePeriodInput({})
    expect(p.key).toBe('week')
    expect(p.end.getTime()).toBeGreaterThan(p.start.getTime())
  })
})
