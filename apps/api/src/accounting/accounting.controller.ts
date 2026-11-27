import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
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
import {
  AccountSubledger,
  AccountType,
  AccountingEvent,
  AccountingPartyType,
  AccountingPostQueueStatus,
  AccountingRole,
  AccountResolutionMode,
  JournalEntryStatus,
  MappingAmountSource,
  MappingSide,
  Role,
} from '@prisma/client';
import { Roles } from '../common/guards';
import { AccountsService } from './accounts.service';
import { JournalService } from './journal.service';
import { OpeningService } from './opening.service';
import { MappingService } from './mapping.service';
import { AccountingReportsService } from './reports.service';
import { QueueService } from './queue.service';
import { PostingService } from './posting.service';
import { CogsReconcileService } from './cogs-reconcile.service';
import { DepreciationService } from './depreciation.service';
import { ClosingService } from './closing.service';
import { CostCentersService } from './cost-centers.service';
import { ReconciliationService } from './reconciliation.service';
import { SubledgerService } from './subledger.service';
import { AdjustmentsService, AdjustmentTemplateKey } from './adjustments.service';
import { BudgetService } from './budget.service';

class JournalLineDto {
  @IsString() accountId!: string;
  @IsOptional() @IsNumber() debit?: number;
  @IsOptional() @IsNumber() credit?: number;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsEnum(AccountingPartyType) partyType?: AccountingPartyType;
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() supplierId?: string;
  @IsOptional() @IsString() costCenterId?: string;
  @IsOptional() @IsNumber() lineOrder?: number;
}

class JournalDraftDto {
  @IsString() entryDate!: string;
  @IsOptional() @IsString() description?: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => JournalLineDto)
  lines!: JournalLineDto[];
}

class JournalReverseDto {
  @IsOptional() @IsString() entryDate?: string;
  @IsOptional() @IsString() reason?: string;
}

class AccountDto {
  @IsOptional() @IsString() code?: string;
  @IsString() name!: string;
  @IsEnum(AccountType) type!: AccountType;
  @IsOptional() @IsString() parentId?: string;
  @IsOptional() @IsBoolean() isPostable?: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() cashAccountId?: string;
  @IsOptional() @IsEnum(AccountSubledger) subledger?: AccountSubledger;
  @IsOptional() @IsNumber() sortOrder?: number;
  @IsOptional() @IsString() costCenterId?: string;
  @IsOptional() @IsString() notes?: string;
}

class AccountUpdateDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsEnum(AccountType) type?: AccountType;
  @IsOptional() @IsString() parentId?: string | null;
  @IsOptional() @IsBoolean() isPostable?: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() cashAccountId?: string | null;
  @IsOptional() @IsEnum(AccountSubledger) subledger?: AccountSubledger;
  @IsOptional() @IsNumber() sortOrder?: number;
  @IsOptional() @IsString() costCenterId?: string | null;
  @IsOptional() @IsString() notes?: string | null;
}

class OpeningBatchDto {
  @IsNumber() year!: number;
  @IsOptional() @IsString() notes?: string;
}

class OpeningLineDto {
  @IsString() accountId!: string;
  @IsOptional() @IsNumber() debit?: number;
  @IsOptional() @IsNumber() credit?: number;
  @IsOptional() @IsEnum(AccountingPartyType) partyType?: AccountingPartyType;
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() supplierId?: string;
  @IsOptional() @IsString() notes?: string;
}

class MappingLineDto {
  @IsEnum(AccountingRole) role!: AccountingRole;
  @IsEnum(MappingSide) side!: MappingSide;
  @IsOptional() @IsEnum(AccountResolutionMode) resolutionMode?: AccountResolutionMode;
  @IsEnum(MappingAmountSource) amountSource!: MappingAmountSource;
  @IsOptional() @IsNumber() amountParam?: number;
  @IsOptional() @IsString() accountId?: string;
  @IsOptional() @IsBoolean() isRequired?: boolean;
  @IsOptional() @IsNumber() lineOrder?: number;
  @IsOptional() @IsString() notes?: string;
}

class MappingUpsertDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => MappingLineDto)
  lines!: MappingLineDto[];
}

