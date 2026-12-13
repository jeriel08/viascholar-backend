import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class DeclareInterviewOutcomeDto {
  @ApiPropertyOptional({
    example: 'Applicant answered all evaluation questions well.',
    description: 'Optional notes recorded for the interview outcome',
  })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  notes?: string;

  @ApiPropertyOptional({
    example: 'Applicant did not join within the grace period.',
    description: 'Optional reason recorded when marking a no-show',
  })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  reason?: string;

  @ApiPropertyOptional({
    example: 12,
    description: 'Specific meeting ID to update when multiple meetings exist on the application',
  })
  @IsInt()
  @Min(1)
  @IsOptional()
  meeting_id?: number;
}
