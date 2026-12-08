-- Batch-level inventory: suppliers, FEFO stock batches, an immutable stock
-- ledger, idempotent deductions/reversals, AI-assisted purchase invoices and
-- scheduled stock alerts.
--
-- Backward compatible by construction: this migration only CREATEs types,
-- tables, indexes and foreign keys on the new tables. No existing table,
-- column or row is altered, so every pharmacy keeps the status-based
-- inventory it has today until it starts recording batches. Rolling back is
-- dropping the eleven new tables and eight new types.

-- CreateEnum
CREATE TYPE "StockBatchStatus" AS ENUM ('ACTIVE', 'QUARANTINED', 'RECALLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "StockMovementType" AS ENUM ('RECEIPT', 'DEDUCTION', 'REVERSAL', 'ADJUSTMENT', 'EXPIRY_WRITE_OFF');

-- CreateEnum
CREATE TYPE "StockDeductionStatus" AS ENUM ('APPLIED', 'PARTIALLY_REVERSED', 'REVERSED');

-- CreateEnum
CREATE TYPE "PurchaseInvoiceStatus" AS ENUM ('EXTRACTING', 'EXTRACTION_FAILED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PurchaseInvoicePaymentStatus" AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID');

-- CreateEnum
CREATE TYPE "InvoiceLineMatchStatus" AS ENUM ('MATCHED', 'AMBIGUOUS', 'NOT_FOUND', 'NEEDS_CONFIRMATION', 'CONFIRMED');

-- CreateEnum
CREATE TYPE "InventoryAlertType" AS ENUM ('LOW_STOCK', 'OUT_OF_STOCK', 'EXPIRING_SOON', 'EXPIRED');

-- CreateEnum
CREATE TYPE "InventoryAlertState" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateTable
CREATE TABLE "Supplier" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "contactName" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "taxId" TEXT,
    "licenseNumber" TEXT,
    "addressLine" TEXT,
    "city" TEXT,
    "country" TEXT,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockBatch" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "medicineId" TEXT NOT NULL,
    "batchNumber" TEXT NOT NULL,
    "manufacturer" TEXT,
    "manufacturingDate" DATE,
    "expiryDate" DATE NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "receivedQuantity" INTEGER NOT NULL DEFAULT 0,
    "purchasePrice" DECIMAL(12,4),
    "sellingPrice" DECIMAL(12,2),
    "supplierId" TEXT,
    "status" "StockBatchStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockMovement" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "medicineId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "type" "StockMovementType" NOT NULL,
    "quantityDelta" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "referenceType" TEXT,
    "referenceId" TEXT,
    "unitCost" DECIMAL(12,4),
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockMovement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockDeduction" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "referenceType" TEXT NOT NULL,
    "referenceId" TEXT,
    "reason" TEXT NOT NULL,
    "status" "StockDeductionStatus" NOT NULL DEFAULT 'APPLIED',
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockDeduction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockAllocation" (
    "id" TEXT NOT NULL,
    "deductionId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "medicineId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reversedQuantity" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "StockAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockReversal" (
    "id" TEXT NOT NULL,
    "deductionId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockReversal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseInvoice" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "supplierId" TEXT,
    "status" "PurchaseInvoiceStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "source" TEXT NOT NULL DEFAULT 'UPLOAD',
    "supplierName" TEXT,
    "supplierTaxId" TEXT,
    "supplierAddress" TEXT,
    "supplierPhone" TEXT,
    "invoiceNumber" TEXT,
    "normalizedInvoiceNumber" TEXT,
    "invoiceDate" DATE,
    "currency" TEXT,
    "subtotal" DECIMAL(14,2),
    "taxTotal" DECIMAL(14,2),
    "grandTotal" DECIMAL(14,2),
    "contentHash" TEXT,
    "extractionModel" TEXT,
    "extractionError" TEXT,
    "extractedAt" TIMESTAMP(3),
    "headerUncertainFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "duplicateOfId" TEXT,
    "paymentStatus" "PurchaseInvoicePaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "amountPaid" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "uploadedById" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedById" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseInvoiceDocument" (
    "invoiceId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PurchaseInvoiceDocument_pkey" PRIMARY KEY ("invoiceId")
);