class CostCenterDto {
  @IsString() code!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() parentId?: string | null;
  @IsOptional() @IsNumber() budgetAmount?: number | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class CostCenterUpdateDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() parentId?: string | null;
  @IsOptional() @IsNumber() budgetAmount?: number | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class CloseYearDto {
  @IsNumber() year!: number;
}

class CloseMonthDto {
  @IsNumber() year!: number;
  @IsNumber() month!: number;
}

class ReopenMonthDto {
  @IsNumber() year!: number;
  @IsNumber() month!: number;
  @IsString() reason!: string;
}

class ReopenYearDto {
  @IsNumber() year!: number;
  @IsString() reason!: string;
}

class BudgetLineDto {
  @IsNumber() fiscalYear!: number;
  @IsOptional() @IsNumber() fiscalMonth?: number | null;
  @IsOptional() @IsString() accountId?: string | null;
  @IsOptional() @IsString() costCenterId?: string | null;
  @IsNumber() amount!: number;
  @IsOptional() @IsNumber() alertThresholdPct?: number | null;
  @IsOptional() @IsBoolean() requireApprovalOverBudget?: boolean;
  @IsOptional() @IsString() notes?: string | null;
}

class BudgetLineUpdateDto {
  @IsOptional() @IsNumber() fiscalYear?: number;
  @IsOptional() @IsNumber() fiscalMonth?: number | null;
  @IsOptional() @IsString() accountId?: string | null;
  @IsOptional() @IsString() costCenterId?: string | null;
  @IsOptional() @IsNumber() amount?: number;
  @IsOptional() @IsNumber() alertThresholdPct?: number | null;
  @IsOptional() @IsBoolean() requireApprovalOverBudget?: boolean;
  @IsOptional() @IsString() notes?: string | null;
}

class AdjustmentCreateDto {
  @IsString() templateKey!: AdjustmentTemplateKey;
  @IsString() entryDate!: string;
  @IsNumber() amount!: number;
  @IsOptional() @IsString() note?: string;
  @IsOptional() @IsString() debitAccountId?: string;
  @IsOptional() @IsString() creditAccountId?: string;
  @IsOptional() @IsString() cashAccountId?: string;
  @IsOptional() @IsNumber() months?: number;
  @IsOptional() @IsBoolean() post?: boolean;
}

@Controller('accounting')
export class AccountingController {
  constructor(
    private accounts: AccountsService,
    private journals: JournalService,
    private openings: OpeningService,
    private mappings: MappingService,
    private reports: AccountingReportsService,
    private queue: QueueService,
    private posting: PostingService,
    private cogsReconcile: CogsReconcileService,
    private depreciation: DepreciationService,
    private closing: ClosingService,
    private costCenters: CostCentersService,
    private reconciliation: ReconciliationService,
    private subledger: SubledgerService,
    private adjustments: AdjustmentsService,
    private budgets: BudgetService,
  ) {}

  // ── Accounts ──────────────────────────────────────────
  @Get('accounts/tree')
  accountsTree(@Query('activeOnly') activeOnly?: string) {
    return this.accounts.tree(activeOnly === '1' || activeOnly === 'true');
  }

  @Get('accounts/suggest-code')
  suggestAccountCode(@Query('parentId') parentId?: string) {
    return this.accounts.suggestCode(parentId || null);
  }

