import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditService } from '../../audit/audit.service.js';
import { EventsGateway } from '../../events/events.gateway.js';
import { BatchUpdateSubjectsDto } from '../dto/batch-update-subjects.dto.js';
import { FreezeBaselineDto } from '../dto/freeze-baseline.dto.js';
import { AppCacheService } from '../../common/cache/app-cache.service.js';
import { jwtUserCacheKey } from '../../auth/strategies/jwt.strategy.js';
import { ProspectusTransitionService } from '../../documents/services/prospectus-transition.service.js';
import {
  findLatestApprovedShift,
  pruneStalePreShiftSubjects,
} from '../utils/shift-prospectus.util.js';
import {
  cleanupSupersededProspectusDocs,
  filterSupersededProspectusDocs,
} from '../utils/prospectus-documents.util.js';

function formatYearLevelOrdinal(level: number): string {
  if (level === 1) return '1st Year';
  if (level === 2) return '2nd Year';
  if (level === 3) return '3rd Year';
  return `${level}th Year`;
}

@Injectable()
export class CoordinatorBaselineService {
  private readonly logger = new Logger(CoordinatorBaselineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly eventsGateway: EventsGateway,
    private readonly cacheService: AppCacheService,
    @Optional()
    private readonly prospectusTransitionService?: ProspectusTransitionService,
  ) {}

  private async isAwaitingShiftProspectusUpload(
    scholarProfileId: number,
    baselineStatus?: string | null,
    prospectus?: {
      document_id?: number | null;
      created_at?: Date | string | null;
      document?: { uploaded_at?: Date | string | null } | null;
    } | null,
  ): Promise<boolean> {
    if (baselineStatus !== 'PENDING_SHIFT_PROSPECTUS') {
      return false;
    }
    if (!prospectus || !prospectus.document_id) {
      return true;
    }

    if (
      typeof (this.prisma as any).academicChangeRequest?.findFirst !==
      'function'
    ) {
      return false;
    }

    const latestApprovedShift = await (
      this.prisma as any
    ).academicChangeRequest.findFirst({
      where: { scholar_profile_id: scholarProfileId, status: 'APPROVED' },
      orderBy: { reviewed_at: 'desc' },
    });

    if (!latestApprovedShift?.reviewed_at) {
      return false;
    }

    const shiftReviewedMs = new Date(latestApprovedShift.reviewed_at).getTime();
    const docUploadedAt = prospectus.document?.uploaded_at ?? prospectus.created_at;
    if (!docUploadedAt) {
      return true;
    }

    return new Date(docUploadedAt).getTime() <= shiftReviewedMs;
  }

  // 1. Coordinator: Get all scholars awaiting baseline review / frozen status
  async getCoordinatorPendingBaselines() {
    return this.prisma.scholarProfile.findMany({
      where: {
        academic_baseline_status: {
          in: [
            'PENDING_COORDINATOR_REVIEW',
            'PENDING_SHIFT_PROSPECTUS',
            'PENDING_PROSPECTUS',
            'PENDING_HISTORICAL_CCG',
            'BASELINE_FROZEN',
          ],
        },
      },
      include: {
        user: { select: { email: true, role: true } },
        school_grading_system: true,
        prospectus: {
          include: {
            document: true,
            frozen_by_employee: {
              select: {
                employee_id: true,
                first_name: true,
                last_name: true,
                title: true,
                user: { select: { role: true } },
              },
            },
          },
        },
      },
      orderBy: { profile_id: 'desc' },
    });
  }

