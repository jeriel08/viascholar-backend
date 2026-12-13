import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
} from 'class-validator';

export class CreateContractDto {
  @ApiProperty({
    example: 1,
    description: 'Scholar profile that will receive the contract',
  })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  scholar_profile_id: number;

  @ApiProperty({ example: 'VS-2026-0001' })
  @IsString()
  @IsNotEmpty()
  contract_number: string;

  @ApiPropertyOptional({
    example: '2026-09-01',
    description: 'Date the scholarship takes effect',
  })
  @IsDateString()
  @IsOptional()
  effective_date?: string;

  @ApiPropertyOptional({
    example: '2027-05-31',
    description: 'Date the scholarship expires',
  })
  @IsDateString()
  @IsOptional()
  expiry_date?: string;

  @ApiPropertyOptional({
    example: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...',
    description:
      'Optional base64-encoded grantor signature image (PNG/JPG data URL)',
  })
  @IsString()
  @IsOptional()
  grantor_signature_base64?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Whether to reuse the saved signature on the grantor employee profile when no new signature is provided',
  })
  @Transform(({ value }) =>
    value === undefined ? undefined : value === true || value === 'true',
  )
  @IsBoolean()
  @IsOptional()
  use_saved_signature?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'Whether to save the newly provided grantor signature onto the grantor employee profile for future contracts',
  })
  @Transform(({ value }) =>
    value === undefined ? undefined : value === true || value === 'true',
  )
  @IsBoolean()
  @IsOptional()
  save_signature?: boolean;
}
