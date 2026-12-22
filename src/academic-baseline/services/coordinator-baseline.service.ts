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
import { RequestProspectusReuploadDto } from '../dto/request-prospectus-reupload.dto.js';
import { AppCacheService } from '../../common/cache/app-cache.service.js';
import { jwtUserCacheKey } from '../../auth/strategies/jwt.strategy.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { ProspectusTransitionService } from '../../documents/services/prospectus-transition.service.js';
import {
  findLatestApprovedShift,
  pruneStalePreShiftSubjects,
} from '../utils/shift-prospectus.util.js';
import {
  cleanupSupersededProspectusDocs,
  filterSupersededProspectusDocs,
} from '../utils/prospectus-documents.util.js';

function countTorCourses(doc: {
  confirmed_data?: unknown;
  extracted_data?: unknown;
}): number {
  const confirmed =
    doc.confirmed_data && typeof doc.confirmed_data === 'object'
      ? (doc.confirmed_data as Record<string, unknown>)
      : null;
  const extracted =
    doc.extracted_data && typeof doc.extracted_data === 'object'
      ? (doc.extracted_data as Record<string, unknown>)
      : null;

  const rawItems = Array.isArray(confirmed?.grade_items)
    ? confirmed.grade_items
    : Array.isArray(extracted?.grades)
      ? extracted.grades
      : [];

  return rawItems.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    return Boolean(
      row.subject_code ||
        row.subject_name ||
        (row.grade !== null && row.grade !== undefined && row.grade !== ''),
    );
  }).length;
}

function selectApplicationTorDocument<
  T extends {
    document_id: number;
    document_type?: string | null;
    status?: string | null;
    file_name?: string | null;
    confirmed_data?: unknown;
    extracted_data?: unknown;
  },