  // 2. Coordinator: Get full side-by-side audit bundle for a scholar
  async getCoordinatorBaselineReview(
    scholarProfileId: number,
    forceRefresh = false,
  ) {
    const cacheKey = `baseline:review:${scholarProfileId}`;

    return this.cacheService.wrap(
      cacheKey,
      async () => {
        const scholar = await this.prisma.scholarProfile.findUnique({
          where: { profile_id: scholarProfileId },
          include: {
            user: { select: { email: true, created_at: true } },
            school_grading_system: true,
            prospectus: {
              include: {
                document: true,
                subjects: {
                  orderBy: [
                    { year_level: 'asc' },
                    { semester: 'asc' },
                    { subject_code: 'asc' },
                  ],
                },
                frozen_by_employee: {
                  select: {
                    employee_id: true,
                    first_name: true,
                    last_name: true,
                    title: true,
                    user: { select: { role: true } },
                  },
                },
              },
            },
            documents: {
              where: {
                document_type: {
                  in: ['PROSPECTUS', 'HISTORICAL_CCG', 'TOR', 'GRADE_SLIP'],
                },
              },
              orderBy: { uploaded_at: 'desc' },
            },
          },
        });

        if (!scholar) {
          throw new NotFoundException(
            `Scholar profile ID ${scholarProfileId} not found.`,
          );
        }

        const awaitingShiftUpload = await this.isAwaitingShiftProspectusUpload(
          scholar.profile_id,
          scholar.academic_baseline_status,
          scholar.prospectus,
        );

        const activeProspectus = awaitingShiftUpload ? null : scholar.prospectus;
        if (activeProspectus && !activeProspectus.is_frozen) {
          const latestApprovedShift = await findLatestApprovedShift(
            this.prisma,
            scholar.profile_id,
          );
          const shiftReviewedMs = latestApprovedShift?.reviewed_at
            ? new Date(latestApprovedShift.reviewed_at).getTime()
            : 0;
          const prunedPreShift = await pruneStalePreShiftSubjects(
            this.prisma,
            activeProspectus,
            shiftReviewedMs,
          );
          if (prunedPreShift && scholar.user_id) {
            await this.cacheService.del(`baseline:scholar:${scholar.user_id}`);
            await this.cacheService.del(`dashboard:scholar:${scholar.user_id}`);
          }
        }
        const subjects = activeProspectus?.subjects || [];
        let totalUnits = 0;
        let creditedUnits = 0;
        let untakenUnits = 0;

        for (const sub of subjects) {
          const u = Number(sub.units) || 0;
          totalUnits += u;
          if (sub.status === 'CREDITED' || sub.status === 'PASSED') {
            creditedUnits += u;
          } else {
            untakenUnits += u;
          }
        }

        return {
          scholar_profile: {
            profile_id: scholar.profile_id,
            student_name: `${scholar.first_name} ${scholar.last_name}`.trim(),
            student_number: scholar.student_number,
            course_of_study: scholar.course_of_study,
            school_name: scholar.school_name,
            current_year_level: scholar.current_year_level,
            email: scholar.user.email,
            academic_baseline_status: scholar.academic_baseline_status,
          },
          school_grading_system: scholar.school_grading_system,
          prospectus: activeProspectus,
          documents: awaitingShiftUpload
            ? []
            : filterSupersededProspectusDocs(
                scholar.documents,
                activeProspectus?.document_id,
              ),
          awaiting_new_prospectus_upload: awaitingShiftUpload,
          metrics: {
            total_subjects: subjects.length,
            total_units: Number(totalUnits.toFixed(1)),
            credited_units: Number(creditedUnits.toFixed(1)),
            remaining_units: Number(untakenUnits.toFixed(1)),
            is_frozen: activeProspectus?.is_frozen ?? false,
          },
        };
      },
      60 * 60 * 1000, // 1 hour TTL
      forceRefresh,
    );
  }

