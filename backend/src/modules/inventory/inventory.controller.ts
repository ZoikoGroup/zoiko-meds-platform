import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Prisma, PurchaseInvoiceStatus, StockMovementType, UserRole } from '@prisma/client';
import { Response } from 'express';
import { ClientIp } from '../../common/decorators/client-ip.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PharmacyService } from '../pharmacy/pharmacy.service';
import { InventoryAlertService } from './alerts/inventory-alert.service';
import { parsePackDate } from './domain/invoice-rules';
import {
  AdjustStockDto,
  AlertSettingsDto,
  ApproveInvoiceDto,
  BatchStatusDto,
  CreateDeductionDto,
  InvoiceHeaderDto,
  InvoiceLineDto,
  InvoicePaymentDto,
  ReceiveStockDto,
  RejectInvoiceDto,
  ReverseDeductionDto,
  SupplierDto,
  UpdateSupplierDto,
  WriteOffDto,
} from './dto/inventory.dto';
import { StockInsightsService } from './insights/stock-insights.service';
import { MAX_INVOICE_BYTES, PurchaseInvoiceService, UploadedInvoiceFile } from './invoices/purchase-invoice.service';
import { ActorContext, StockLedgerService } from './ledger/stock-ledger.service';
import { StockFilter, StockQueryService } from './stock/stock-query.service';
import { SupplierService } from './suppliers/supplier.service';

/** Pharmacy managers: approve stock entry, correct stock, see costs and suppliers' finances. */
const MANAGER = [UserRole.PHARMACY_ADMIN] as const;
/** Everyone who works the pharmacy portal. */
const PORTAL = [UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF] as const;

const STOCK_FILTERS: StockFilter[] = ['all', 'low', 'out', 'expiring', 'expired'];

/**
 * Batch inventory API, under /inventory.
 *
 * Every route is scoped to the caller's own pharmacy, resolved from the session
 * by the same PharmacyService.resolvePharmacyId the existing inventory routes
 * use — there is no pharmacy id in any path or body, so one pharmacy cannot
 * address another's stock, suppliers or invoices. SUPER_ADMIN passes the role
 * guard but, with no linked pharmacy, is refused there, as on the existing
 * routes.
 *
 * Role split:
 *   PHARMACY_STAFF  view stock and alerts, record dispenses/returns, upload and
 *                   prepare invoices. Purchase costs and valuation are omitted
 *                   from their responses.
 *   PHARMACY_ADMIN  all of the above, plus approve/reject invoices, receive and
 *                   adjust stock, change alert settings, manage suppliers.
 */
@ApiTags('inventory')
@ApiBearerAuth()
@Controller('inventory')
@UseGuards(JwtAuthGuard, RolesGuard)
export class InventoryController {
  constructor(
    private readonly pharmacy: PharmacyService,
    private readonly ledger: StockLedgerService,
    private readonly stock: StockQueryService,
    private readonly invoices: PurchaseInvoiceService,
    private readonly suppliers: SupplierService,
    private readonly alerts: InventoryAlertService,
    private readonly insightsService: StockInsightsService,
  ) {}

  // --- Dashboard & stock ---------------------------------------------------

  @Get('dashboard')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Inventory dashboard: counts, expiry, alerts, recent movements and invoices, valuation (managers)' })
  async dashboard(@CurrentUser() user: AuthenticatedUser) {
    return this.stock.dashboard(await this.pharmacyId(user), canSeeCost(user));
  }

  @Get('stock')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Stock by medicine with its batches in FEFO order' })
  async listStock(
    @CurrentUser() user: AuthenticatedUser,
    @Query('search') search?: string,
    @Query('filter') filter?: string,
    @Query('medicineId') medicineId?: string,
  ) {
    const f = (STOCK_FILTERS as string[]).includes(filter ?? '') ? (filter as StockFilter) : 'all';
    return this.stock.listStock(await this.pharmacyId(user), { search, filter: f, medicineId }, canSeeCost(user));
  }

