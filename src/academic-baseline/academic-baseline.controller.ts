import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AnyFilesInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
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
import { ScholarBaselineService } from './services/scholar-baseline.service.js';
import { BaselineDocumentIngestionService } from './services/baseline-document-ingestion.service.js';
import { CoordinatorBaselineService } from './services/coordinator-baseline.service.js';
import { ActiveScholarsAnalyticsService } from './services/active-scholars-analytics.service.js';
import { AcademicChangeRequestService } from './services/academic-change-request.service.js';
import {
  CreateAcademicChangeRequestDto,
  ReviewAcademicChangeRequestDto,
} from './dto/academic-change-request.dto.js';
import { SelectSchoolDto } from './dto/select-school.dto.js';
import { BatchUpdateSubjectsDto } from './dto/batch-update-subjects.dto.js';
import { FreezeBaselineDto } from './dto/freeze-baseline.dto.js';
import { RequestProspectusReuploadDto } from './dto/request-prospectus-reupload.dto.js';

interface AuthenticatedRequest {
  user: {
    user_id: number;
    role: string;
    [key: string]: unknown;
  };
}

@ApiTags('Scholar Academic Baseline Setup (Post-Contract)')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('academic-baseline')
export class AcademicBaselineController {
  constructor(
    private readonly scholarBaselineService: ScholarBaselineService,
    private readonly baselineDocumentIngestionService: BaselineDocumentIngestionService,
    private readonly coordinatorBaselineService: CoordinatorBaselineService,
    private readonly activeScholarsAnalyticsService: ActiveScholarsAnalyticsService,
    private readonly changeRequestService: AcademicChangeRequestService,
  ) {}

  private validateUploadedFiles(files: Express.Multer.File[]) {
    if (!files || files.length === 0) {
      throw new BadRequestException('At least one file must be provided.');
    }
    if (files.length > 10) {
      throw new BadRequestException(
        'You can upload up to 10 pages per document.',
      );
    }
    const maxSizeBytes = 10 * 1024 * 1024; // 10MB limit
    const allowedExtensions = /(jpg|jpeg|png|webp|pdf)$/i;

    for (const f of files) {
      if (f.size > maxSizeBytes) {
        throw new BadRequestException(`File "${f.originalname}" exceeds 10MB.`);
      }
      const ext = f.originalname.split('.').pop() || '';
      if (!allowedExtensions.test(f.mimetype) && !allowedExtensions.test(ext)) {
        throw new BadRequestException(
          `File "${f.originalname}" has unsupported format. Allowed: JPG, PNG, WEBP, PDF.`,
        );
      }
    }
  }

  // ==========================================
  // SCHOLAR ONBOARDING ENDPOINTS
  // ==========================================

  @Get('me')
  @Roles(
    Role.SCHOLAR,
    Role.APPLICANT,
    Role.COORDINATOR,
    Role.GRANTOR,
    Role.ADMIN,
  )
  @ApiOperation({
    summary:
      'Scholar views their complete academic baseline setup state and checklist',
  })
  getMyBaseline(
    @Request() req: AuthenticatedRequest,
    @Query('refresh') refresh?: string,
  ) {
    return this.scholarBaselineService.getScholarBaselineState(
      req.user.user_id,
      refresh === 'true',
    );
  }

  @Get('scholar/dashboard-summary')
  @Roles(Role.SCHOLAR, Role.COORDINATOR, Role.GRANTOR, Role.ADMIN)
  @ApiOperation({
    summary:
      'Aggregated summary data for the Scholar Dashboard (KPIs, Prospectus, Standing, Disbursements, Communications)',
  })
  getScholarDashboardSummary(
    @Request() req: AuthenticatedRequest,
    @Query('refresh') refresh?: string,
  ) {
    return this.scholarBaselineService.getScholarDashboardSummary(
      req.user.user_id,
      refresh === 'true',
    );
  }

