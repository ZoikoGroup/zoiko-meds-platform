import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const PRIVACY_REQUEST_TYPES = ['DELETE_ACCOUNT', 'DELETE_DATA', 'COPY_DATA', 'CORRECT_DATA'] as const;
export const PRIVACY_ACCOUNT_TYPES = ['PATIENT', 'PHARMACY'] as const;

export class CreatePrivacyRequestDto {
  @ApiProperty()
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ enum: PRIVACY_REQUEST_TYPES })
  @IsIn(PRIVACY_REQUEST_TYPES)
  requestType!: (typeof PRIVACY_REQUEST_TYPES)[number];

  @ApiProperty({ enum: PRIVACY_ACCOUNT_TYPES })
  @IsIn(PRIVACY_ACCOUNT_TYPES)
  accountType!: (typeof PRIVACY_ACCOUNT_TYPES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
