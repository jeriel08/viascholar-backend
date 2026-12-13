import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RolesGuard } from '../auth/decorators/roles.guard.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { Role } from '../generated/prisma/enums.js';
import { ContractsService } from './contracts.service.js';
import { CreateContractDto } from './dto/create-contract.dto.js';
import { QueryContractsDto } from './dto/query-contracts.dto.js';
import { RequestContractChangesDto } from './dto/request-contract-changes.dto.js';
import { SignContractDto } from './dto/sign-contract.dto.js';

@ApiTags('Scholarship Contracts')
@Controller('contracts')
export class ContractsController {
  constructor(private readonly contractsService: ContractsService) {}

  @Post()
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.ADMIN, Role.GRANTOR)
  @UseInterceptors(FileInterceptor('signature'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary: 'Create a pending contract for an approved scholar (Staff only)',
  })
  create(
    @Request() req,
    @Body() dto: CreateContractDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.contractsService.createContract(
      req.user.user_id,
      dto,
      file?.buffer,
    );
  }

  @Get('grantor-signature/me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.ADMIN, Role.GRANTOR)
  @ApiOperation({
    summary:
      'Retrieve current issuing grantor name and saved e-signature profile URL',
  })
  getMyGrantorSignature(@Request() req) {
    return this.contractsService.getMyGrantorSignature(req.user.user_id);
  }

  @Put('grantor-signature/me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.ADMIN, Role.GRANTOR)
  @UseInterceptors(FileInterceptor('signature'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary: 'Save or replace current grantor e-signature on employee profile',
  })
  saveMyGrantorSignature(
    @Request() req,
    @UploadedFile() file?: Express.Multer.File,
    @Body() dto?: SignContractDto,
  ) {
    return this.contractsService.saveMyGrantorSignature(req.user.user_id, {
      signatureBuffer: file?.buffer,
      signatureBase64: dto?.signature_base64,
    });
  }

  @Delete('grantor-signature/me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.ADMIN, Role.GRANTOR)
  @ApiOperation({
    summary: 'Remove saved grantor e-signature from employee profile',
  })
  deleteMyGrantorSignature(@Request() req) {
    return this.contractsService.deleteMyGrantorSignature(req.user.user_id);
  }

  @Get('me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.APPLICANT, Role.SCHOLAR)
  @ApiOperation({ summary: 'List own scholarship contracts' })
  getMyContracts(@Request() req) {
    return this.contractsService.getMyContracts(req.user.user_id);
  }

  @Get('verify/:certificateId')
  @ApiOperation({
    summary:
      'Public verification of contract authenticity by Certificate ID (QR Code scan target)',
  })
  verifyContract(@Param('certificateId') certificateId: string) {
    return this.contractsService.verifyContract(certificateId);
  }

  @Get()
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary: 'List all contracts with optional status filter (Staff only)',
  })
  findAll(@Query() query: QueryContractsDto) {
    return this.contractsService.findAll(query.status);
  }

  @Post(':id/request-changes')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.APPLICANT, Role.SCHOLAR)
  @ApiOperation({
    summary:
      'Request corrections/revisions on a pending contract before signing (Student only)',
  })
  requestChanges(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RequestContractChangesDto,
  ) {
    return this.contractsService.requestContractChanges(
      req.user.user_id,
      id,
      dto,
    );
  }

  @Post(':id/preview-signed')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.APPLICANT, Role.SCHOLAR)
  @UseInterceptors(FileInterceptor('signature'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({
    description:
      'Generate a signed PDF preview without finalizing signature submission',
    schema: {
      type: 'object',
      properties: {
        signature: {
          type: 'string',
          format: 'binary',
          description: 'Signature PNG/JPG file (multipart)',
        },
        signature_base64: {
          type: 'string',
          description: 'Base64 data URL from signature canvas pad',
        },
      },
    },
  })
  @ApiOperation({
    summary:
      'Preview full stamped signed scholarship contract PDF before confirming submission (Student only)',
  })
  previewSigned(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file?: Express.Multer.File,
    @Body() dto?: SignContractDto,
  ) {
    const signerIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      req.ip;
    const signerUserAgent = req.headers['user-agent'] as string;

    return this.contractsService.previewSignedContract(req.user.user_id, id, {
      signatureBuffer: file?.buffer,
      signatureBase64: dto?.signature_base64,
      signerIp,
      signerUserAgent,
    });
  }

  @Patch(':id/sign')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(Role.APPLICANT, Role.SCHOLAR)
  @UseInterceptors(FileInterceptor('signature'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({
    description:
      'Sign contract by uploading a signature PNG file OR sending signature_base64 string',
    schema: {
      type: 'object',
      properties: {
        signature: {
          type: 'string',
          format: 'binary',
          description: 'Signature PNG file (multipart)',
        },
        signature_base64: {
          type: 'string',
          description: 'Base64 data URL from signature canvas pad',
        },
      },
    },
  })
  @ApiOperation({
    summary:
      'Sign scholarship contract with e-signature upload/canvas, PDF stamping, and QR certificate generation',
  })
  sign(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file?: Express.Multer.File,
    @Body() dto?: SignContractDto,
  ) {
    const signerIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      req.ip;
    const signerUserAgent = req.headers['user-agent'] as string;

    return this.contractsService.signContract(req.user.user_id, id, {
      signatureBuffer: file?.buffer,
      signatureBase64: dto?.signature_base64,
      signerIp,
      signerUserAgent,
    });
  }
}