  @Post('select-school')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Scholar selects existing school grading system or proposes new institution',
  })
  selectSchool(
    @Request() req: AuthenticatedRequest,
    @Body() dto: SelectSchoolDto,
  ) {
    return this.scholarBaselineService.selectOrProposeSchool(
      req.user.user_id,
      dto,
    );
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('upload-prospectus')
  @HttpCode(HttpStatus.ACCEPTED)
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @UseInterceptors(AnyFilesInterceptor())
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Scholar uploads curriculum prospectus evaluation sheet for OCR ingestion',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
          description: 'Prospectus PDF or image scans',
        },
      },
    },
  })
  uploadProspectus(
    @Request() req: AuthenticatedRequest,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    this.validateUploadedFiles(files);
    return this.baselineDocumentIngestionService.uploadProspectus(
      req.user.user_id,
      files,
    );
  }

  @Get('prospectus-job')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Check background prospectus OCR extraction job status for reconnect/refresh recovery',
  })
  getProspectusJobStatus(
    @Request() req: AuthenticatedRequest,
    @Query('jobId') jobId?: string,
  ) {
    return this.baselineDocumentIngestionService.getProspectusJobStatus(
      req.user.user_id,
      jobId,
    );
  }

  @Put('prospectus/subjects')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Scholar adjusts or corrects prospectus subjects before submitting for review',
  })
  updateMyProspectusSubjects(
    @Request() req: AuthenticatedRequest,
    @Body() dto: BatchUpdateSubjectsDto,
  ) {
    return this.scholarBaselineService.updateProspectusSubjects(
      req.user.user_id,
      dto,
    );
  }

  @Post('submit-for-review')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Scholar finalizes checklist and submits baseline for coordinator audit',
  })
  submitForReview(@Request() req: AuthenticatedRequest) {
    return this.scholarBaselineService.submitForReview(req.user.user_id);
  }

  @Get('prospectus/history')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Scholar retrieves archived previous prospectuses, programs, and grades',
  })
  getMyProspectusHistory(@Request() req: AuthenticatedRequest) {
    return this.scholarBaselineService.getScholarProspectusHistory(
      req.user.user_id,
    );
  }

  // ==========================================
  // COORDINATOR AUDIT & FREEZE ENDPOINTS
  // ==========================================

  @Get('coordinator/pending')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator lists all scholars awaiting baseline review or frozen',
  })
  getPendingBaselines() {
    return this.coordinatorBaselineService.getCoordinatorPendingBaselines();
  }

  @Get('coordinator/active-scholars')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator lists all active scholars with real-time academic standing & financial summary',
  })
  getActiveScholars() {
    return this.activeScholarsAnalyticsService.getCoordinatorActiveScholars();
  }

  @Get('coordinator/scholars/:scholarProfileId/details')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator & Grantor retrieve full scholar details (prospectus, documents, disbursements)',
  })
  getScholarDetails(
    @Param('scholarProfileId', ParseIntPipe) scholarProfileId: number,
  ) {
    return this.activeScholarsAnalyticsService.getCoordinatorScholarDetails(
      scholarProfileId,
    );
  }

  @Get('coordinator/scholars/:scholarProfileId/prospectus-history')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Staff retrieve archived previous prospectuses & grades for a scholar',
  })
  getCoordinatorScholarProspectusHistory(
    @Param('scholarProfileId', ParseIntPipe) scholarProfileId: number,
  ) {
    return this.scholarBaselineService.getProspectusHistoryByProfileId(
      scholarProfileId,
    );
  }

  @Get('coordinator/review/:scholarProfileId')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator gets full side-by-side baseline audit data for a scholar',
  })
  getCoordinatorReview(
    @Param('scholarProfileId', ParseIntPipe) scholarProfileId: number,
    @Query('refresh') refresh?: string,
  ) {
    return this.coordinatorBaselineService.getCoordinatorBaselineReview(
      scholarProfileId,
      refresh === 'true',
    );
  }

  @Put('coordinator/review/:prospectusId/subjects')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator edits, adds, or overrides subjects and credit statuses on prospectus',
  })
  coordinatorUpdateSubjects(
    @Request() req: AuthenticatedRequest,
    @Param('prospectusId', ParseIntPipe) prospectusId: number,
    @Body() dto: BatchUpdateSubjectsDto,
  ) {
    return this.coordinatorBaselineService.coordinatorUpdateSubjects(
      req.user.user_id,
      prospectusId,
      dto,
    );
  }

  @Post('coordinator/freeze/:prospectusId')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator locks and freezes baseline curriculum, preventing further edits',
  })
  freezeBaseline(
    @Request() req: AuthenticatedRequest,
    @Param('prospectusId', ParseIntPipe) prospectusId: number,
    @Body() dto: FreezeBaselineDto,
  ) {
    return this.coordinatorBaselineService.freezeBaseline(
      req.user.user_id,
      prospectusId,
      dto,
    );
  }

  @Post('coordinator/unfreeze/:prospectusId')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator unlocks/unfreezes baseline curriculum if amendments are needed',
  })
  unfreezeBaseline(
    @Request() req: AuthenticatedRequest,
    @Param('prospectusId', ParseIntPipe) prospectusId: number,
  ) {
    return this.coordinatorBaselineService.unfreezeBaseline(
      req.user.user_id,
      prospectusId,
    );
  }

  @Post('coordinator/request-reupload/:prospectusId')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Coordinator / Grantor flags a mismatched prospectus and requests re-upload from scholar',
  })
  requestProspectusReupload(
    @Request() req: AuthenticatedRequest,
    @Param('prospectusId', ParseIntPipe) prospectusId: number,
    @Body() dto: RequestProspectusReuploadDto,
  ) {
    return this.coordinatorBaselineService.requestProspectusReupload(
      req.user.user_id,
      prospectusId,
      dto,
    );
  }

  // ==========================================
  // PROGRAM SHIFT & SCHOOL TRANSFER REQUESTS
  // ==========================================

  @Get('change-requests/eligibility')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary:
      'Check whether the scholar is eligible to submit a program shift or school transfer request',
  })
  getAcademicChangeEligibility(@Request() req: AuthenticatedRequest) {
    return this.changeRequestService.getEligibility(req.user.user_id);
  }

  @Get('change-requests/me')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary: 'Scholar retrieves their program shift / school transfer requests',
  })
  getMyAcademicChangeRequests(@Request() req: AuthenticatedRequest) {
    return this.changeRequestService.getMyRequests(req.user.user_id);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('change-requests')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary:
      'Scholar requests a program shift or school transfer (To Grantor, CC Coordinator)',
  })
  createAcademicChangeRequest(
    @Request() req: AuthenticatedRequest,
    @Body() dto: CreateAcademicChangeRequestDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (file) {
      this.validateUploadedFiles([file]);
    }
    return this.changeRequestService.createRequest(req.user.user_id, dto, file);
  }

  @Post('change-requests/:requestId/cancel')
  @Roles(Role.SCHOLAR, Role.APPLICANT)
  @ApiOperation({
    summary: 'Scholar cancels their pending program shift / school transfer request',
  })
  cancelAcademicChangeRequest(
    @Request() req: AuthenticatedRequest,
    @Param('requestId', ParseIntPipe) requestId: number,
  ) {
    return this.changeRequestService.cancelMyRequest(req.user.user_id, requestId);
  }

  @Get('change-requests')
  @Roles(Role.ADMIN, Role.GRANTOR, Role.COORDINATOR)
  @ApiOperation({
    summary:
      'Grantor (decision maker) & Coordinator (CC visibility) list scholar program shift / school transfer requests',
  })
  listAcademicChangeRequests(@Query('status') status?: string) {
    return this.changeRequestService.listRequestsForStaff(status);
  }

  @Post('change-requests/:requestId/review')
  @Roles(Role.GRANTOR, Role.ADMIN)
  @ApiOperation({
    summary:
      'Grantor confirms (approves) or declines a scholar program shift / school transfer request',
  })
  reviewAcademicChangeRequest(
    @Request() req: AuthenticatedRequest,
    @Param('requestId', ParseIntPipe) requestId: number,
    @Body() dto: ReviewAcademicChangeRequestDto,
  ) {
    return this.changeRequestService.reviewRequest(
      req.user.user_id,
      requestId,
      dto,
    );
  }
}
