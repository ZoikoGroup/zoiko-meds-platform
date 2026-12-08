-- Confirmation requests: a patient asks one pharmacy to confirm it has a
-- medicine, and the pharmacy answers Confirmed or Unavailable.
--
-- Purely additive. Creates one enum and one table, adds one value to an
-- existing enum, and touches no existing table, column or row. Answering a
-- request never writes AvailabilitySignal, InventorySignal or stock: a
-- confirmation informs the patient who asked and is not a reservation.

-- CreateEnum
CREATE TYPE "ConfirmationRequestStatus" AS ENUM ('PENDING', 'CONFIRMED', 'UNAVAILABLE');

-- AlterEnum
-- Patient notification for a pharmacy's answer. Added, never renamed; safe on
-- PostgreSQL 12+ inside the migration transaction because nothing below uses it.
ALTER TYPE "SignalNotificationType" ADD VALUE IF NOT EXISTS 'CONFIRMATION_UPDATE';

-- CreateTable
CREATE TABLE "ConfirmationRequest" (
    "id" TEXT NOT NULL,
    "pharmacyId" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "medicineId" TEXT,
    "medicineName" TEXT NOT NULL,
    "strength" TEXT,
    "dosageForm" TEXT,
    "quantity" INTEGER,
    "patientNote" TEXT,
    "status" "ConfirmationRequestStatus" NOT NULL DEFAULT 'PENDING',
    "pendingKey" TEXT,
    "responseNote" TEXT,
    "respondedAt" TIMESTAMP(3),
    "respondedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConfirmationRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConfirmationRequest_pendingKey_key" ON "ConfirmationRequest"("pendingKey");

-- CreateIndex
CREATE INDEX "ConfirmationRequest_pharmacyId_status_createdAt_idx" ON "ConfirmationRequest"("pharmacyId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ConfirmationRequest_patientId_createdAt_idx" ON "ConfirmationRequest"("patientId", "createdAt");

-- AddForeignKey
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "MedicineEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_respondedById_fkey" FOREIGN KEY ("respondedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Integrity the application relies on, enforced by the database as well:
-- an answered request carries its answer time and no longer holds the
-- open-request key; quantities are sensible; the medicine always has a name.
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_answer_check"
  CHECK (("status" = 'PENDING') = ("respondedAt" IS NULL));
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_pending_key_check"
  CHECK ("status" = 'PENDING' OR "pendingKey" IS NULL);
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_quantity_check"
  CHECK ("quantity" IS NULL OR ("quantity" >= 1 AND "quantity" <= 1000));
ALTER TABLE "ConfirmationRequest" ADD CONSTRAINT "ConfirmationRequest_medicine_name_check"
  CHECK (length(btrim("medicineName")) > 0);
