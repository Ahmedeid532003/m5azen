import { Module } from '@nestjs/common';
import { StockController } from './stock.controller';
import { StockService } from './stock.service';
import { SequenceService } from '../common/sequence.service';
import { AccountingModule } from '../accounting/accounting.module';

@Module({
  imports: [AccountingModule],
  controllers: [StockController],
  providers: [StockService, SequenceService],
  exports: [StockService, SequenceService],
})
export class StockModule {}
