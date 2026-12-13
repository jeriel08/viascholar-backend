import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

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
}
