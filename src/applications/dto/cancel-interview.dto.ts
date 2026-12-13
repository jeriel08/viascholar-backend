import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Min } from 'class-validator';

export class CancelInterviewDto {
  @ApiPropertyOptional({
    example: 'Applicant requested a later date.',
    description: 'Reason recorded for the cancellation',
  })
  @IsString()
  @IsOptional()
  reason?: string;

  @ApiPropertyOptional({
    example: 12,
    description: 'Specific meeting ID to cancel when multiple meetings exist on the application',
  })
  @IsInt()
  @Min(1)
  @IsOptional()
  meeting_id?: number;
}
