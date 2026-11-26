import { Module } from '@nestjs/common';
import { SequenceService } from '../common/sequence.service';
import { AccountingModule } from '../accounting/accounting.module';
import { ManufacturingController } from './manufacturing.controller';
import { ManufacturingService } from './manufacturing.service';

@Module({
  imports: [AccountingModule],
  controllers: [ManufacturingController],
  providers: [ManufacturingService, SequenceService],
  exports: [ManufacturingService],
})
export class ManufacturingModule {}