  @Get('batches/:id')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'One batch with its movement history' })
  async getBatch(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.stock.getBatch(await this.pharmacyId(user), id, canSeeCost(user));
  }

  @Post('batches')
  @Roles(...MANAGER)
  @ApiOperation({ summary: 'Add stock: receive a batch manually (outside an invoice)' })
  async receive(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Body() dto: ReceiveStockDto) {
    const expiryDate = parsePackDate(dto.expiryDate, 'end');
    if (!expiryDate) throw new BadRequestException('Expiry date could not be read. Use YYYY-MM-DD or MM/YYYY.');
    const manufacturingDate = dto.manufacturingDate ? parsePackDate(dto.manufacturingDate, 'start') : null;
    if (dto.manufacturingDate && !manufacturingDate) {
      throw new BadRequestException('Manufacturing date could not be read. Use YYYY-MM-DD or MM/YYYY.');
    }
    if (manufacturingDate && manufacturingDate >= expiryDate) {
      throw new BadRequestException('Expiry date must be after the manufacturing date.');
    }
    return this.ledger.receiveManual(
      await this.pharmacyId(user),
      {
        medicineId: dto.medicineId,
        batchNumber: dto.batchNumber,
        expiryDate,
        manufacturingDate,
        manufacturer: dto.manufacturer ?? null,
        quantity: dto.quantity,
        purchasePrice: dto.purchasePrice === undefined ? null : new Prisma.Decimal(dto.purchasePrice),
        sellingPrice: dto.sellingPrice === undefined ? null : new Prisma.Decimal(dto.sellingPrice),
        supplierId: dto.supplierId ?? null,
      },
      dto.reason ?? '',
      actor(user, ip),
    );
  }

  @Post('batches/:id/adjust')
  @Roles(...MANAGER)
  @ApiOperation({ summary: 'Correct a batch quantity after a stock count (signed delta, reason required)' })
  async adjust(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: AdjustStockDto) {
    return this.ledger.adjust(await this.pharmacyId(user), id, dto.delta, dto.reason, actor(user, ip));
  }

  @Post('batches/:id/write-off')
  @Roles(...MANAGER)
  @ApiOperation({ summary: 'Write off the remaining quantity of an expired or recalled batch' })
  async writeOff(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: WriteOffDto) {
    return this.ledger.writeOff(await this.pharmacyId(user), id, dto?.reason ?? '', actor(user, ip));
  }

  @Patch('batches/:id/status')
  @Roles(...MANAGER)
  @ApiOperation({ summary: 'Quarantine, recall, or release a batch' })
  async setStatus(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: BatchStatusDto) {
    return this.ledger.setBatchStatus(await this.pharmacyId(user), id, dto.status, dto.reason, actor(user, ip));
  }

  @Get('movements')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Stock movement ledger, newest first' })
  async movements(
    @CurrentUser() user: AuthenticatedUser,
    @Query('medicineId') medicineId?: string,
    @Query('batchId') batchId?: string,
    @Query('type') type?: string,
    @Query('take') take?: string,
    @Query('before') before?: string,
  ) {
    const t = (Object.values(StockMovementType) as string[]).includes(type ?? '') ? (type as StockMovementType) : undefined;
    if (before && Number.isNaN(Date.parse(before))) throw new BadRequestException('before must be an ISO timestamp.');
    return this.stock.listMovements(
      await this.pharmacyId(user),
      { medicineId, batchId, type: t, take: take ? Number(take) : undefined, before },
      canSeeCost(user),
    );
  }

  @Get('lookup')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Resolve a scanned barcode or batch number to a catalogue medicine and this pharmacy\'s batches' })
  async lookup(@CurrentUser() user: AuthenticatedUser, @Query('code') code?: string) {
    if (!code?.trim() || code.length > 64) throw new BadRequestException('Scan or type a code of up to 64 characters.');
    return this.stock.lookup(await this.pharmacyId(user), code, canSeeCost(user));
  }

  // --- Deductions ----------------------------------------------------------

  @Post('deductions')
  @Roles(...PORTAL)
  @ApiOperation({
    summary: 'Deduct stock for a confirmed sale or fulfilment (FEFO, idempotent)',
    description:
      'Call when a sale is confirmed or an order is handed over — never when a patient merely asks. ' +
      'All-or-nothing: if any line cannot be met from sellable stock, nothing is deducted (409 INSUFFICIENT_STOCK). ' +
      'Retrying with the same idempotencyKey returns the original result.',
  })
  async deduct(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Body() dto: CreateDeductionDto) {
    return this.ledger.deduct(await this.pharmacyId(user), dto, actor(user, ip));
  }

  @Get('deductions')
  @Roles(...PORTAL)
  async listDeductions(@CurrentUser() user: AuthenticatedUser, @Query('take') take?: string) {
    return this.ledger.listDeductions(await this.pharmacyId(user), take ? Number(take) : undefined);
  }

  @Get('deductions/:id')
  @Roles(...PORTAL)
  async getDeduction(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.ledger.getDeduction(await this.pharmacyId(user), id);
  }

  @Post('deductions/:id/reverse')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Restore stock for a cancelled order or customer return (idempotent)' })
  async reverse(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: ReverseDeductionDto) {
    return this.ledger.reverse(await this.pharmacyId(user), id, dto, actor(user, ip));
  }

  // --- Alerts --------------------------------------------------------------

  @Get('alerts')
  @Roles(...PORTAL)
  async listAlerts(@CurrentUser() user: AuthenticatedUser, @Query('state') state?: string) {
    const s = state === 'RESOLVED' || state === 'OPEN' || state === 'ACKNOWLEDGED' ? state : 'active';
    return this.alerts.list(await this.pharmacyId(user), { state: s });
  }

  @Post('alerts/scan')
  @Roles(...PORTAL)
  @HttpCode(200)
  @ApiOperation({ summary: 'Re-evaluate this pharmacy\'s alerts now, without waiting for the scheduled job' })
  async scanAlerts(@CurrentUser() user: AuthenticatedUser) {
    return this.alerts.evaluatePharmacy(await this.pharmacyId(user));
  }

  @Post('alerts/:id/acknowledge')
  @Roles(...PORTAL)
  @HttpCode(200)
  async acknowledge(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string) {
    return this.alerts.acknowledge(await this.pharmacyId(user), id, actor(user, ip));
  }

  @Get('alert-settings')
  @Roles(...PORTAL)
  async getAlertSettings(@CurrentUser() user: AuthenticatedUser) {
    return this.alerts.getSettings(await this.pharmacyId(user));
  }

  @Patch('alert-settings')
  @Roles(...MANAGER)
  async updateAlertSettings(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Body() dto: AlertSettingsDto) {
    return this.alerts.updateSettings(await this.pharmacyId(user), dto, actor(user, ip));
  }

  // --- Suppliers -----------------------------------------------------------

  @Get('suppliers')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Suppliers. Purchase totals and outstanding amounts are included for managers only.' })
  async listSuppliers(
    @CurrentUser() user: AuthenticatedUser,
    @Query('search') search?: string,
    @Query('includeInactive') includeInactive?: string,
  ) {
    const rows = await this.suppliers.list(await this.pharmacyId(user), {
      search,
      includeInactive: includeInactive === 'true',
    });
    if (canSeeCost(user)) return rows;
    return rows.map(({ totalPurchased: _t, outstanding: _o, ...rest }) => rest);
  }

  @Get('suppliers/:id')
  @Roles(...MANAGER)
  @ApiOperation({ summary: 'Supplier detail: purchase and invoice history, outstanding, medicines supplied' })
  async getSupplier(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.suppliers.get(await this.pharmacyId(user), id);
  }

  @Post('suppliers')
  @Roles(...MANAGER)
  async createSupplier(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Body() dto: SupplierDto) {
    return this.suppliers.create(await this.pharmacyId(user), dto, actor(user, ip));
  }

  @Patch('suppliers/:id')
  @Roles(...MANAGER)
  async updateSupplier(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: UpdateSupplierDto) {
    return this.suppliers.update(await this.pharmacyId(user), id, dto, actor(user, ip));
  }

  // --- Purchase invoices ---------------------------------------------------

  @Get('invoices/status')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Whether AI invoice reading is configured, and the upload limits' })
  invoiceStatus() {
    return this.invoices.status();
  }

  @Get('invoices')
  @Roles(...PORTAL)
  async listInvoices(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: string,
    @Query('supplierId') supplierId?: string,
  ) {
    const s = (Object.values(PurchaseInvoiceStatus) as string[]).includes(status ?? '') ? (status as PurchaseInvoiceStatus) : undefined;
    return this.invoices.list(await this.pharmacyId(user), { status: s, supplierId });
  }

  @Post('invoices/upload')
  @Roles(...PORTAL)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload a supplier invoice (PDF/JPG/PNG/WebP, max 10 MB) for AI-assisted extraction',
    description:
      'The file type is decided from its bytes. The extracted draft is never applied to stock: it waits for review and manager approval.',
  })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_INVOICE_BYTES, files: 1 } }))
  async upload(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @UploadedFile() file?: UploadedInvoiceFile) {
    return this.invoices.upload(await this.pharmacyId(user), file, actor(user, ip));
  }

  @Post('invoices')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Start a manually keyed invoice (no file)' })
  async createInvoice(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Body() dto: InvoiceHeaderDto) {
    return this.invoices.createManual(await this.pharmacyId(user), dto, actor(user, ip));
  }

  @Get('invoices/:id')
  @Roles(...PORTAL)
  @ApiOperation({ summary: 'Invoice with lines and every unresolved issue, for the verification screen' })
  async getInvoice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.invoices.get(await this.pharmacyId(user), id);
  }

  @Get('invoices/:id/document')
  @Roles(...PORTAL)
  async invoiceDocument(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Res() res: Response) {
    const doc = await this.invoices.document(await this.pharmacyId(user), id);
    res.setHeader('Content-Type', doc.mimeType);
    res.setHeader('Content-Length', doc.data.length);
    res.setHeader('Content-Disposition', `inline; filename="${doc.filename.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(doc.data);
  }

  @Patch('invoices/:id')
  @Roles(...PORTAL)
  async updateInvoice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: InvoiceHeaderDto) {
    return this.invoices.updateHeader(await this.pharmacyId(user), id, dto);
  }

  @Post('invoices/:id/re-extract')
  @Roles(...PORTAL)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async reExtract(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.invoices.reExtract(await this.pharmacyId(user), id);
  }

  @Post('invoices/:id/lines')
  @Roles(...PORTAL)
  async addLine(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: InvoiceLineDto) {
    return this.invoices.addLine(await this.pharmacyId(user), id, dto);
  }

  @Patch('invoices/:id/lines/:lineId')
  @Roles(...PORTAL)
  async updateLine(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Body() dto: InvoiceLineDto,
  ) {
    return this.invoices.updateLine(await this.pharmacyId(user), id, lineId, dto);
  }

  @Delete('invoices/:id/lines/:lineId')
  @Roles(...PORTAL)
  async deleteLine(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Param('lineId') lineId: string) {
    return this.invoices.deleteLine(await this.pharmacyId(user), id, lineId);
  }

  @Post('invoices/:id/approve')
  @Roles(...MANAGER)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve a verified invoice and receive its stock in one transaction (managers only)',
    description: 'Refused with 422 INVOICE_NOT_READY while any line is unresolved or the invoice duplicates one already approved, and with 409 if it has already been approved.',
  })
  async approve(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: ApproveInvoiceDto) {
    return this.invoices.approve(await this.pharmacyId(user), id, dto ?? {}, actor(user, ip));
  }

  @Post('invoices/:id/reject')
  @Roles(...MANAGER)
  @HttpCode(200)
  async reject(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: RejectInvoiceDto) {
    return this.invoices.reject(await this.pharmacyId(user), id, dto.reason, actor(user, ip));
  }

  @Post('invoices/:id/payment')
  @Roles(...MANAGER)
  @HttpCode(200)
  async payment(@CurrentUser() user: AuthenticatedUser, @ClientIp() ip: string, @Param('id') id: string, @Body() dto: InvoicePaymentDto) {
    return this.invoices.recordPayment(await this.pharmacyId(user), id, dto.amountPaid, actor(user, ip));
  }

  // --- Stock intelligence --------------------------------------------------

  @Get('insights')
  @Roles(...PORTAL)
  @ApiOperation({
    summary: 'Stock intelligence: fast/slow movers, consumption, reorder suggestions, stockout projections, seasonality',
    description: 'Projections are returned under `forecast`, separate from confirmed `stock`, with the history and confidence behind them.',
  })
  async insights(
    @CurrentUser() user: AuthenticatedUser,
    @Query('leadTimeDays') leadTimeDays?: string,
    @Query('coverDays') coverDays?: string,
  ) {
    return this.insightsService.insights(await this.pharmacyId(user), {
      leadTimeDays: leadTimeDays ? Number(leadTimeDays) : undefined,
      coverDays: coverDays ? Number(coverDays) : undefined,
    });
  }

  // -------------------------------------------------------------------------

  private pharmacyId(user: AuthenticatedUser): Promise<string> {
    return this.pharmacy.resolvePharmacyId(user?.pharmacyId ?? null, user?.id);
  }
}

export function canSeeCost(user: AuthenticatedUser): boolean {
  return user?.role === UserRole.PHARMACY_ADMIN || user?.role === UserRole.SUPER_ADMIN;
}

function actor(user: AuthenticatedUser, ipAddress?: string): ActorContext {
  return { id: user?.id ?? null, email: user?.email ?? null, role: user?.role ?? null, ipAddress };
}