-- CreateTable
CREATE TABLE "PurchaseInvoiceLine" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "rawText" TEXT,
    "medicineName" TEXT,
    "strength" TEXT,
    "dosageForm" TEXT,
    "packSize" TEXT,
    "manufacturer" TEXT,
    "batchNumber" TEXT,
    "manufacturingDate" DATE,
    "expiryDate" DATE,
    "quantity" INTEGER,
    "freeQuantity" INTEGER NOT NULL DEFAULT 0,
    "purchasePrice" DECIMAL(12,4),
    "sellingPrice" DECIMAL(12,2),
    "taxRate" DECIMAL(6,3),
    "taxAmount" DECIMAL(14,2),
    "lineTotal" DECIMAL(14,2),
    "matchStatus" "InvoiceLineMatchStatus" NOT NULL DEFAULT 'NOT_FOUND',
    "medicineId" TEXT,
    "candidates" JSONB,
    "uncertainFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "excluded" BOOLEAN NOT NULL DEFAULT false,
    "batchId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseInvoiceLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InventoryAlertSetting" (
    "pharmacyId" TEXT NOT NULL,
    "lowStockThreshold" INTEGER NOT NULL DEFAULT 10,
    "lowStockEnabled" BOOLEAN NOT NULL DEFAULT true,
    "outOfStockEnabled" BOOLEAN NOT NULL DEFAULT true,
    "expiryEnabled" BOOLEAN NOT NULL DEFAULT true,
    "expiryWindowsDays" INTEGER[] DEFAULT ARRAY[30, 60, 90]::INTEGER[],
    "expiredEnabled" BOOLEAN NOT NULL DEFAULT true,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InventoryAlertSetting_pkey" PRIMARY KEY ("pharmacyId")
);

-- CreateTable
CREATE TABLE "InventoryAlert" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "type" "InventoryAlertType" NOT NULL,
    "windowDays" INTEGER,
    "medicineId" TEXT,
    "batchId" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "state" "InventoryAlertState" NOT NULL DEFAULT 'OPEN',
    "firstDetectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastDetectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMP(3),
    "acknowledgedById" TEXT,
    "acknowledgedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InventoryAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_pharmacyId_normalizedName_key" ON "Supplier"("pharmacyId", "normalizedName");

-- CreateIndex
CREATE INDEX "StockBatch_pharmacyId_medicineId_status_expiryDate_idx" ON "StockBatch"("pharmacyId", "medicineId", "status", "expiryDate");

-- CreateIndex
CREATE INDEX "StockBatch_pharmacyId_expiryDate_idx" ON "StockBatch"("pharmacyId", "expiryDate");

-- CreateIndex
CREATE INDEX "StockBatch_supplierId_idx" ON "StockBatch"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "StockBatch_pharmacyId_medicineId_batchNumber_key" ON "StockBatch"("pharmacyId", "medicineId", "batchNumber");

-- CreateIndex
CREATE INDEX "StockMovement_pharmacyId_createdAt_idx" ON "StockMovement"("pharmacyId", "createdAt");

-- CreateIndex
CREATE INDEX "StockMovement_pharmacyId_medicineId_createdAt_idx" ON "StockMovement"("pharmacyId", "medicineId", "createdAt");

-- CreateIndex
CREATE INDEX "StockMovement_batchId_createdAt_idx" ON "StockMovement"("batchId", "createdAt");

-- CreateIndex
CREATE INDEX "StockMovement_referenceType_referenceId_idx" ON "StockMovement"("referenceType", "referenceId");

-- CreateIndex
CREATE INDEX "StockDeduction_pharmacyId_createdAt_idx" ON "StockDeduction"("pharmacyId", "createdAt");