>(docs: T[] | null | undefined): T | null {
  if (!docs || docs.length === 0) return null;
  const torDocs = docs.filter(
    (d) =>
      /^(tor|transcript)/i.test((d.document_type || '').trim()) &&
      d.status !== 'REJECTED',
  );
  if (torDocs.length === 0) return null;
  return (
    torDocs.find((d) => d.status === 'VERIFIED') ??
    torDocs.find((d) => d.status === 'STUDENT_CONFIRMED') ??
    torDocs[0]
  );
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
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {}

  private async isAwaitingShiftProspectusUpload(
    scholarProfileId: number,
    baselineStatus?: string | null,
    prospectus?: {
      document_id?: number | null;
      created_at?: Date | string | null;
      document?: { uploaded_at?: Date | string | null } | null;
    } | null,
    prefetchedLatestShift?: { reviewed_at?: Date | string | null } | null,
  ): Promise<boolean> {
    if (baselineStatus !== 'PENDING_SHIFT_PROSPECTUS') {
      return false;
    }
    if (!prospectus || !prospectus.document_id) {
      return true;
    }

    let latestApprovedShift = prefetchedLatestShift;
    if (latestApprovedShift === undefined) {
      if (
        typeof (this.prisma as any).academicChangeRequest?.findFirst !==
        'function'
      ) {
        return false;
      }

      latestApprovedShift = await (
        this.prisma as any
      ).academicChangeRequest.findFirst({
        where: { scholar_profile_id: scholarProfileId, status: 'APPROVED' },
        orderBy: { reviewed_at: 'desc' },
      });
    }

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
    const fetchPending = () =>
      this.prisma.scholarProfile.findMany({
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

    return this.cacheService?.wrap
      ? this.cacheService.wrap('baseline:coordinator:pending', fetchPending, 30_000)
      : fetchPending();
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
        const [scholar, latestApprovedShift] = await Promise.all([
          this.prisma.scholarProfile.findUnique({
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
                    in: [
                      'PROSPECTUS',
                      'HISTORICAL_CCG',
                      'TOR',
                      'Transcript of Records',
                      'GRADE_SLIP',
                    ],
                  },
                },
                orderBy: { uploaded_at: 'desc' },
              },
            },
          }),
          findLatestApprovedShift(this.prisma, scholarProfileId),
        ]);

        if (!scholar) {
          throw new NotFoundException(
            `Scholar profile ID ${scholarProfileId} not found.`,
          );
        }

        const awaitingShiftUpload = await this.isAwaitingShiftProspectusUpload(
          scholar.profile_id,
          scholar.academic_baseline_status,
          scholar.prospectus,
          latestApprovedShift,
        );

        const activeProspectus = awaitingShiftUpload ? null : scholar.prospectus;
        if (activeProspectus && !activeProspectus.is_frozen) {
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
        let prospectusCreditedCount = 0;

        for (const sub of subjects) {
          const u = Number(sub.units) || 0;
          totalUnits += u;
          if (sub.status === 'CREDITED' || sub.status === 'PASSED') {
            creditedUnits += u;
            prospectusCreditedCount += 1;
          } else {
            untakenUnits += u;
          }
        }

        const visibleDocuments = awaitingShiftUpload
          ? []
          : filterSupersededProspectusDocs(
              scholar.documents,
              activeProspectus?.document_id,
            );

        const torDoc = selectApplicationTorDocument(scholar.documents);
        const torCourseCount = torDoc ? countTorCourses(torDoc) : 0;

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
          documents: visibleDocuments,
          awaiting_new_prospectus_upload: awaitingShiftUpload,
          tor_cross_check: torDoc
            ? {
                document_id: torDoc.document_id,
                file_name: torDoc.file_name ?? null,
                status: torDoc.status,
                tor_course_count: torCourseCount,
                prospectus_credited_count: prospectusCreditedCount,
                difference: prospectusCreditedCount - torCourseCount,
              }
            : null,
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
        document: {
          select: {
            document_id: true,
            uploaded_at: true,
          },
        },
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

    const subjectsToUpdate = dto.subjects.filter((sub) =>
      Boolean(sub.subject_id),
    );
    const subjectsToCreate = dto.subjects.filter((sub) => !sub.subject_id);

    const writeOps: Promise<unknown>[] = subjectsToUpdate.map((sub) =>
      this.prisma.prospectusSubject.update({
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
      }),
    );

    if (subjectsToCreate.length > 0) {
      writeOps.push(
        this.prisma.prospectusSubject.createMany({
          data: subjectsToCreate.map((sub) => ({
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
          })),
        }),
      );
    }

    await Promise.all(writeOps);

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

    void this.auditService.log(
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
    await this.cacheService?.del?.('baseline:coordinator:pending');
    await this.cacheService?.del?.('baseline:coordinator:active-scholars');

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

    const previousYearLevel =
      prospectus.scholar_profile.current_year_level ?? null;
    const updatedYearLevel =
      typeof dto?.updated_year_level === 'number' &&
      dto.updated_year_level !== previousYearLevel
        ? dto.updated_year_level
        : undefined;

    const profileUpdateData: {
      academic_baseline_status: 'BASELINE_FROZEN';
      current_year_level?: number;
    } = { academic_baseline_status: 'BASELINE_FROZEN' };
    if (updatedYearLevel !== undefined) {
      profileUpdateData.current_year_level = updatedYearLevel;
    }

    await this.prisma.scholarProfile.update({
      where: { profile_id: prospectus.scholar_profile_id },
      data: profileUpdateData,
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

    const yearLevelAuditSuffix =
      updatedYearLevel !== undefined
        ? ` Year level updated from ${previousYearLevel ?? 'unset'} to ${updatedYearLevel}.`
        : '';

    void this.auditService.log(
      employeeUserId,
      'BASELINE_FROZEN',
      `${roleLabel} ${employee.first_name} ${employee.last_name} (${employee.title || roleLabel}) froze academic baseline for scholar ${studentName} (Prospectus ID: ${prospectusId}). Remarks: ${dto?.remarks || 'None'}${yearLevelAuditSuffix}`,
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
      ...(updatedYearLevel !== undefined
        ? { updated_year_level: updatedYearLevel }
        : {}),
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
    await this.cacheService?.del?.('baseline:coordinator:pending');
    await this.cacheService?.del?.('baseline:coordinator:active-scholars');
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
      message: `Academic baseline for ${studentName} has been frozen and locked successfully.`,
      prospectus: updatedProspectus,
      academic_baseline_status: 'BASELINE_FROZEN',
      ...(updatedYearLevel !== undefined
        ? { updated_year_level: updatedYearLevel }
        : {}),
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

    void this.auditService.log(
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
    await this.cacheService?.del?.('baseline:coordinator:pending');
    await this.cacheService?.del?.('baseline:coordinator:active-scholars');
    await this.cacheService.delPattern('dashboard:coordinator:');
    await this.cacheService.delPattern('deadlines:');

    return {
      message: 'Academic baseline unlocked for edits.',
      prospectus: updated,
      academic_baseline_status: 'PENDING_COORDINATOR_REVIEW',
    };
  }

  // 6. Coordinator / Grantor: Request scholar to re-upload a mismatched/invalid prospectus
  async requestProspectusReupload(
    employeeUserId: number,
    prospectusId: number,
    dto: RequestProspectusReuploadDto,
  ) {
    const trimmedReason = (dto?.reason || '').trim();
    if (!trimmedReason) {
      throw new BadRequestException('A re-upload reason is required.');
    }

    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });
    if (!employee) throw new NotFoundException('Employee profile not found.');

    const prospectus = await this.prisma.scholarProspectus.findUnique({
      where: { prospectus_id: prospectusId },
      include: {
        document: true,
        scholar_profile: true,
      },
    });

    if (!prospectus) {
      throw new NotFoundException(`Prospectus ID ${prospectusId} not found.`);
    }

    if (prospectus.is_frozen) {
      throw new BadRequestException(
        'Cannot request re-upload on a frozen baseline. Please unlock it first.',
      );
    }

    const latestApprovedShift = await findLatestApprovedShift(
      this.prisma,
      prospectus.scholar_profile_id,
    );
    const shiftReviewedMs = latestApprovedShift?.reviewed_at
      ? new Date(latestApprovedShift.reviewed_at).getTime()
      : 0;
    const docUploadedMs = prospectus.document?.uploaded_at
      ? new Date(prospectus.document.uploaded_at).getTime()
      : 0;

    const isShiftFlow =
      prospectus.scholar_profile?.academic_baseline_status ===
        'PENDING_SHIFT_PROSPECTUS' ||
      (shiftReviewedMs > 0 && docUploadedMs > shiftReviewedMs);
    const nextStatus = isShiftFlow
      ? 'PENDING_SHIFT_PROSPECTUS'
      : 'PENDING_PROSPECTUS';

    if (prospectus.document_id) {
      await this.prisma.scholarDocument.update({
        where: { document_id: prospectus.document_id },
        data: {
          status: 'NEEDS_REUPLOAD',
          rejection_reason: trimmedReason,
          reviewed_by_employee_id: employee.employee_id,
        },
      });
    }

    const updatedProspectus = await this.prisma.scholarProspectus.update({
      where: { prospectus_id: prospectusId },
      data: {
        is_frozen: false,
        status: 'DRAFT',
      },
    });

    await this.prisma.scholarProfile.update({
      where: { profile_id: prospectus.scholar_profile_id },
      data: { academic_baseline_status: nextStatus },
    });

    const studentName =
      `${prospectus.scholar_profile?.first_name || ''} ${prospectus.scholar_profile?.last_name || ''}`.trim() ||
      'Scholar';

    void this.auditService.log(
      employeeUserId,
      'BASELINE_REUPLOAD_REQUESTED',
      `Staff ${employee.first_name} ${employee.last_name} requested prospectus re-upload for ${studentName} (Prospectus ID: ${prospectusId}). Reason: ${trimmedReason}`,
    );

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
    await this.cacheService?.del?.('baseline:coordinator:pending');
    await this.cacheService?.del?.('baseline:coordinator:active-scholars');
    await this.cacheService.delPattern('dashboard:coordinator:');
    await this.cacheService.delPattern('deadlines:');

    const eventPayload = {
      prospectusId,
      scholarProfileId: prospectus.scholar_profile_id,
      reason: trimmedReason,
      academic_baseline_status: nextStatus,
    };

    this.eventsGateway.emitToStaff('baseline:reupload_requested', eventPayload);
    if (prospectus.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        prospectus.scholar_profile.user_id,
        'baseline:reupload_requested',
        eventPayload,
      );

      try {
        await this.notificationsService?.notifyUser(
          prospectus.scholar_profile.user_id,
          {
            title: 'Prospectus Re-upload Requested',
            message: `Please upload a corrected curriculum prospectus. Note: ${trimmedReason}`,
            category: 'system',
            link: isShiftFlow ? '/scholarProspectus' : '/scholar-onboarding',
          },
        );
      } catch (err) {
        this.logger.warn(
          `Failed to send prospectus re-upload notification: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      message: `Prospectus re-upload requested for ${studentName}.`,
      prospectus: updatedProspectus,
      academic_baseline_status: nextStatus,
      reason: trimmedReason,
    };
  }
}