  @Get('accounts/export')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  async exportAccounts(@Res() res: Response) {
    const { buffer, filename } = await this.accounts.exportWorkbook();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @Post('accounts/import')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 8 * 1024 * 1024 } }))
  importAccounts(
    @UploadedFile() file: { buffer?: Buffer; originalname?: string } | undefined,
    @Req() req: { user: { userId: string } },
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('اختر ملف Excel');
    return this.accounts.importFile(file.buffer, file.originalname || 'accounts.xlsx', req.user.userId);
  }

  @Get('accounts')
  listAccounts(
    @Query('type') type?: AccountType,
    @Query('q') q?: string,
    @Query('activeOnly') activeOnly?: string,
    @Query('includeSystem') includeSystem?: string,
  ) {
    return this.accounts.list({
      type,
      q,
      activeOnly: activeOnly === '1' || activeOnly === 'true',
      includeSystem: includeSystem === '1' || includeSystem === 'true',
    });
  }

  @Get('accounts/:id')
  getAccount(@Param('id') id: string) {
    return this.accounts.findOne(id);
  }

  @Post('accounts')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createAccount(@Body() dto: AccountDto, @Req() req: { user: { userId: string } }) {
    return this.accounts.create(dto, req.user.userId);
  }

  @Patch('accounts/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  updateAccount(
    @Param('id') id: string,
    @Body() dto: AccountUpdateDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.accounts.update(id, dto, req.user.userId);
  }

  @Delete('accounts/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  deleteAccount(@Param('id') id: string, @Req() req: { user: { userId: string } }) {
    return this.accounts.remove(id, req.user.userId);
  }

  // ── Journals ──────────────────────────────────────────
  @Get('journals')
  listJournals(
    @Query('status') status?: JournalEntryStatus,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sourceType') sourceType?: AccountingEvent,
    @Query('q') q?: string,
    @Query('number') number?: string,
    @Query('accountId') accountId?: string,
    @Query('createdById') createdById?: string,
    @Query('sort') sort?: 'asc' | 'desc',
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.journals.list({
      status,
      from,
      to,
      sourceType,
      q,
      number,
      accountId,
      createdById,
      sort: sort === 'asc' || sort === 'desc' ? sort : undefined,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get('journals/:id')
  getJournal(@Param('id') id: string) {
    return this.journals.findOne(id);
  }

  @Post('journals')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createJournal(@Body() dto: JournalDraftDto, @Req() req: { user: { userId: string } }) {
    return this.journals.createDraft({ ...dto, createdById: req.user.userId });
  }

  @Patch('journals/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  updateJournal(
    @Param('id') id: string,
    @Body() dto: Partial<JournalDraftDto>,
    @Req() req: { user: { userId: string } },
  ) {
    return this.journals.updateDraft(id, { ...dto, userId: req.user.userId });
  }

  @Post('journals/:id/post')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  postJournal(@Param('id') id: string, @Req() req: { user: { userId: string } }) {
    return this.journals.post(id, req.user.userId);
  }

  @Post('journals/:id/reverse')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  reverseJournal(
    @Param('id') id: string,
    @Body() dto: JournalReverseDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.journals.reverse(id, { ...dto, userId: req.user.userId });
  }

  @Delete('journals/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  deleteJournal(@Param('id') id: string, @Req() req: { user: { userId: string } }) {
    return this.journals.deleteDraft(id, req.user.userId);
  }

  // ── Openings ──────────────────────────────────────────
  @Get('openings')
  listOpenings(@Query('year') year?: string) {
    return this.openings.listBatches(year ? Number(year) : undefined);
  }

  @Get('openings/:id')
  getOpening(@Param('id') id: string) {
    return this.openings.findBatch(id);
  }

  @Post('openings')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createOpening(@Body() dto: OpeningBatchDto, @Req() req: { user: { userId: string } }) {
    return this.openings.createDraftBatch(dto.year, dto.notes, req.user.userId);
  }

  @Post('openings/:id/lines')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  addOpeningLine(
    @Param('id') id: string,
    @Body() dto: OpeningLineDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.openings.addLine(id, dto, req.user.userId);
  }

  @Patch('openings/lines/:lineId')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  updateOpeningLine(
    @Param('lineId') lineId: string,
    @Body() dto: Partial<OpeningLineDto>,
    @Req() req: { user: { userId: string } },
  ) {
    return this.openings.updateLine(lineId, dto, req.user.userId);
  }

  @Delete('openings/lines/:lineId')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  deleteOpeningLine(@Param('lineId') lineId: string, @Req() req: { user: { userId: string } }) {
    return this.openings.deleteLine(lineId, req.user.userId);
  }

  @Post('openings/:id/apply')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  applyOpening(@Param('id') id: string, @Req() req: { user: { userId: string } }) {
    return this.openings.applyBatch(id, req.user.userId);
  }

  @Post('openings/:id/reverse')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  reverseOpening(
    @Param('id') id: string,
    @Body() dto: JournalReverseDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.openings.reverseBatch(id, req.user.userId, dto.reason);
  }

  // ── Mappings ──────────────────────────────────────────
  @Get('mappings')
  listMappings() {
    return this.mappings.list();
  }

  @Get('mappings/:event')
  getMapping(@Param('event') event: AccountingEvent) {
    return this.mappings.getMapping(event);
  }

  @Put('mappings/:event')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  upsertMapping(
    @Param('event') event: AccountingEvent,
    @Body() dto: MappingUpsertDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.mappings.upsertLines(event, dto.lines, req.user.userId);
  }

  // ── Reports ───────────────────────────────────────────
  @Get('reports/trial-balance')
  trialBalance(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('mode') mode?: 'opening' | 'movement' | 'closing' | 'adjusted',
    @Query('costCenterId') costCenterId?: string,
    @Query('parentId') parentId?: string,
    @Query('onlyWithMovement') onlyWithMovement?: string,
    @Query('includeNonPostable') includeNonPostable?: string,
  ) {
    return this.reports.trialBalance(from, to, {
      mode,
      costCenterId,
      parentId,
      onlyWithMovement,
      includeNonPostable,
    });
  }

  @Get('reports/gl')
  generalLedger(
    @Query('accountId') accountId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.reports.generalLedger(accountId, from, to);
  }

  @Get('reports/dashboard')
  dashboard(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.dashboardTotals(from, to);
  }

  // ── Queue / seed ──────────────────────────────────────
  @Get('queue')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  listQueue(@Query('status') status?: AccountingPostQueueStatus) {
    return this.queue.list(status);
  }

  @Post('queue/process')
  @Roles(Role.ADMIN)
  async processQueue(@Req() req: { user: { userId: string } }) {
    const item = await this.queue.claimNext(req.user.userId, 60_000);
    if (!item) return { processed: false, item: null };
    const entry = await this.posting.processQueueItem(item);
    return { processed: true, item, entry };
  }

  @Post('queue/:id/retry')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  retryQueue(
    @Param('id') id: string,
    @Body() body?: { reason?: string },
  ) {
    return this.queue.retry(id, body?.reason);
  }

  @Post('queue/:id/cancel')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  cancelQueue(
    @Param('id') id: string,
    @Body() body?: { reason?: string },
  ) {
    return this.queue.cancel(id, body?.reason);
  }

  @Post('seed')
  @Roles(Role.ADMIN)
  seed(@Req() req: { user: { userId: string } }) {
    return this.mappings.seed(req.user.userId);
  }

  @Post('cogs/sweep')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  sweepCogs() {
    return this.cogsReconcile.sweepDirty(50);
  }

  @Get('reports/balance-sheet')
  balanceSheet(@Query('asOf') asOf?: string) {
    return this.reports.balanceSheet(asOf);
  }

  @Get('reports/income-statement')
  incomeStatement(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('costCenterId') costCenterId?: string,
  ) {
    return this.reports.incomeStatement(from, to, { costCenterId });
  }

  @Get('reports/cash-flow')
  cashFlow(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('method') method?: 'direct' | 'indirect',
  ) {
    return this.reports.cashFlowStatement(from, to, { method });
  }

  @Get('reports/tax')
  taxReport(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.taxReport(from, to);
  }

  @Get('reports/ar')
  arAging() {
    return this.reports.arAging();
  }

  @Get('reports/ap')
  apAging() {
    return this.reports.apAging();
  }

  @Get('reports/cost-centers')
  costCenterReport(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.costCenterReport(from, to);
  }

  @Get('reports/ratios')
  financialRatios(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.financialRatios(from, to);
  }

  @Get('reports/reconciliation')
  reconciliationAudit() {
    return this.reconciliation.runAudit();
  }

  // ── Budget (ميزانية تقديرية) ───────────────────────────
  @Get('budgets')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  listBudgets(@Query('year') year?: string, @Query('month') month?: string) {
    return this.budgets.list(Number(year), month != null && month !== '' ? Number(month) : undefined);
  }

  @Get('budgets/variance')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  budgetVariance(@Query('year') year?: string, @Query('month') month?: string) {
    return this.budgets.varianceReport(
      Number(year),
      month != null && month !== '' ? Number(month) : undefined,
    );
  }

  @Post('budgets')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createBudget(@Body() dto: BudgetLineDto, @Req() req: { user: { userId: string } }) {
    return this.budgets.create(dto, req.user.userId);
  }

  @Patch('budgets/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  updateBudget(
    @Param('id') id: string,
    @Body() dto: BudgetLineUpdateDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.budgets.update(id, dto, req.user.userId);
  }

  @Delete('budgets/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  deleteBudget(@Param('id') id: string, @Req() req: { user: { userId: string } }) {
    return this.budgets.remove(id, req.user.userId);
  }

  // ── Subledger (أستاذ مساعد) ────────────────────────────
  @Get('subledger/customers')
  subledgerCustomers(@Query('asOf') asOf?: string, @Query('q') q?: string) {
    return this.subledger.customers(asOf, q);
  }

  @Get('subledger/suppliers')
  subledgerSuppliers(@Query('asOf') asOf?: string, @Query('q') q?: string) {
    return this.subledger.suppliers(asOf, q);
  }

  @Get('subledger/fixed-assets')
  subledgerFixedAssets(@Query('q') q?: string) {
    return this.subledger.fixedAssets(q);
  }

  @Get('subledger/:kind/:partyId/movements')
  subledgerPartyMovements(
    @Param('kind') kind: 'customers' | 'suppliers',
    @Param('partyId') partyId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    if (kind !== 'customers' && kind !== 'suppliers') {
      throw new BadRequestException('نوع الأستاذ المساعد غير صالح');
    }
    return this.subledger.partyMovements(kind, partyId, from, to);
  }

  // ── Cost centers ──────────────────────────────────────
  @Get('cost-centers')
  listCostCenters(@Query('activeOnly') activeOnly?: string) {
    return this.costCenters.list(activeOnly === '1' || activeOnly === 'true');
  }

  @Get('cost-centers/tree')
  costCentersTree(@Query('activeOnly') activeOnly?: string) {
    return this.costCenters.tree(activeOnly === '1' || activeOnly === 'true');
  }

  @Post('cost-centers/seed-defaults')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  seedCostCenters(@Req() req: { user: { userId: string } }) {
    return this.costCenters.seedDefaults(req.user.userId);
  }

  @Get('cost-centers/:id')
  getCostCenter(@Param('id') id: string) {
    return this.costCenters.findOne(id);
  }

  @Post('cost-centers')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createCostCenter(@Body() dto: CostCenterDto, @Req() req: { user: { userId: string } }) {
    return this.costCenters.create(dto, req.user.userId);
  }

  @Patch('cost-centers/:id')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  updateCostCenter(
    @Param('id') id: string,
    @Body() dto: CostCenterUpdateDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.costCenters.update(id, dto, req.user.userId);
  }

  // ── Period / year closing (إقفال مالي) ─────────────────
  @Get('closing/periods')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  closingPeriods() {
    return this.closing.listPeriods();
  }

  @Get('closing/month-checklist')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  monthChecklist(@Query('year') year?: string, @Query('month') month?: string) {
    return this.closing.monthChecklist(Number(year), Number(month));
  }

  @Post('closing/month/close')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  closeMonth(@Body() dto: CloseMonthDto, @Req() req: { user: { userId: string } }) {
    return this.closing.closeMonth(Number(dto.year), Number(dto.month), req.user.userId);
  }

  @Post('closing/month/reopen')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  reopenMonth(@Body() dto: ReopenMonthDto, @Req() req: { user: { userId: string } }) {
    return this.closing.reopenMonth(Number(dto.year), Number(dto.month), dto.reason, req.user.userId);
  }

  @Post('closing/preview')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  previewClose(@Query('year') year?: string, @Body() body?: { year?: number }) {
    const y = Number(body?.year ?? year);
    return this.closing.previewClose(y);
  }

  @Post('closing/close')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  closeYear(@Body() dto: CloseYearDto, @Req() req: { user: { userId: string } }) {
    return this.closing.closeYear(Number(dto.year), req.user.userId);
  }

  @Post('closing/reopen-year')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  reopenYear(@Body() dto: ReopenYearDto, @Req() req: { user: { userId: string } }) {
    return this.closing.reopenYear(Number(dto.year), dto.reason, req.user.userId);
  }

  @Post('depreciation/run')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  runDepreciation(
    @Body() body: { year: number; month: number },
    @Req() req: { user: { userId: string } },
  ) {
    return this.depreciation.runMonth(Number(body.year), Number(body.month), req.user.userId);
  }

  // ── Adjustments (أساس الاستحقاق) ──────────────────────
  @Get('adjustments/templates')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  adjustmentTemplates() {
    return this.adjustments.templates();
  }

  @Get('adjustments')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  listAdjustments(@Query('from') from?: string, @Query('to') to?: string) {
    return this.adjustments.list(from, to);
  }

  @Post('adjustments/ensure-accounts')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  ensureAdjustmentAccounts() {
    return this.adjustments.ensureAdjustmentAccounts();
  }

  @Post('adjustments')
  @Roles(Role.ADMIN, Role.ACCOUNTANT)
  createAdjustment(
    @Body() dto: AdjustmentCreateDto,
    @Req() req: { user: { userId: string } },
  ) {
    return this.adjustments.create({ ...dto, userId: req.user.userId });
  }
}