-- CreateIndex
CREATE INDEX "StockDeduction_pharmacyId_referenceType_referenceId_idx" ON "StockDeduction"("pharmacyId", "referenceType", "referenceId");

-- CreateIndex
CREATE UNIQUE INDEX "StockDeduction_pharmacyId_idempotencyKey_key" ON "StockDeduction"("pharmacyId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "StockAllocation_deductionId_idx" ON "StockAllocation"("deductionId");

-- CreateIndex
CREATE INDEX "StockAllocation_batchId_idx" ON "StockAllocation"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "StockReversal_deductionId_idempotencyKey_key" ON "StockReversal"("deductionId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "PurchaseInvoice_pharmacyId_status_createdAt_idx" ON "PurchaseInvoice"("pharmacyId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "PurchaseInvoice_pharmacyId_contentHash_idx" ON "PurchaseInvoice"("pharmacyId", "contentHash");

-- CreateIndex
CREATE INDEX "PurchaseInvoice_pharmacyId_normalizedInvoiceNumber_idx" ON "PurchaseInvoice"("pharmacyId", "normalizedInvoiceNumber");

-- CreateIndex
CREATE INDEX "PurchaseInvoice_supplierId_idx" ON "PurchaseInvoice"("supplierId");

-- CreateIndex
CREATE INDEX "PurchaseInvoiceLine_invoiceId_idx" ON "PurchaseInvoiceLine"("invoiceId");

-- CreateIndex
CREATE INDEX "InventoryAlert_pharmacyId_state_idx" ON "InventoryAlert"("pharmacyId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "InventoryAlert_pharmacyId_dedupeKey_key" ON "InventoryAlert"("pharmacyId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockBatch" ADD CONSTRAINT "StockBatch_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockBatch" ADD CONSTRAINT "StockBatch_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "MedicineEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockBatch" ADD CONSTRAINT "StockBatch_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "MedicineEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "StockBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockDeduction" ADD CONSTRAINT "StockDeduction_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockAllocation" ADD CONSTRAINT "StockAllocation_deductionId_fkey" FOREIGN KEY ("deductionId") REFERENCES "StockDeduction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockAllocation" ADD CONSTRAINT "StockAllocation_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "StockBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockReversal" ADD CONSTRAINT "StockReversal_deductionId_fkey" FOREIGN KEY ("deductionId") REFERENCES "StockDeduction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseInvoice" ADD CONSTRAINT "PurchaseInvoice_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseInvoice" ADD CONSTRAINT "PurchaseInvoice_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseInvoiceDocument" ADD CONSTRAINT "PurchaseInvoiceDocument_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "PurchaseInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseInvoiceLine" ADD CONSTRAINT "PurchaseInvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "PurchaseInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseInvoiceLine" ADD CONSTRAINT "PurchaseInvoiceLine_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "MedicineEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryAlertSetting" ADD CONSTRAINT "InventoryAlertSetting_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryAlert" ADD CONSTRAINT "InventoryAlert_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Integrity guarantees the application also enforces, held here so that no
-- code path — present or future — can drive stock negative or reverse more
-- than was deducted. Prisma does not model CHECK constraints and does not
-- remove them, so they survive later `migrate dev` runs.
ALTER TABLE "StockBatch"
  ADD CONSTRAINT "StockBatch_quantity_nonnegative" CHECK ("quantity" >= 0),
  ADD CONSTRAINT "StockBatch_receivedQuantity_nonnegative" CHECK ("receivedQuantity" >= 0);

ALTER TABLE "StockAllocation"
  ADD CONSTRAINT "StockAllocation_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "StockAllocation_reversed_within_quantity"
    CHECK ("reversedQuantity" >= 0 AND "reversedQuantity" <= "quantity");

ALTER TABLE "StockReversal"
  ADD CONSTRAINT "StockReversal_quantity_positive" CHECK ("quantity" > 0);

ALTER TABLE "InventoryAlertSetting"
  ADD CONSTRAINT "InventoryAlertSetting_threshold_nonnegative" CHECK ("lowStockThreshold" >= 0);
