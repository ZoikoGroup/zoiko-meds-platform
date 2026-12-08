import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  NotEquals,
  ValidateNested,
} from 'class-validator';

const MAX_UNITS = 1_000_000;

/** Free-text date as typed or printed — parsed by invoice-rules, not here. */
const DATE_TEXT = /^[\w\s/.,'-]{4,20}$/;

// ---------------------------------------------------------------------------
// Stock
// ---------------------------------------------------------------------------

export class ReceiveStockDto {
  @ApiProperty({ description: 'MediBase medicine id (choose from catalogue search).' })
  @IsString() @IsNotEmpty() @MaxLength(64)
  medicineId!: string;

  @ApiProperty({ example: 'B2407A' })
  @IsString() @IsNotEmpty() @MaxLength(64)
  batchNumber!: string;

  @ApiProperty({ description: 'YYYY-MM-DD, or MM/YYYY for month-only expiry (end of month).', example: '2027-06-30' })
  @IsString() @Matches(DATE_TEXT, { message: 'expiryDate must be a date such as 2027-06-30 or 06/2027.' })
  expiryDate!: string;

  @ApiPropertyOptional({ example: '2025-07-01' })
  @IsOptional() @IsString() @Matches(DATE_TEXT)
  manufacturingDate?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160)
  manufacturer?: string;

  @ApiProperty({ example: 100 })
  @IsInt() @Min(1) @Max(MAX_UNITS)
  quantity!: number;

  @ApiPropertyOptional({ description: 'Purchase cost per unit.' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) @Max(10_000_000)
  purchasePrice?: number;

  @ApiPropertyOptional({ description: 'Selling price (MRP) per unit.' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000)
  sellingPrice?: number;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64)
  supplierId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  reason?: string;
}

export class AdjustStockDto {
  @ApiProperty({ description: 'Signed change, e.g. -2 after a damaged-stock count.', example: -2 })
  @IsInt() @NotEquals(0) @Min(-MAX_UNITS) @Max(MAX_UNITS)
  delta!: number;

  @ApiProperty({ example: 'Physical count 2026-12-08' })
  @IsString() @IsNotEmpty() @MaxLength(300)
  reason!: string;
}

export class WriteOffDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  reason?: string;
}

export class BatchStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'QUARANTINED', 'RECALLED'] })
  @IsIn(['ACTIVE', 'QUARANTINED', 'RECALLED'])
  status!: 'ACTIVE' | 'QUARANTINED' | 'RECALLED';

  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(300)
  reason!: string;
}

export class StockLineDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(64)
  medicineId!: string;

  @ApiProperty() @IsInt() @Min(1) @Max(MAX_UNITS)
  quantity!: number;
}

export class CreateDeductionDto {
  @ApiProperty({
    description:
      'Unique per sale/fulfilment, chosen by the caller (e.g. the order or POS receipt id). Retrying with the same key never deducts twice.',
    example: 'pos-receipt-000123',
  })
  @IsString() @MinLength(6) @MaxLength(128) @Matches(/^[\w.:\-/]+$/)
  idempotencyKey!: string;

  @ApiProperty({ enum: ['SALE', 'FULFILMENT', 'POS', 'MANUAL'] })
  @IsIn(['SALE', 'FULFILMENT', 'POS', 'MANUAL'])
  referenceType!: 'SALE' | 'FULFILMENT' | 'POS' | 'MANUAL';

  @ApiPropertyOptional({ description: 'Your order / receipt reference.' })
  @IsOptional() @IsString() @MaxLength(128)
  referenceId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  reason?: string;

