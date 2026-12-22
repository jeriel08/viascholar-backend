import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditService } from '../../audit/audit.service.js';
import { CloudinaryService } from '../../cloudinary/cloudinary.service.js';
import { EventsGateway } from '../../events/events.gateway.js';
import {
  type NormalizedProspectusData,
  ProspectusOcrService,
} from '../prospectus-ocr.service.js';
import { AppCacheService } from '../../common/cache/app-cache.service.js';
import { jwtUserCacheKey } from '../../auth/strategies/jwt.strategy.js';
import {
  PdfMergerService,
  type ProcessedDocumentFile,
} from '../../documents/services/pdf-merger.service.js';
import {
  archiveProspectusToHistory,
  findLatestApprovedShift,
} from '../utils/shift-prospectus.util.js';
import { cleanupSupersededProspectusDocs } from '../utils/prospectus-documents.util.js';

const STOP_WORDS = new Set([
  'in',
  'of',
  'the',
  'and',
  'major',
  'with',
  'specialization',
  'track',
  'program',
  'degree',
]);

function normalizeProgramLabel(value?: string | null): string {
  if (!value) return '';
  return value
    .toLowerCase()
    .replace(/\bbachelor\s+of\s+science\s+in\b/g, 'bs ')
    .replace(/\bbachelor\s+of\s+arts\s+in\b/g, 'ba ')
    .replace(/\bbachelor\s+of\b/g, 'b ')
    .replace(/\bb\.?\s*s\.?\b/g, 'bs')
    .replace(/\bb\.?\s*a\.?\b/g, 'ba')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getProgramTokens(value?: string | null): string[] {
  const norm = normalizeProgramLabel(value);
  if (!norm) return [];
  return norm.split(' ').filter((w) => w && !STOP_WORDS.has(w));
}

function getProgramAcronym(value?: string | null): string {
  const tokens = getProgramTokens(value);
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0];
  if (tokens[0] === 'bs' || tokens[0] === 'ba') {
    return (
      tokens[0] +
      tokens
        .slice(1)
        .map((t) => t[0])
        .join('')
    );
  }
  return tokens.map((t) => t[0]).join('');
}

