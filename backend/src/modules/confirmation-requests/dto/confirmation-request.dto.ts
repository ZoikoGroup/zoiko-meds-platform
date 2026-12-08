import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ConfirmationRequestStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ANSWERS } from '../confirmation-request.rules';

/** Trim strings; turn a blank one into undefined so @IsOptional treats it as absent. */
const trimmed = () =>
  Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t === '' ? undefined : t;
  });

/** Upper-case a status so "confirmed" and "CONFIRMED" both validate. */
const upperStatus = () =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value));

/** POST /pharmacies/:id/confirmation-requests — a patient asks one pharmacy. */
export class CreateConfirmationRequestDto {
  @ApiPropertyOptional({
    description: 'MediBase medicine id. Either this or medicineName is required.',
    example: 'clx0medicine000000000001',
  })
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(64)
  medicineId?: string;

  @ApiPropertyOptional({
    description: 'Medicine name as the patient knows it. Required when medicineId is not sent.',
    example: 'Dolo 650',
  })
  @trimmed()
  @ValidateIf((o: CreateConfirmationRequestDto) => !o.medicineId || o.medicineName !== undefined)
  @IsString()
  @IsNotEmpty({ message: 'Choose a medicine or type its name.' })
  @MaxLength(200)
  medicineName?: string;

  @ApiPropertyOptional({ example: '650 mg' })
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  strength?: string;

  @ApiPropertyOptional({ example: 'Tablet' })
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  dosageForm?: string;

  @ApiPropertyOptional({ description: 'How many units or packs the patient needs.', example: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'quantity must be a whole number.' })
  @Min(1)
  @Max(1000)
  quantity?: number;

  @ApiPropertyOptional({ description: 'A short message for the pharmacist.', example: 'Need it by this evening.' })
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/** PATCH /pharmacies/me/confirmation-requests/:id — the pharmacy's answer. */
export class RespondConfirmationRequestDto {
  @ApiProperty({ enum: ANSWERS, description: 'Case-insensitive.', example: 'CONFIRMED' })
  @upperStatus()
  @IsIn(ANSWERS as ConfirmationRequestStatus[], {
    message: 'status must be CONFIRMED or UNAVAILABLE.',
  })
  status!: ConfirmationRequestStatus;

  @ApiPropertyOptional({
    description: 'Shown to the patient, e.g. "Ready at the counter until 8 pm".',
    example: 'Available — ask at the counter.',
  })
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/** Optional status filter for both list routes. */
export class ListConfirmationRequestsQueryDto {
  @ApiPropertyOptional({ enum: ConfirmationRequestStatus, description: 'Case-insensitive.' })
  @IsOptional()
  @upperStatus()
  @IsIn(Object.values(ConfirmationRequestStatus), {
    message: 'status must be PENDING, CONFIRMED or UNAVAILABLE.',
  })
  status?: ConfirmationRequestStatus;
}
