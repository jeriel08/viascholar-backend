import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class FreezeBaselineDto {
  @ApiPropertyOptional({
    example: 'Verified against UM BSIT 2023 catalog evaluation sheet.',
    description: 'Coordinator notes upon freezing the baseline',
  })
  @IsString()
  @IsOptional()
  remarks?: string;

  @ApiPropertyOptional({
    example: 3,
    description:
      'Optional corrected scholar year level (1 to 6) to save when freezing the baseline',
  })
  @IsInt()
  @Min(1)
  @Max(6)
  @IsOptional()
  updated_year_level?: number;
}
