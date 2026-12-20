import { Controller, Get, Param, Query, Req, Res, StreamableFile } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth';
import { badRequest } from '../common/errors';
import { CommissionPartnerStatementService, commissionRolesFor, type PartnerStatementReq } from '../commissions/commissions-public';
import type { DocLang } from './finance-documents';
import { FinanceDocumentsService } from './finance-documents.service';

const PDF = { description: 'PDF (English, then Arabic right-to-left; or one language with ?lang=)', schema: { type: 'string', format: 'binary' } } as const;
const CSV = { description: 'CSV (UTF-8 with BOM)', schema: { type: 'string' } } as const;
const LANG = { name: 'lang', required: false, enum: ['en', 'ar'] } as const;
type Res = { setHeader(k: string, v: string): void };
function lang(v?: string): DocLang | undefined {
  if (v === undefined || v === '') return undefined;
  if (v === 'en' || v === 'ar') return v;
  throw badRequest('INVALID_LANG', 'lang must be en or ar');
}
/** Content type is set only on success (a class-level or @Header type would also label error bodies as PDF or CSV, hiding the JSON error code). */
function send(res: Res, r: { filename: string; pdf: Buffer }) { res.setHeader('content-type', 'application/pdf'); res.setHeader('content-disposition', `attachment; filename="${r.filename}"`); return new StreamableFile(r.pdf, { type: 'application/pdf' }); }
function sendCsv(res: Res, r: { filename: string; csv: string }) { res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', `attachment; filename="${r.filename}"`); return r.csv; }

/** G22 (Kiorly Pay WS3): bilingual Kiorly financial documents. Patient: own receipts. Finance: any commission invoice. Partner (signed Kiorly request): its own organisation's invoices. */
@ApiTags('finance-documents')
@Controller()
export class FinanceDocumentsController {
  constructor(private readonly docs: FinanceDocumentsService, private readonly partner: CommissionPartnerStatementService) {}

  @Get('pay/intents/:id/receipt.pdf') @ApiQuery(LANG) @ApiOkResponse(PDF)
  @ApiOperation({ summary: 'Own payment receipt (paid, partly refunded or refunded payments), English and Arabic' })
  async receipt(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res({ passthrough: true }) res: Res, @Query('lang') l?: string) {
    return send(res, await this.docs.paymentReceipt(id, u.sub, lang(l)));
  }

  @Roles(...commissionRolesFor('export')) @Get('admin/commissions/runs/:id/invoice.pdf') @ApiQuery(LANG) @ApiOkResponse(PDF)
  @ApiOperation({ summary: 'Commission invoice of one run, English and Arabic (audited)' })
  async opsInvoice(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res({ passthrough: true }) res: Res, @Query('lang') l?: string) {
    return send(res, await this.docs.commissionInvoice(id, { kind: 'OPS', id: u.sub }, { lang: lang(l) }));
  }

  @Roles(...commissionRolesFor('export')) @Get('admin/commissions/invoices.csv')
  @ApiQuery({ name: 'from', required: false, description: 'Period closed on or after, YYYY-MM-DD' }) @ApiQuery({ name: 'to', required: false, description: 'Period closed on or before, YYYY-MM-DD' })
  @ApiQuery({ name: 'org', required: false }) @ApiQuery({ name: 'market', required: false }) @ApiOkResponse(CSV)
  @ApiOperation({ summary: 'Accountant export of issued commission invoices: net, VAT as configured at issue, total, paid, open, issuer and its tax registration (audited)' })
  async opsInvoicesCsv(@CurrentUser() u: AuthUser, @Res({ passthrough: true }) res: Res, @Query('from') from?: string, @Query('to') to?: string, @Query('org') org?: string, @Query('market') market?: string) {
    const r = await this.docs.commissionInvoicesCsv({ kind: 'OPS', id: u.sub }, { from, to, orgRef: org || undefined, market: market || undefined });
    return sendCsv(res, r);
  }

  @Public() @Get('partner/commissions/invoices.csv')
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false }) @ApiOkResponse(CSV)
  @ApiOperation({ summary: 'Accountant export of the signed partner\'s own commission invoices (same columns as the ops export)' })
  async partnerInvoicesCsv(@Req() req: PartnerStatementReq, @Res({ passthrough: true }) res: Res, @Query('from') from?: string, @Query('to') to?: string) {
    const a = await this.partner.authenticate(req);
    const r = await this.docs.commissionInvoicesCsv({ kind: 'PARTNER', id: `${a.product}:${a.orgRef}` }, { from, to, orgRef: a.orgRef });
    return sendCsv(res, r);
  }

  @Public() @Get('partner/commissions/invoices/:runId') @ApiQuery(LANG) @ApiOkResponse(PDF)
  @ApiOperation({ summary: 'Commission invoice of the signed partner\'s own organisation (same Kiorly request signature as the partner settlement statement; another organisation\'s run is 404)' })
  async partnerInvoice(@Req() req: PartnerStatementReq, @Param('runId') runId: string, @Res({ passthrough: true }) res: Res, @Query('lang') l?: string) {
    const a = await this.partner.authenticate(req);
    return send(res, await this.docs.commissionInvoice(runId, { kind: 'PARTNER', id: `${a.product}:${a.orgRef}` }, { orgRef: a.orgRef, lang: lang(l) }));
  }
}
