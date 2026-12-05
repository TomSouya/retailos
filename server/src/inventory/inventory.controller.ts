import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common'
import { InventoryService } from './inventory.service'
import { StocktakeService } from './stocktake.service'
import { JwtAuthGuard } from '../auth/jwt-auth.guard'

@Controller('api')
@UseGuards(JwtAuthGuard)
export class InventoryController {
  constructor(
    private readonly inventoryService: InventoryService,
    private readonly stocktakeService: StocktakeService,
  ) {}

  @Get('inventory')
  async list(
    @Req() request: any,
    @Query('search') search?: string,
    @Query('category') category?: string,
    @Query('status') status?: string,
    @Query('storeId') storeId?: string,
  ) {
    return {
      items: await this.inventoryService.list(request.actor, {
        search,
        category,
        status,
        storeId,
      }),
    }
  }

  @Patch('inventory/:sku/adjust')
  async adjust(
    @Req() request: any,
    @Param('sku') sku: string,
    @Body() body: { storeId?: string; delta?: number; reason?: string },
  ) {
    return this.inventoryService.adjust(request.actor, sku, body)
  }

  @Get('stocktakes')
  async stocktakes(
    @Req() request: any,
    @Query('storeId') storeId?: string,
    @Query('status') status?: string,
  ) {
    return { stocktakes: await this.stocktakeService.list(request.actor, { storeId, status }) }
  }

  @Post('stocktakes')
  async createStocktake(
    @Req() request: any,
    @Body() body: { storeId?: string; note?: string },
  ) {
    return this.stocktakeService.create(request.actor, body)
  }

  @Get('stocktakes/:id')
  async stocktakeDetail(@Req() request: any, @Param('id') id: string) {
    return this.stocktakeService.detail(request.actor, id)
  }

  @Patch('stocktakes/:id/items')
  async recordStocktake(
    @Req() request: any,
    @Param('id') id: string,
    @Body() body: { items?: Array<{ sku?: string; countedStock?: number }> },
  ) {
    return this.stocktakeService.record(request.actor, id, body)
  }

  @Post('stocktakes/:id/submit')
  async submitStocktake(@Req() request: any, @Param('id') id: string) {
    return this.stocktakeService.submit(request.actor, id)
  }

  @Get('stock-movements')
  async movements(
    @Req() request: any,
    @Query('storeId') storeId?: string,
    @Query('sku') sku?: string,
    @Query('limit') limit?: string,
  ) {
    return {
      movements: await this.inventoryService.movements(request.actor, {
        storeId,
        sku,
        limit: Number(limit) || 50,
      }),
    }
  }
}