  // 3. Coordinator updates / adds / adjusts subjects on a prospectus
  async coordinatorUpdateSubjects(
    employeeUserId: number,
    prospectusId: number,
    dto: BatchUpdateSubjectsDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });
    if (!employee) throw new NotFoundException('Employee profile not found.');

    const prospectus = await this.prisma.scholarProspectus.findUnique({
      where: { prospectus_id: prospectusId },
      include: {
        document: true,
        scholar_profile: {
          select: {
            profile_id: true,
            user_id: true,
            academic_baseline_status: true,
          },
        },
      },
    });
    if (!prospectus)
      throw new NotFoundException(`Prospectus ID ${prospectusId} not found.`);

    const awaitingShiftUpload = await this.isAwaitingShiftProspectusUpload(
      prospectus.scholar_profile_id,
      prospectus.scholar_profile?.academic_baseline_status,
      prospectus,
    );
    if (awaitingShiftUpload) {
      throw new BadRequestException(
        'Cannot modify prospectus subjects while the scholar has not uploaded their new program prospectus yet.',
      );
    }

    await this.prisma.scholarProspectus.update({
      where: { prospectus_id: prospectusId },
      data: {
        course_name: dto.course_name || undefined,
        course_code: dto.course_code || undefined,
        curriculum_year: dto.curriculum_year || undefined,
      },
    });

    for (const sub of dto.subjects) {
      if (sub.subject_id) {
        await this.prisma.prospectusSubject.update({
          where: { subject_id: sub.subject_id },
          data: {
            subject_code: sub.subject_code.trim().toUpperCase(),
            descriptive_title: sub.descriptive_title.trim(),
            units: sub.units,
            year_level: sub.year_level,
            semester: sub.semester,
            prerequisites: sub.prerequisites || [],
            status: sub.status || undefined,
            grade: sub.grade !== undefined ? sub.grade : undefined,
            credited_term: sub.credited_term || undefined,
            remarks: sub.remarks || undefined,
          },
        });
      } else {
        await this.prisma.prospectusSubject.create({
          data: {
            prospectus_id: prospectusId,
            subject_code: sub.subject_code.trim().toUpperCase(),
            descriptive_title: sub.descriptive_title.trim(),
            units: sub.units,
            year_level: sub.year_level,
            semester: sub.semester,
            prerequisites: sub.prerequisites || [],
            status: sub.status || 'UNTAKEN',
            grade: sub.grade !== undefined ? sub.grade : undefined,
            credited_term: sub.credited_term || undefined,
            remarks: sub.remarks || undefined,
          },
        });
      }
    }

    const updated = await this.prisma.scholarProspectus.findUnique({
      where: { prospectus_id: prospectusId },
      include: {
        subjects: {
          orderBy: [
            { year_level: 'asc' },
            { semester: 'asc' },
            { subject_code: 'asc' },
          ],
        },
      },
    });

    await this.auditService.log(
      employeeUserId,
      'COORDINATOR_UPDATED_BASELINE_SUBJECTS',
      `Coordinator updated ${dto.subjects.length} subjects on prospectus ID ${prospectusId}.`,
    );

    if (prospectus.scholar_profile?.user_id) {
      await this.cacheService.del(
        `baseline:scholar:${prospectus.scholar_profile.user_id}`,
      );
      await this.cacheService.del(
        `dashboard:scholar:${prospectus.scholar_profile.user_id}`,
      );
    }
    await this.cacheService.del(
      `baseline:review:${prospectus.scholar_profile_id}`,
    );

    try {
      await this.prospectusTransitionService?.checkAndNotifyGraduationReadiness(
        prospectus.scholar_profile_id,
      );
    } catch (err) {
      this.logger.warn(
        `Graduation readiness check after coordinator subject edit failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      message: 'Prospectus subjects updated by coordinator.',
      prospectus: updated,
    };
  }

  // 4. Coordinator: Freeze Baseline (Locks curriculum from further changes)
  async freezeBaseline(
    employeeUserId: number,
    prospectusId: number,
    dto: FreezeBaselineDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });
    if (!employee) throw new NotFoundException('Employee profile not found.');

    const prospectus = await this.prisma.scholarProspectus.findUnique({
      where: { prospectus_id: prospectusId },
      include: {
        document: true,
        scholar_profile: { include: { user: true } },
        subjects: true,
      },
    });

    if (!prospectus) {
      throw new NotFoundException(`Prospectus ID ${prospectusId} not found.`);
    }

    if (prospectus.is_frozen) {
      throw new BadRequestException(
        'This academic baseline is already frozen.',
      );
    }

    const awaitingShiftUpload = await this.isAwaitingShiftProspectusUpload(
      prospectus.scholar_profile_id,
      prospectus.scholar_profile?.academic_baseline_status,
      prospectus,
    );
    if (awaitingShiftUpload) {
      throw new BadRequestException(
        'Cannot freeze baseline: The scholar has not uploaded their new program prospectus yet after their approved shift/transfer.',
      );
    }

    const frozenAt = new Date();
    const prevYearLevel = prospectus.scholar_profile?.current_year_level ?? null;
    const requestedYearLevel =
      typeof dto?.updated_year_level === 'number' &&
      Number.isInteger(dto.updated_year_level) &&
      dto.updated_year_level >= 1 &&
      dto.updated_year_level <= 6
        ? dto.updated_year_level
        : null;
    const yearLevelChanged =
      requestedYearLevel !== null && requestedYearLevel !== prevYearLevel;

    const updatedProspectus = await this.prisma.scholarProspectus.update({
      where: { prospectus_id: prospectusId },
      data: {
        is_frozen: true,
        frozen_at: frozenAt,
        frozen_by_employee_id: employee.employee_id,
        status: 'FROZEN',
      },
      include: {
        subjects: {
          orderBy: [
            { year_level: 'asc' },
            { semester: 'asc' },
            { subject_code: 'asc' },
          ],
        },
        frozen_by_employee: {
          select: {
            employee_id: true,
            first_name: true,
            last_name: true,
            title: true,
            user: { select: { role: true } },
          },
        },
      },
    });

    // Update the prospectus document status to VERIFIED in scholar_documents
    if (prospectus.document_id) {
      await this.prisma.scholarDocument.update({
        where: { document_id: prospectus.document_id },
        data: {
          status: 'VERIFIED',
          verified_at: frozenAt,
          reviewed_by_employee_id: employee.employee_id,
        },
      });
      await cleanupSupersededProspectusDocs(
        this.prisma,
        prospectus.scholar_profile_id,
        prospectus.document_id,
      );
    }

    // Update any attached historical CCG documents to VERIFIED
    const historicalDocIds = prospectus.subjects
      .map((s) => s.historical_document_id)
      .filter((id): id is number => !!id);
    if (historicalDocIds.length > 0) {
      await this.prisma.scholarDocument.updateMany({
        where: { document_id: { in: historicalDocIds } },
        data: {
          status: 'VERIFIED',
          verified_at: frozenAt,
          reviewed_by_employee_id: employee.employee_id,
        },
      });
    }

    await this.prisma.scholarProfile.update({
      where: { profile_id: prospectus.scholar_profile_id },
      data: {
        academic_baseline_status: 'BASELINE_FROZEN',
        ...(yearLevelChanged
          ? { current_year_level: requestedYearLevel }
          : {}),
      },
    });

    const studentName =
      `${prospectus.scholar_profile.first_name} ${prospectus.scholar_profile.last_name}`.trim();

    const userRecord = await this.prisma.user.findUnique({
      where: { user_id: employeeUserId },
      select: { role: true },
    });
    const roleLabel = userRecord?.role
      ? userRecord.role.charAt(0) + userRecord.role.slice(1).toLowerCase()
      : 'Staff';

    const yearLevelAuditNote = yearLevelChanged
      ? ` Year level updated: ${prevYearLevel ? formatYearLevelOrdinal(prevYearLevel) : 'Unset'} -> ${formatYearLevelOrdinal(requestedYearLevel)}.`
      : '';

    await this.auditService.log(
      employeeUserId,
      'BASELINE_FROZEN',
      `${roleLabel} ${employee.first_name} ${employee.last_name} (${employee.title || roleLabel}) froze academic baseline for scholar ${studentName} (Prospectus ID: ${prospectusId}). Remarks: ${dto?.remarks || 'None'}${yearLevelAuditNote}`,
    );

    const payload = {
      prospectusId,
      scholarProfileId: prospectus.scholar_profile_id,
      studentName,
      isFrozen: true,
      frozenAt: frozenAt.toISOString(),
      frozenBy: `${employee.first_name} ${employee.last_name}`.trim(),
      frozenByRole: userRecord?.role || 'COORDINATOR',
      frozenByTitle: employee.title || null,
      academic_baseline_status: 'BASELINE_FROZEN',
      ...(yearLevelChanged ? { current_year_level: requestedYearLevel } : {}),
    };

    if (prospectus.scholar_profile?.user_id) {
      await this.cacheService.del(
        `baseline:scholar:${prospectus.scholar_profile.user_id}`,
      );
      await this.cacheService.del(
        `dashboard:scholar:${prospectus.scholar_profile.user_id}`,
      );
      await this.cacheService?.del?.(
        jwtUserCacheKey(prospectus.scholar_profile.user_id),
      );
    }
    await this.cacheService.del(
      `baseline:review:${prospectus.scholar_profile_id}`,
    );
    await this.cacheService.delPattern('dashboard:coordinator:');
    await this.cacheService.delPattern('deadlines:');

    this.eventsGateway.emitToStaff('baseline:frozen', payload);
    if (prospectus.scholar_profile.user_id) {
      this.eventsGateway.emitToUser(
        prospectus.scholar_profile.user_id,
        'baseline:frozen',
        payload,
      );
    }

    try {
      await this.prospectusTransitionService?.checkAndNotifyGraduationReadiness(
        prospectus.scholar_profile_id,
      );
    } catch (err) {
      this.logger.warn(
        `Graduation readiness check after baseline freeze failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      message: yearLevelChanged
        ? `Academic baseline for ${studentName} has been frozen and year level updated to ${formatYearLevelOrdinal(requestedYearLevel)}.`
        : `Academic baseline for ${studentName} has been frozen and locked successfully.`,
      prospectus: updatedProspectus,
      academic_baseline_status: 'BASELINE_FROZEN',
      ...(yearLevelChanged ? { current_year_level: requestedYearLevel } : {}),
    };
  }

  // 5. Coordinator: Unfreeze Baseline (Unlocks if manual revision needed)
  async unfreezeBaseline(employeeUserId: number, prospectusId: number) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });
    if (!employee) throw new NotFoundException('Employee profile not found.');

    const prospectus = await this.prisma.scholarProspectus.findUnique({
      where: { prospectus_id: prospectusId },
      include: { scholar_profile: true },
    });

    if (!prospectus) {
      throw new NotFoundException(`Prospectus ID ${prospectusId} not found.`);
    }

    const updated = await this.prisma.scholarProspectus.update({
      where: { prospectus_id: prospectusId },
      data: {
        is_frozen: false,
        status: 'PENDING_REVIEW',
      },
    });

    await this.prisma.scholarProfile.update({
      where: { profile_id: prospectus.scholar_profile_id },
      data: { academic_baseline_status: 'PENDING_COORDINATOR_REVIEW' },
    });

    await this.auditService.log(
      employeeUserId,
      'BASELINE_UNFROZEN',
      `Coordinator ${employee.first_name} ${employee.last_name} unlocked academic baseline for prospectus ID ${prospectusId}.`,
    );

    this.eventsGateway.emitToStaff('baseline:unfrozen', {
      prospectusId,
      scholarProfileId: prospectus.scholar_profile_id,
    });

    if (prospectus.scholar_profile?.user_id) {
      await this.cacheService.del(
        `baseline:scholar:${prospectus.scholar_profile.user_id}`,
      );
      await this.cacheService.del(
        `dashboard:scholar:${prospectus.scholar_profile.user_id}`,
      );
      await this.cacheService?.del?.(
        jwtUserCacheKey(prospectus.scholar_profile.user_id),
      );
    }
    await this.cacheService.del(
      `baseline:review:${prospectus.scholar_profile_id}`,
    );
    await this.cacheService.delPattern('dashboard:coordinator:');
    await this.cacheService.delPattern('deadlines:');

    return {
      message: 'Academic baseline unlocked for edits.',
      prospectus: updated,
      academic_baseline_status: 'PENDING_COORDINATOR_REVIEW',
    };
  }
}
