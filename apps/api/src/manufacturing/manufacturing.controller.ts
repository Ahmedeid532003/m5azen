import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MfgCostSource, MfgWasteKind } from '@prisma/client';
import { ManufacturingService } from './manufacturing.service';

class BomLineDto {
  @IsString() componentProductId!: string;
  @IsNumber() quantityPerUnit!: number;
  @IsOptional() @IsNumber() scrapPercent?: number;
}

class BomDto {
  @IsString() finishedProductId!: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsArray() @ValidateNested({ each: true }) @Type(() => BomLineDto)
  lines!: BomLineDto[];
}

class CreateOrderDto {
  @IsString() finishedProductId!: string;
  @IsNumber() plannedQty!: number;
  @IsString() materialWarehouseId!: string;
  @IsString() outputWarehouseId!: string;
  @IsOptional() @IsString() bomId?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsBoolean() release?: boolean;
}

class IssueLineDto {
  @IsString() productId!: string;
  @IsNumber() quantity!: number;
}

class IssueDto {
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => IssueLineDto)
  lines?: IssueLineDto[];
  @IsOptional() @IsBoolean() fromBom?: boolean;
  @IsOptional() @IsString() notes?: string;
}

class LaborDto {
  @IsString() description!: string;
  @IsOptional() @IsNumber() hours?: number;
  @IsOptional() @IsNumber() rate?: number;
  @IsOptional() @IsNumber() amount?: number;
  @IsOptional() @IsString() entryDate?: string;
  @IsOptional() @IsEnum(MfgCostSource) sourceKind?: MfgCostSource;
  @IsOptional() @IsString() sourceAccountId?: string;
}

class OverheadDto {
  @IsString() description!: string;
  @IsNumber() amount!: number;
  @IsOptional() @IsString() basis?: string;
  @IsOptional() @IsString() entryDate?: string;
  @IsOptional() @IsEnum(MfgCostSource) sourceKind?: MfgCostSource;
  @IsOptional() @IsString() sourceAccountId?: string;
}

class WasteDto {
  @IsEnum(MfgWasteKind) kind!: MfgWasteKind;
  @IsOptional() @IsNumber() quantity?: number;
  @IsOptional() @IsNumber() amount?: number;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() productId?: string;
  @IsOptional() @IsString() warehouseId?: string;
}

class ReceiptDto {
  @IsNumber() acceptedQty!: number;
  @IsOptional() @IsNumber() rejectedQty?: number;
  @IsOptional() @IsNumber() unitCost?: number;
  @IsOptional() @IsBoolean() chargeRejectedAsAbnormal?: boolean;
  @IsOptional() @IsString() notes?: string;
}

class CloseDto {
  @IsOptional() @IsBoolean() writeOffVariance?: boolean;
}

class VoidDto {
  @IsOptional() @IsString() reason?: string;
}

@Controller('manufacturing')
export class ManufacturingController {
  constructor(private service: ManufacturingService) {}

  @Get('boms')
  listBoms() {
    return this.service.listBoms();
  }

  @Get('boms/:id')
  getBom(@Param('id') id: string) {
    return this.service.getBom(id);
  }

  @Post('boms')
  upsertBom(@Body() dto: BomDto) {
    return this.service.upsertBom(dto);
  }

  @Get('wip-reconciliation')
  wipReconciliation() {
    return this.service.wipReconciliation();
  }

  @Get('orders')
  listOrders(@Query('status') status?: string, @Query('productId') productId?: string) {
    return this.service.listOrders({ status, productId });
  }

  @Get('orders/:id')
  getOrder(@Param('id') id: string) {
    return this.service.getOrder(id);
  }

  @Get('orders/:id/cost-card')
  costCard(@Param('id') id: string) {
    return this.service.orderCostCard(id);
  }

  @Get('orders/:id/bom-requirements')
  bomRequirements(@Param('id') id: string) {
    return this.service.bomRequirements(id);
  }

  @Post('orders')
  createOrder(@Body() dto: CreateOrderDto) {
    return this.service.createOrder(dto);
  }

  @Post('orders/:id/release')
  release(@Param('id') id: string) {
    return this.service.releaseOrder(id);
  }

  @Post('orders/:id/cancel')
  cancel(@Param('id') id: string) {
    return this.service.cancelOrder(id);
  }

  @Post('orders/:id/issue')
  issue(@Param('id') id: string, @Body() dto: IssueDto) {
    return this.service.issueMaterials(id, dto);
  }

  @Post('orders/:id/labor')
  labor(@Param('id') id: string, @Body() dto: LaborDto) {
    return this.service.addLabor(id, dto);
  }

  @Post('orders/:id/overhead')
  overhead(@Param('id') id: string, @Body() dto: OverheadDto) {
    return this.service.addOverhead(id, dto);
  }

  @Post('orders/:id/waste')
  waste(@Param('id') id: string, @Body() dto: WasteDto) {
    return this.service.addWaste(id, dto);
  }

  @Post('orders/:id/receive')
  receive(@Param('id') id: string, @Body() dto: ReceiptDto) {
    return this.service.receiveFinished(id, dto);
  }

  @Post('orders/:id/close')
  close(@Param('id') id: string, @Body() dto: CloseDto) {
    return this.service.closeOrder(id, dto);
  }

  @Post('issues/:id/void')
  voidIssue(@Param('id') id: string, @Body() dto: VoidDto) {
    return this.service.voidIssue(id, dto.reason);
  }

  @Post('labor/:id/void')
  voidLabor(@Param('id') id: string, @Body() dto: VoidDto) {
    return this.service.voidLabor(id, dto.reason);
  }

  @Post('overhead/:id/void')
  voidOverhead(@Param('id') id: string, @Body() dto: VoidDto) {
    return this.service.voidOverhead(id, dto.reason);
  }
}
