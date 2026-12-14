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
    example: 4,
    description:
      'Optional updated scholar year level (1–6) confirmed by the Coordinator when freezing the baseline',
    minimum: 1,
    maximum: 6,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(6)
  updated_year_level?: number;
}
