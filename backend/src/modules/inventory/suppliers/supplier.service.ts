import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseInvoiceStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditWriter } from '../../admin/audit.writer';
import { normalizeSupplierName } from '../domain/invoice-rules';
import { ActorContext } from '../ledger/stock-ledger.service';

export interface SupplierInput {
  name?: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  taxId?: string | null;
  licenseNumber?: string | null;
  addressLine?: string | null;
  city?: string | null;
  country?: string | null;
  notes?: string | null;
  isActive?: boolean;
}

const money = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : d.toFixed(2));

/**
 * Suppliers, scoped to one pharmacy. Every read and write takes the pharmacy id
 * resolved from the caller's session, and every lookup filters on it, so a
 * supplier id from another pharmacy is simply not found.
 */
@Injectable()
export class SupplierService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
  ) {}

  async list(pharmacyId: string, opts: { search?: string; includeInactive?: boolean } = {}) {
    const search = opts.search?.trim();
    const suppliers = await this.prisma.supplier.findMany({
      where: {
        pharmacyId,
        ...(opts.includeInactive ? {} : { isActive: true }),
        ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}),
      },
      orderBy: { name: 'asc' },
      take: 500,
    });
    if (suppliers.length === 0) return [];

    const [invoices, batchCounts] = await Promise.all([
      this.prisma.purchaseInvoice.findMany({
        where: { pharmacyId, supplierId: { in: suppliers.map((s) => s.id) }, status: PurchaseInvoiceStatus.APPROVED },
        select: { supplierId: true, grandTotal: true, amountPaid: true, invoiceDate: true, approvedAt: true },
      }),
      this.prisma.stockBatch.groupBy({
        by: ['supplierId'],
        where: { pharmacyId, supplierId: { in: suppliers.map((s) => s.id) } },
        _count: { _all: true },
      }),
    ]);

    return suppliers.map((s) => {
      const mine = invoices.filter((i) => i.supplierId === s.id);
      const totals = summarise(mine);
      return {
        ...this.presentSupplier(s),
        invoiceCount: mine.length,
        batchCount: batchCounts.find((b) => b.supplierId === s.id)?._count._all ?? 0,
        totalPurchased: totals.purchased,
        outstanding: totals.outstanding,
        lastPurchaseAt: totals.lastPurchaseAt,
      };
    });
  }

  async get(pharmacyId: string, id: string) {
    const supplier = await this.prisma.supplier.findFirst({ where: { id, pharmacyId } });
    if (!supplier) throw new NotFoundException('Supplier not found.');

    const [invoices, batches] = await Promise.all([
      this.prisma.purchaseInvoice.findMany({
        where: { pharmacyId, supplierId: id },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: {
          id: true,
          invoiceNumber: true,
          invoiceDate: true,
          status: true,
          grandTotal: true,
          amountPaid: true,
          paymentStatus: true,
          approvedAt: true,
          createdAt: true,
          _count: { select: { lines: true } },
        },
      }),
      this.prisma.stockBatch.findMany({
        where: { pharmacyId, supplierId: id },
        select: {
          medicineId: true,
          receivedQuantity: true,
          quantity: true,
          createdAt: true,
          medicine: { select: { canonicalName: true, strength: true, dosageForm: true } },
        },
      }),
    ]);

    const medicines = new Map<
      string,
      { medicineId: string; name: string; strength: string | null; dosageForm: string | null; batches: number; received: number; onHand: number; lastReceivedAt: Date }
    >();
    for (const b of batches) {
      const row = medicines.get(b.medicineId) ?? {
        medicineId: b.medicineId,
        name: b.medicine.canonicalName,
        strength: b.medicine.strength,
        dosageForm: b.medicine.dosageForm,
        batches: 0,
        received: 0,
        onHand: 0,
        lastReceivedAt: b.createdAt,
      };
      row.batches += 1;
      row.received += b.receivedQuantity;
      row.onHand += b.quantity;
      if (b.createdAt > row.lastReceivedAt) row.lastReceivedAt = b.createdAt;
      medicines.set(b.medicineId, row);
    }

    const approved = invoices.filter((i) => i.status === PurchaseInvoiceStatus.APPROVED);
    const totals = summarise(approved);

    return {
      ...this.presentSupplier(supplier),
      totalPurchased: totals.purchased,
      outstanding: totals.outstanding,
      lastPurchaseAt: totals.lastPurchaseAt,
      invoices: invoices.map((i) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        invoiceDate: i.invoiceDate,
        status: i.status,
        grandTotal: money(i.grandTotal),
        amountPaid: money(i.amountPaid),
        outstanding:
          i.status === PurchaseInvoiceStatus.APPROVED && i.grandTotal
            ? money(Prisma.Decimal.max(i.grandTotal.sub(i.amountPaid), 0))
            : null,
        paymentStatus: i.paymentStatus,
        lineCount: i._count.lines,
        approvedAt: i.approvedAt,
        createdAt: i.createdAt,
      })),
      medicines: [...medicines.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async create(pharmacyId: string, input: SupplierInput, actor: ActorContext) {
    const name = input.name?.trim();
    if (!name) throw new ConflictException('Supplier name is required.');
    const normalizedName = normalizeSupplierName(name);
    const clash = await this.prisma.supplier.findUnique({
      where: { pharmacyId_normalizedName: { pharmacyId, normalizedName } },
      select: { id: true, name: true },
    });
    if (clash) {
      throw new ConflictException({
        message: `${clash.name} is already registered as a supplier.`,
        code: 'SUPPLIER_EXISTS',
        supplierId: clash.id,
      });
    }
    const supplier = await this.prisma.supplier.create({
      data: { pharmacyId, ...clean(input), name, normalizedName, createdById: actor.id },
    });
    await this.audit.write(actor.id, 'inventory.supplier.create', 'Supplier', supplier.id, { pharmacyId, name }, actor.ipAddress);
    return this.presentSupplier(supplier);
  }

  async update(pharmacyId: string, id: string, input: SupplierInput, actor: ActorContext) {
    const existing = await this.prisma.supplier.findFirst({ where: { id, pharmacyId } });
    if (!existing) throw new NotFoundException('Supplier not found.');

    const data: Prisma.SupplierUpdateInput = { ...clean(input) };
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new ConflictException('Supplier name cannot be empty.');
      const normalizedName = normalizeSupplierName(name);
      if (normalizedName !== existing.normalizedName) {
        const clash = await this.prisma.supplier.findUnique({
          where: { pharmacyId_normalizedName: { pharmacyId, normalizedName } },
          select: { id: true },
        });
        if (clash && clash.id !== id) throw new ConflictException('Another supplier already has that name.');
      }
      data.name = name;
      data.normalizedName = normalizedName;
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;

    const supplier = await this.prisma.supplier.update({ where: { id }, data });
    await this.audit.write(actor.id, 'inventory.supplier.update', 'Supplier', id, { pharmacyId, changes: Object.keys(data) }, actor.ipAddress);
    return this.presentSupplier(supplier);
  }

  /** Find a supplier of this pharmacy by the name printed on an invoice. */
  findByName(pharmacyId: string, name: string | null | undefined) {
    const normalizedName = normalizeSupplierName(name);
    if (!normalizedName) return Promise.resolve(null);
    return this.prisma.supplier.findUnique({
      where: { pharmacyId_normalizedName: { pharmacyId, normalizedName } },
    });
  }

  private presentSupplier(s: Prisma.SupplierGetPayload<object>) {
    return {
      id: s.id,
      name: s.name,
      contactName: s.contactName,
      email: s.email,
      phone: s.phone,
      taxId: s.taxId,
      licenseNumber: s.licenseNumber,
      addressLine: s.addressLine,
      city: s.city,
      country: s.country,
      notes: s.notes,
      isActive: s.isActive,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }
}

function clean(input: SupplierInput) {
  const out: Record<string, string | null> = {};
  for (const key of ['contactName', 'email', 'phone', 'taxId', 'licenseNumber', 'addressLine', 'city', 'country', 'notes'] as const) {
    if (input[key] !== undefined) out[key] = input[key]?.toString().trim() || null;
  }
  return out;
}

function summarise(
  invoices: Array<{ grandTotal: Prisma.Decimal | null; amountPaid: Prisma.Decimal; invoiceDate?: Date | null; approvedAt: Date | null }>,
) {
  let purchased = new Prisma.Decimal(0);
  let outstanding = new Prisma.Decimal(0);
  let lastPurchaseAt: Date | null = null;
  for (const i of invoices) {
    if (i.grandTotal) {
      purchased = purchased.add(i.grandTotal);
      outstanding = outstanding.add(Prisma.Decimal.max(i.grandTotal.sub(i.amountPaid), 0));
    }
    const at = i.invoiceDate ?? i.approvedAt;
    if (at && (!lastPurchaseAt || at > lastPurchaseAt)) lastPurchaseAt = at;
  }
  return { purchased: purchased.toFixed(2), outstanding: outstanding.toFixed(2), lastPurchaseAt };
}
