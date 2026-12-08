import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { MedibaseModule } from '../medibase/medibase.module';
import { PharmacyModule } from '../pharmacy/pharmacy.module';
import { SavedMedicineLinkModule } from '../saved-link/saved-medicine-link.module';
import { PrescriptionMatcherService } from '../scan/prescription-matcher.service';
import { InventoryAlertScheduler } from './alerts/inventory-alert.scheduler';
import { InventoryAlertService } from './alerts/inventory-alert.service';
import { InventoryController } from './inventory.controller';
import { StockInsightsService } from './insights/stock-insights.service';
import { InvoiceReaderService } from './invoices/invoice-reader.service';
import { PurchaseInvoiceService } from './invoices/purchase-invoice.service';
import { AvailabilitySyncService } from './ledger/availability-sync.service';
import { StockLedgerService } from './ledger/stock-ledger.service';
import { StockLocks } from './ledger/stock-locks';
import { StockQueryService } from './stock/stock-query.service';
import { SupplierService } from './suppliers/supplier.service';

/**
 * Batch inventory: FEFO stock, the stock ledger, AI-assisted purchase
 * invoices, suppliers, scheduled alerts and stock intelligence.
 *
 * An enhancement of the existing pharmacy inventory, not a second one:
 * AvailabilitySignal stays the single source patient search reads, and this
 * module keeps it derived from batch stock for batch-tracked medicines (see
 * ledger/availability-sync.service.ts).
 *
 * PrescriptionMatcherService is provided here rather than imported because the
 * scan module does not export it; it is stateless and depends only on
 * MediBase, so a second instance is the same matcher.
 */
@Module({
  imports: [AdminModule, PharmacyModule, SavedMedicineLinkModule, MedibaseModule],
  controllers: [InventoryController],
  providers: [
    StockLocks,
    AvailabilitySyncService,
    StockLedgerService,
    StockQueryService,
    SupplierService,
    InvoiceReaderService,
    PrescriptionMatcherService,
    PurchaseInvoiceService,
    InventoryAlertService,
    InventoryAlertScheduler,
    StockInsightsService,
  ],
  exports: [StockLedgerService, AvailabilitySyncService],
})
export class InventoryModule {}
