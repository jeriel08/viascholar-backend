import { ApiProperty } from '@nestjs/swagger';
import {
  IsEmail,
  IsIn,
  IsNotEmpty,
  Matches,
  MaxLength,
  IsOptional,
  IsString,
  MinLength,
} from 'class-validator';

export const ALLOWED_GENDERS = ['Male', 'Female', 'Prefer not to say'] as const;

export class RegisterScholarDto {
  @ApiProperty({ description: 'The email address of the scholar' })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ description: 'The password for the scholar account' })
  @IsString()
  @MinLength(8)
  password: string;

  @ApiProperty({ description: 'The first name of the scholar' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-zA-ZÀ-ÿñÑ\s]+$/, {
    message: 'First name cannot contain numbers or special characters.',
  })
  first_name: string;

  @ApiProperty({
    description: 'The middle name of the scholar',
    required: false,
  })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  @Matches(/^[a-zA-ZÀ-ÿñÑ\s.\-']*$/, {
    message: 'Middle name contains invalid characters.',
  })
  middle_name?: string;

  @ApiProperty({ description: 'The last name of the scholar' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-zA-ZÀ-ÿñÑ\s]+$/, {
    message: 'Last name cannot contain numbers or special characters.',
  })
  last_name: string;

  @ApiProperty({
    description: 'The name suffix of the scholar (e.g., Jr., III)',
    required: false,
  })
  @IsString()
  @IsOptional()
  @MaxLength(30)
  suffix?: string;

  @ApiProperty({
    description: 'The gender of the scholar',
    enum: ALLOWED_GENDERS,
    example: 'Female',
  })
  @IsString()
  @IsNotEmpty({ message: 'Gender is required.' })
  @IsIn(ALLOWED_GENDERS, {
    message: 'Gender must be Male, Female, or Prefer not to say.',
  })
  @MaxLength(30)
  gender: string;

  @ApiProperty({
    description: 'The contact mobile phone number of the scholar',
    example: '09171234567',
  })
  @IsString()
  @IsNotEmpty()
  phone_number: string;
}
