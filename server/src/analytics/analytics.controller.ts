import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { JwtAuthGuard } from '../auth/jwt-auth.guard'
import { AnalyticsService } from './analytics.service'

@Controller('api/dashboard')
@UseGuards(JwtAuthGuard)
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('inventory-health')
  async inventoryHealth(
    @Req() request: any,
    @Query('range') range?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('storeId') storeId?: string,
  ) {
    return this.analytics.inventoryHealth(request.actor, {
      range,
      month,
      year,
      storeId,
    })
  }

  @Get()
  async dashboard(
    @Req() request: any,
    @Query('range') range?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('storeId') storeId?: string,
  ) {
    return this.analytics.dashboard(request.actor, range, { month, year, storeId })
  }
}