function programsMatch(
  aName?: string | null,
  aCode?: string | null,
  bName?: string | null,
  bCode?: string | null,
): boolean {
  const normAName = normalizeProgramLabel(aName).replace(/\s+/g, '');
  const normBName = normalizeProgramLabel(bName).replace(/\s+/g, '');
  const normACode = (aCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const normBCode = (bCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  if (normACode && normBCode && normACode === normBCode) return true;
  if (normAName && normBName && normAName === normBName) return true;

  const acroA = getProgramAcronym(aName);
  const acroB = getProgramAcronym(bName);
  if (normACode && acroB && normACode === acroB) return true;
  if (normBCode && acroA && normBCode === acroA) return true;
  if (acroA && acroB && acroA.length >= 3 && acroA === acroB) return true;

  const tokensA = getProgramTokens(aName).filter(
    (t) => t !== 'bs' && t !== 'ba',
  );
  const tokensB = getProgramTokens(bName).filter(
    (t) => t !== 'bs' && t !== 'ba',
  );
  if (tokensA.length > 0 && tokensB.length > 0) {
    const setB = new Set(tokensB);
    const shared = tokensA.filter((t) => setB.has(t)).length;
    const minLen = Math.min(tokensA.length, tokensB.length);
    if (shared === minLen && shared >= 1) return true;
  }

  return false;
}

export interface ProspectusJobRecord {
  job_id: string;
  user_id: number;
  status: 'PROCESSING' | 'COMPLETED' | 'FAILED';
  file_name: string;
  started_at: string;
  completed_at?: string;
  error?: string;
  prospectus_id?: number;
  subjects_count?: number;
  academic_baseline_status?: string;
}

const JOB_STALE_PROCESSING_MS = 10 * 60 * 1000;
const JOB_RETENTION_MS = 15 * 60 * 1000;

@Injectable()
export class BaselineDocumentIngestionService {
  private readonly logger = new Logger(BaselineDocumentIngestionService.name);
  private readonly jobsByUser = new Map<number, ProspectusJobRecord>();
  private readonly activePromisesByUser = new Map<number, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly eventsGateway: EventsGateway,
    private readonly prospectusOcrService: ProspectusOcrService,
    private readonly cacheService: AppCacheService,
    private readonly pdfMergerService: PdfMergerService,
  ) {}

  private pruneExpiredJobs(): void {
    const now = Date.now();
    for (const [uid, job] of this.jobsByUser.entries()) {
      const refIso = job.completed_at ?? job.started_at;
      const ageMs = now - new Date(refIso).getTime();
      const maxAge =
        job.status === 'PROCESSING' ? JOB_STALE_PROCESSING_MS : JOB_RETENTION_MS;
      if (ageMs > maxAge) {
        this.jobsByUser.delete(uid);
      }
    }
  }

  getProspectusJobStatus(
    userId: number,
    jobId?: string,
  ): ProspectusJobRecord | null {
    this.pruneExpiredJobs();
    const record = this.jobsByUser.get(userId) ?? null;
    if (jobId && record && record.job_id !== jobId) {
      return null;
    }
    return record;
  }

  waitForPendingJob(userId: number): Promise<void> {
    return this.activePromisesByUser.get(userId) ?? Promise.resolve();
  }

  // 1. Upload Prospectus Document & Trigger Async Background OCR Ingestion
  async uploadProspectus(userId: number, files: Express.Multer.File[]) {
    if (!files || files.length === 0) {
      throw new BadRequestException(
        'At least one prospectus file is required.',
      );
    }

    const scholar = await this.prisma.scholarProfile.findUnique({
      where: { user_id: userId },
      include: {
        prospectus: {
          include: {
            subjects: {
              orderBy: [
                { year_level: 'asc' },
                { semester: 'asc' },
                { subject_code: 'asc' },
              ],
            },
            document: true,
          },
        },
      },
    });

    if (!scholar) {
      throw new NotFoundException('Scholar profile not found.');
    }

    const isShiftUpload =
      scholar.academic_baseline_status === 'PENDING_SHIFT_PROSPECTUS';
    const isPendingCoordinatorReview =
      scholar.academic_baseline_status === 'PENDING_COORDINATOR_REVIEW';

    if (scholar.prospectus?.is_frozen && !isShiftUpload) {
      throw new ForbiddenException(
        'Your academic baseline curriculum is already frozen and cannot be modified.',
      );
    }

    this.pruneExpiredJobs();
    const existingJob = this.jobsByUser.get(userId);
    if (existingJob?.status === 'PROCESSING') {
      throw new ConflictException(
        'Your curriculum prospectus is already being processed. Please wait for extraction to finish.',
      );
    }

    const hash = createHash('sha256');
    for (const f of files) {
      hash.update(f.buffer);
    }
    const fileHash = hash.digest('hex');

    if (
      scholar.academic_baseline_status === 'PENDING_SHIFT_PROSPECTUS' &&
      typeof (this.prisma as any).scholarDocument?.findMany === 'function'
    ) {
      const latestShiftForHash =
        typeof (this.prisma as any).academicChangeRequest?.findFirst ===
        'function'
          ? await (this.prisma as any).academicChangeRequest.findFirst({
              where: { scholar_profile_id: scholar.profile_id, status: 'APPROVED' },
              select: { reviewed_at: true },
              orderBy: { reviewed_at: 'desc' },
            })
          : null;
      const shiftReviewedMs = latestShiftForHash?.reviewed_at
        ? new Date(latestShiftForHash.reviewed_at).getTime()
        : 0;
      const priorDocs = await this.prisma.scholarDocument.findMany({
        where: {
          scholar_profile_id: scholar.profile_id,
          document_type: 'PROSPECTUS',
        },
        orderBy: { uploaded_at: 'desc' },
        take: 10,
      });
      const preShiftDocs =
        shiftReviewedMs > 0
          ? priorDocs.filter(
              (d) =>
                !d.uploaded_at ||
                new Date(d.uploaded_at).getTime() <= shiftReviewedMs,
            )
          : priorDocs;
      const isExactDuplicateFile = preShiftDocs.some((d) => {
        const ext = d.extracted_data as Record<string, unknown> | null;
        return typeof ext?.file_hash === 'string' && ext.file_hash === fileHash;
      });
      if (isExactDuplicateFile) {
        throw new BadRequestException(
          'You uploaded the exact same prospectus file from your previous program. Please upload the updated prospectus for your new program.',
        );
      }
    }

    const processed = await this.pdfMergerService.processAndMergeFiles(
      files,
      'prospectus',
    );

    const jobId = randomUUID();
    const jobRecord: ProspectusJobRecord = {
      job_id: jobId,
      user_id: userId,
      status: 'PROCESSING',
      file_name: processed.fileName,
      started_at: new Date().toISOString(),
    };
    this.jobsByUser.set(userId, jobRecord);

    const task = this.processProspectusInBackground({
      jobId,
      userId,
      scholar,
      processed,
      fileHash,
      isShiftUpload,
      isPendingCoordinatorReview,
    }).finally(() => {
      if (this.activePromisesByUser.get(userId) === task) {
        this.activePromisesByUser.delete(userId);
      }
    });
    this.activePromisesByUser.set(userId, task);
    void task;

    return {
      status: 'PROCESSING' as const,
      job_id: jobId,
      file_name: processed.fileName,
      message:
        'Prospectus received. Extracting curriculum subjects in the background...',
    };
  }

  private async processProspectusInBackground(params: {
    jobId: string;
    userId: number;
    scholar: {
      profile_id: number;
      first_name: string;
      last_name: string;
      course_of_study: string | null;
      school_name?: string | null;
      prospectus?: {
        prospectus_id: number;
        document?: { uploaded_at?: Date | string | null } | null;
        subjects?: Array<{ subject_code: string }>;
      } | null;
    };
    processed: ProcessedDocumentFile;
    fileHash: string;
    isShiftUpload: boolean;
    isPendingCoordinatorReview: boolean;
  }): Promise<void> {
    const {
      jobId,
      userId,
      scholar,
      processed,
      fileHash,
      isShiftUpload,
      isPendingCoordinatorReview,
    } = params;

    try {
      // Pass the already-merged buffer so PDF merging is not performed twice
      const extracted =
        await this.prospectusOcrService.processProspectusExtraction([
          {
            buffer: processed.buffer,
            mimeType: processed.mimeType,
            fileName: processed.fileName,
            fileUrl: '',
          },
        ]);

      if (isShiftUpload) {
        await this.validateShiftedProspectusUpload(scholar, extracted, fileHash);
      }

      // Upload to Cloudinary only after OCR & shift validation pass to avoid orphans
      const uploadResult = await this.cloudinaryService.uploadBuffer(
        processed.buffer,
        'viascholar/prospectus',
        `prospectus_${scholar.profile_id}_${Date.now()}`,
        'auto',
      );

      if (isShiftUpload && scholar.prospectus) {
        // Safety net: if a pre-shift prospectus was still present on the scholar
        // profile (e.g., recovered from a stale review), snapshot its grades first.
        const latestShift = await findLatestApprovedShift(
          this.prisma,
          scholar.profile_id,
        );
        const shiftReviewedMs = latestShift?.reviewed_at
          ? new Date(latestShift.reviewed_at).getTime()
          : 0;
        const existingDocMs = scholar.prospectus.document?.uploaded_at
          ? new Date(scholar.prospectus.document.uploaded_at).getTime()
          : 0;
        if (
          shiftReviewedMs > 0 &&
          (existingDocMs === 0 || existingDocMs <= shiftReviewedMs)
        ) {
          await archiveProspectusToHistory(
            this.prisma,
            scholar.prospectus as Parameters<
              typeof archiveProspectusToHistory
            >[1],
            {
              scholarProfileId: scholar.profile_id,
              academicChangeRequestId: latestShift?.request_id ?? null,
              schoolName: scholar.school_name ?? null,
              archiveReason: latestShift?.change_type || 'PROGRAM_SHIFT',
            },
          );
        }
      }

      const doc = await this.prisma.scholarDocument.create({
        data: {
          scholar_profile_id: scholar.profile_id,
          document_type: 'PROSPECTUS',
          label: 'Curriculum Evaluation / Prospectus Sheet',
          file_name: processed.fileName,
          file_url: uploadResult.secure_url,
          file_size: processed.fileSize,
          file_type: processed.isPdf
            ? 'pdf'
            : processed.mimeType.split('/')[1] || 'pdf',
          status: 'PASSED_PRECHECK',
        },
      });

      const prospectus = await this.prisma.scholarProspectus.upsert({
        where: { scholar_profile_id: scholar.profile_id },
        create: {
          scholar_profile_id: scholar.profile_id,
          document_id: doc.document_id,
          curriculum_year: extracted.curriculum_year || 'Current Catalog',
          course_code: extracted.course_code || undefined,
          course_name:
            extracted.course_name ||
            scholar.course_of_study ||
            'Degree Program',
          total_units: extracted.total_units
            ? Number(extracted.total_units)
            : undefined,
          status: isPendingCoordinatorReview ? 'PENDING_REVIEW' : 'DRAFT',
        },
        update: {
          document_id: doc.document_id,
          curriculum_year: extracted.curriculum_year || 'Current Catalog',
          course_code: extracted.course_code || undefined,
          course_name:
            extracted.course_name ||
            scholar.course_of_study ||
            'Degree Program',
          total_units: extracted.total_units
            ? Number(extracted.total_units)
            : undefined,
          status: isPendingCoordinatorReview ? 'PENDING_REVIEW' : 'DRAFT',
          ...(isShiftUpload
            ? {
                is_frozen: false,
                frozen_at: null,
                frozen_by_employee_id: null,
              }
            : {}),
        },
      });

      await this.prisma.prospectusSubject.deleteMany({
        where: { prospectus_id: prospectus.prospectus_id },
      });

      await cleanupSupersededProspectusDocs(
        this.prisma,
        scholar.profile_id,
        doc.document_id,
      );

      if (extracted.subjects.length > 0) {
        await this.prisma.prospectusSubject.createMany({
          data: extracted.subjects.map((sub) => ({
            prospectus_id: prospectus.prospectus_id,
            subject_code: sub.subject_code,
            descriptive_title: sub.descriptive_title,
            units: sub.units,
            year_level: sub.year_level,
            semester: sub.semester,
            prerequisites: sub.prerequisites,
            status: sub.status || 'UNTAKEN',
            grade:
              sub.grade !== undefined && sub.grade !== null
                ? sub.grade
                : undefined,
            credited_term: sub.credited_term || undefined,
            remarks: sub.raw_grade_str
              ? `Extracted mark: ${sub.raw_grade_str}`
              : undefined,
          })),
        });
      }

      await this.prisma.scholarDocument.update({
        where: { document_id: doc.document_id },
        data: {
          extracted_data: { ...extracted, file_hash: fileHash } as any,
        },
      });

      const nextStatus = isShiftUpload
        ? 'PENDING_SHIFT_PROSPECTUS'
        : isPendingCoordinatorReview
          ? 'PENDING_COORDINATOR_REVIEW'
          : 'PENDING_HISTORICAL_CCG';

      await this.prisma.scholarProfile.update({
        where: { profile_id: scholar.profile_id },
        data: { academic_baseline_status: nextStatus },
      });

      await this.auditService.log(
        userId,
        'PROSPECTUS_UPLOADED',
        isPendingCoordinatorReview
          ? `Scholar replaced prospectus while under Coordinator review. Extracted ${extracted.subjects.length} subjects (Total units: ${extracted.total_units}).`
          : `Scholar uploaded prospectus. Extracted ${extracted.subjects.length} subjects (Total units: ${extracted.total_units}).`,
      );

      const fullProspectus = await this.prisma.scholarProspectus.findUnique({
        where: { prospectus_id: prospectus.prospectus_id },
        include: {
          subjects: {
            orderBy: [
              { year_level: 'asc' },
              { semester: 'asc' },
              { subject_code: 'asc' },
            ],
          },
          document: true,
        },
      });

      await this.cacheService.del(`baseline:scholar:${userId}`);
      await this.cacheService.del(`baseline:review:${scholar.profile_id}`);
      await this.cacheService.del(`dashboard:scholar:${userId}`);
      await this.cacheService?.del?.(jwtUserCacheKey(userId));
      await this.cacheService?.del?.('baseline:coordinator:pending');
      await this.cacheService?.del?.('baseline:coordinator:active-scholars');

      const existing = this.jobsByUser.get(userId);
      this.jobsByUser.set(userId, {
        job_id: jobId,
        user_id: userId,
        file_name: existing?.file_name ?? processed.fileName,
        started_at: existing?.started_at ?? new Date().toISOString(),
        status: 'COMPLETED',
        completed_at: new Date().toISOString(),
        prospectus_id: prospectus.prospectus_id,
        subjects_count: extracted.subjects.length,
        academic_baseline_status: nextStatus,
      });

      this.eventsGateway.emitToUser(userId, 'baseline:prospectus_processed', {
        jobId,
        prospectusId: prospectus.prospectus_id,
        subjectsCount: extracted.subjects.length,
        status: nextStatus,
        prospectus: fullProspectus,
      });
      this.eventsGateway.emitToStaff('baseline:prospectus_processed', {
        scholarProfileId: scholar.profile_id,
        studentName: `${scholar.first_name} ${scholar.last_name}`.trim(),
        subjectsCount: extracted.subjects.length,
      });
    } catch (err: unknown) {
      let errorMessage =
        'Failed to extract curriculum prospectus. Please check your file and try again.';
      let statusCode = 500;

      if (err instanceof HttpException) {
        statusCode = err.getStatus();
        const response = err.getResponse();
        if (typeof response === 'string') {
          errorMessage = response;
        } else if (response && typeof response === 'object') {
          const rawMsg = (response as Record<string, unknown>).message;
          if (Array.isArray(rawMsg)) {
            errorMessage = rawMsg.join(', ');
          } else if (typeof rawMsg === 'string') {
            errorMessage = rawMsg;
          } else if (err.message) {
            errorMessage = err.message;
          }
        } else if (err.message) {
          errorMessage = err.message;
        }
      } else {
        this.logger.error(
          `Background prospectus extraction failed (job ${jobId}, user ${userId}): ${err instanceof Error ? err.message : String(err)}`,
          err instanceof Error ? err.stack : undefined,
        );
      }

      const existing = this.jobsByUser.get(userId);
      this.jobsByUser.set(userId, {
        job_id: jobId,
        user_id: userId,
        file_name: existing?.file_name ?? processed.fileName,
        started_at: existing?.started_at ?? new Date().toISOString(),
        status: 'FAILED',
        completed_at: new Date().toISOString(),
        error: errorMessage,
      });

      this.eventsGateway.emitToUser(userId, 'baseline:prospectus_failed', {
        jobId,
        message: errorMessage,
        statusCode,
      });
    }
  }

  private async validateShiftedProspectusUpload(
    scholar: {
      profile_id: number;
      course_of_study: string | null;
      school_name?: string | null;
      prospectus?: {
        prospectus_id: number;
        subjects?: Array<{ subject_code: string }>;
      } | null;
    },
    extracted: NormalizedProspectusData,
    fileHash: string,
  ): Promise<void> {
    if (!extracted.subjects || extracted.subjects.length === 0) {
      throw new BadRequestException(
        'No curriculum subjects were detected in the uploaded file. Please upload a clear prospectus for your new program with credited grades included.',
      );
    }

    const latestApprovedChange =
      typeof (this.prisma as any).academicChangeRequest?.findFirst ===
      'function'
        ? await (this.prisma as any).academicChangeRequest.findFirst({
            where: {
              scholar_profile_id: scholar.profile_id,
              status: 'APPROVED',
            },
            include: {
              requested_program: {
                select: { program_code: true, program_name: true },
              },
            },
            orderBy: { reviewed_at: 'desc' },
          })
        : null;

    const priorDocs =
      typeof (this.prisma as any).scholarDocument?.findMany === 'function'
        ? await this.prisma.scholarDocument.findMany({
            where: {
              scholar_profile_id: scholar.profile_id,
              document_type: 'PROSPECTUS',
            },
            orderBy: { uploaded_at: 'desc' },
            take: 10,
          })
        : [];

    const shiftReviewedMs = latestApprovedChange?.reviewed_at
      ? new Date(latestApprovedChange.reviewed_at).getTime()
      : 0;
    const preShiftDocs =
      shiftReviewedMs > 0
        ? priorDocs.filter(
            (d) =>
              !d.uploaded_at ||
              new Date(d.uploaded_at).getTime() <= shiftReviewedMs,
          )
        : priorDocs;

    const previousDocWithData = preShiftDocs.find((d) => {
      const ext = d.extracted_data as Record<string, unknown> | null;
      return ext && Array.isArray(ext.subjects) && ext.subjects.length > 0;
    });
    const prevExtracted =
      (previousDocWithData?.extracted_data as
        (NormalizedProspectusData & { file_hash?: string }) | null) ?? null;

    if (prevExtracted?.file_hash && prevExtracted.file_hash === fileHash) {
      throw new BadRequestException(
        'You uploaded the exact same prospectus file from your previous program. Please upload the updated prospectus for your new program.',
      );
    }

    const changeType = latestApprovedChange?.change_type || 'PROGRAM_SHIFT';
    const includesProgramShift =
      changeType === 'PROGRAM_SHIFT' || changeType === 'BOTH';

    const oldCourseName =
      latestApprovedChange?.current_course_of_study ||
      prevExtracted?.course_name ||
      null;
    const oldCourseCode = prevExtracted?.course_code || null;

    const approvedCourseName =
      latestApprovedChange?.requested_course_of_study ||
      scholar.course_of_study ||
      null;
    const approvedCourseCode =
      latestApprovedChange?.requested_program?.program_code || null;

    const hasDetectedCourse = Boolean(
      extracted.course_name?.trim() || extracted.course_code?.trim(),
    );
    const matchesApprovedProgram =
      hasDetectedCourse &&
      approvedCourseName &&
      programsMatch(
        extracted.course_name,
        extracted.course_code,
        approvedCourseName,
        approvedCourseCode,
      );
    const matchesOldProgram =
      hasDetectedCourse &&
      (oldCourseName || oldCourseCode) &&
      programsMatch(
        extracted.course_name,
        extracted.course_code,
        oldCourseName,
        oldCourseCode,
      );

    if (includesProgramShift) {
      if (matchesOldProgram && !matchesApprovedProgram) {
        throw new BadRequestException(
          `The uploaded prospectus (${extracted.course_name || extracted.course_code}) matches your previous program. Please upload the prospectus for your approved new program (${approvedCourseName || 'new program'}).`,
        );
      }

      if (hasDetectedCourse && approvedCourseName && !matchesApprovedProgram) {
        throw new BadRequestException(
          `The uploaded prospectus (${extracted.course_name || extracted.course_code}) does not match your Grantor-approved program (${approvedCourseName}).`,
        );
      }
    }

    let prevSubjects: Array<{ subject_code: string }> =
      prevExtracted?.subjects && prevExtracted.subjects.length > 0
        ? prevExtracted.subjects
        : scholar.prospectus?.subjects || [];

    if (
      prevSubjects.length === 0 &&
      scholar.prospectus?.prospectus_id &&
      typeof (this.prisma as any).prospectusSubject?.findMany === 'function'
    ) {
      prevSubjects = await this.prisma.prospectusSubject.findMany({
        where: { prospectus_id: scholar.prospectus.prospectus_id },
        select: { subject_code: true },
      });
    }

    if (prevSubjects.length >= 5) {
      const newCodes = new Set(
        extracted.subjects
          .map((s) =>
            this.prospectusOcrService.normalizeSubjectCode(s.subject_code),
          )
          .filter(Boolean),
      );
      const oldCodes = new Set(
        prevSubjects
          .map((s) =>
            this.prospectusOcrService.normalizeSubjectCode(s.subject_code),
          )
          .filter(Boolean),
      );

      if (newCodes.size > 0 && oldCodes.size > 0) {
        let shared = 0;
        for (const code of newCodes) {
          if (oldCodes.has(code)) shared++;
        }
        const unionSize = new Set([...newCodes, ...oldCodes]).size;
        const jaccardSimilarity = unionSize > 0 ? shared / unionSize : 0;

        if (includesProgramShift && jaccardSimilarity >= 0.85) {
          throw new BadRequestException(
            'The uploaded prospectus contains the same curriculum subjects as your previous program prospectus. Uploading the old prospectus is blocked to prevent resetting your progress.',
          );
        }

        if (
          !includesProgramShift &&
          jaccardSimilarity >= 0.95 &&
          extracted.curriculum_year &&
          prevExtracted?.curriculum_year &&
          extracted.curriculum_year.trim().toLowerCase() ===
            prevExtracted.curriculum_year.trim().toLowerCase() &&
          Number(extracted.total_units || 0) ===
            Number(prevExtracted.total_units || 0)
        ) {
          throw new BadRequestException(
            'The uploaded prospectus appears identical to your previous school prospectus. Please upload the official prospectus from your new school.',
          );
        }
      }
    }
  }
}