  @ApiProperty({ type: [StockLineDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => StockLineDto)
  lines!: StockLineDto[];
}

export class ReverseDeductionDto {
  @ApiProperty() @IsString() @MinLength(6) @MaxLength(128) @Matches(/^[\w.:\-/]+$/)
  idempotencyKey!: string;

  @ApiProperty({ enum: ['CANCELLATION', 'RETURN'] })
  @IsIn(['CANCELLATION', 'RETURN'])
  kind!: 'CANCELLATION' | 'RETURN';

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  reason?: string;

  @ApiPropertyOptional({ type: [StockLineDto], description: 'Required for RETURN; omit on CANCELLATION to restore everything.' })
  @IsOptional() @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => StockLineDto)
  lines?: StockLineDto[];
}

export class AlertSettingsDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100000)
  lowStockThreshold?: number;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  lowStockEnabled?: boolean;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  outOfStockEnabled?: boolean;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  expiryEnabled?: boolean;

  @ApiPropertyOptional({ example: [30, 60, 90] })
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(6) @IsInt({ each: true }) @Min(1, { each: true }) @Max(365, { each: true })
  expiryWindowsDays?: number[];

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  expiredEnabled?: boolean;
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

export class SupplierDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(160)
  name!: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120)
  contactName?: string;

  @ApiPropertyOptional() @IsOptional() @IsEmail() @MaxLength(160)
  email?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40)
  phone?: string;

  @ApiPropertyOptional({ description: 'GSTIN / VAT number' }) @IsOptional() @IsString() @MaxLength(40)
  taxId?: string;

  @ApiPropertyOptional({ description: 'Wholesale drug licence' }) @IsOptional() @IsString() @MaxLength(80)
  licenseNumber?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  addressLine?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80)
  city?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80)
  country?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000)
  notes?: string;
}

export class UpdateSupplierDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @IsNotEmpty() @MaxLength(160)
  name?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120)
  contactName?: string;

  @ApiPropertyOptional() @IsOptional() @IsEmail() @MaxLength(160)
  email?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40)
  phone?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40)
  taxId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80)
  licenseNumber?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  addressLine?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80)
  city?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80)
  country?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000)
  notes?: string;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  isActive?: boolean;
}

// ---------------------------------------------------------------------------
// Purchase invoices
// ---------------------------------------------------------------------------

export class InvoiceHeaderDto {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64)
  supplierId?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200)
  supplierName?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40)
  supplierTaxId?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300)
  supplierAddress?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40)
  supplierPhone?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64)
  invoiceNumber?: string | null;

  @ApiPropertyOptional({ example: '2026-12-08' }) @IsOptional() @IsString() @Matches(DATE_TEXT)
  invoiceDate?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(8)
  currency?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  subtotal?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  taxTotal?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  grandTotal?: number | null;
}

export class InvoiceLineDto {
  @ApiPropertyOptional({ nullable: true, description: 'Catalogue medicine chosen by the reviewer.' })
  @IsOptional() @IsString() @MaxLength(64)
  medicineId?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200)
  medicineName?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60)
  strength?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60)
  dosageForm?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60)
  packSize?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160)
  manufacturer?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64)
  batchNumber?: string | null;

  @ApiPropertyOptional({ example: '2025-07-01' }) @IsOptional() @IsString() @Matches(DATE_TEXT)
  manufacturingDate?: string | null;

  @ApiPropertyOptional({ example: '2027-06-30' }) @IsOptional() @IsString() @Matches(DATE_TEXT)
  expiryDate?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(MAX_UNITS)
  quantity?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(MAX_UNITS)
  freeQuantity?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 4 }) @Min(0)
  purchasePrice?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  sellingPrice?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) @Max(100)
  taxRate?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  taxAmount?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  lineTotal?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  excluded?: boolean;
}

export class ApproveInvoiceDto {
  @ApiPropertyOptional({ description: 'Register the invoice\'s supplier if it is not registered yet.' })
  @IsOptional() @IsBoolean()
  registerSupplier?: boolean;
}

export class RejectInvoiceDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(500)
  reason!: string;
}

export class InvoicePaymentDto {
  @ApiProperty({ description: 'Total amount paid to date.' })
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  amountPaid!: number;
}
