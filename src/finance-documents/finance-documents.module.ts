import { Module } from '@nestjs/common';
import { CommissionsModule } from '../commissions/commissions-public';
import { PayModule } from '../pay/pay-public';
import { FinanceDocumentsController } from './finance-documents.controller';
import { FinanceDocumentsService } from './finance-documents.service';

/** G22: Kiorly bilingual financial documents (receipts, commission invoices). Reads Pay and commission records; owns no financial state. */
@Module({ imports: [CommissionsModule, PayModule], controllers: [FinanceDocumentsController], providers: [FinanceDocumentsService], exports: [FinanceDocumentsService] })
export class FinanceDocumentsModule {}
