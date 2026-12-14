import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RequestProspectusReuploadDto {
  @ApiProperty({
    example:
      'Uploaded prospectus appears to belong to a 4th-year curriculum while profile is admitted as 1st Year. Please upload your correct curriculum prospectus.',
    description: 'Reason explaining why the scholar must re-upload their prospectus',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason: string;
}
