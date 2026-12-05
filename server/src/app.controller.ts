import {
  Controller,
  Get,
  Header,
  Headers,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { InjectDataSource } from '@nestjs/typeorm'
import { DataSource } from 'typeorm'
import { renderMetrics } from './common/metrics'
import {
  dbHealthSnapshot,
  ensureDbHealthMonitor,
  probeDb,
} from './common/db-health'

@Controller('api')
export class AppController {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {
    // 后台探活：让 /api/metrics 不必自己查库，数据库故障时抓取仍能返回
    ensureDbHealthMonitor(this.dataSource)
  }

  private baseInfo() {
    return {
      service: 'retailos-server',
      version: process.env.npm_package_version || '1.0.0',
      // 部署后可用 /api/health 与页面角标比对，确认跑的是哪次构建
      build: process.env.BUILD_SHA || 'dev',
      uptimeSec: Math.round(process.uptime()),
      time: new Date().toISOString(),
    }
  }

  private async databaseUp() {
    // 带超时 + 单飞，最多等待 DB_PROBE_TIMEOUT_MS（默认 2s）后判定不可用
    return probeDb(this.dataSource)
  }

  @Get('health')
  async health() {
    const base = this.baseInfo()
    if (await this.databaseUp()) {
      return { ...base, ok: true, db: 'up' }
    }
    throw new ServiceUnavailableException({
      ...base,
      ok: false,
      db: 'down',
    })
  }

  // 进程存活探针：不依赖数据库，用于容器/负载均衡重启判断
  @Get('health/live')
  live() {
    return { ...this.baseInfo(), ok: true }
  }

  // 就绪探针：数据库不可用时返回 503，摘除流量
  @Get('health/ready')
  async ready() {
    const base = this.baseInfo()
    if (await this.databaseUp()) {
      return { ...base, ok: true, db: 'up' }
    }
    throw new ServiceUnavailableException({
      ...base,
      ok: false,
      db: 'down',
    })
  }

  // Prometheus 文本指标；可用 METRICS_TOKEN 限制访问
  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics(@Headers('authorization') authorization?: string) {
    const token = process.env.METRICS_TOKEN
    if (token && authorization !== `Bearer ${token}`) {
      throw new UnauthorizedException('指标接口需要令牌')
    }
    // 只读后台探活缓存：数据库挂起时抓取不会被阻塞（否则监控自身失明）
    const snapshot = dbHealthSnapshot()
    return renderMetrics(snapshot.healthy, snapshot.ageSeconds)
  }
}
