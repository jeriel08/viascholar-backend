import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AppCacheService } from '../../common/cache/app-cache.service.js';
import { Role } from '../../generated/prisma/enums.js';
import {
  computeDisbursementKpis,
  mapDashboardConversation,
  mapDashboardDisbursement,
  mapDashboardMeeting,
  resolveGradeThreshold,
  summarizeScholarsHealth,
} from '../utils/dashboard-metrics.util.js';

@Injectable()
export class CoordinatorDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheService: AppCacheService,
  ) {}

  /**
   * Fast aggregated summary endpoint for Coordinator Dashboard.
   * Cached for 60 seconds per coordinator unless forceRefresh is true.
   */
  async getCoordinatorDashboardSummary(
    coordinatorUserId: number,
    forceRefresh = false,
  ) {
    const cacheKey = `dashboard:coordinator:${coordinatorUserId}`;

    return this.cacheService.wrap(
      cacheKey,
      async () => {
        const today = new Date(new Date().setHours(0, 0, 0, 0));

        const [
          applications,
          scholarProfiles,
          pendingEnrollments,
          disbursements,
          meetings,
          conversations,
          systemSetting,
          unreadMessagesCount,
        ] = await Promise.all([
          // 1. Applications with scholar profile details (Genuine prospective applicants)
          this.prisma.application.findMany({
            where: {
              stage: { not: 'Draft' },
              scholar_profile: {
                user: {
                  role: Role.APPLICANT,
                  is_active: true,
                },
              },
            },
            orderBy: { submitted_at: 'desc' },
            include: {
              scholar_profile: {
                select: {
                  profile_id: true,
                  first_name: true,
                  last_name: true,
                  scholarship_track: true,
                  course_of_study: true,
                  school_name: true,
                  avatar_url: true,
                  user: {
                    select: {
                      email: true,
                    },
                  },
                },
              },
            },
          }),

          // 2. Active Scholars with grade reports & prospectus
          this.prisma.scholarProfile.findMany({
            where: {
              user: {
                role: 'SCHOLAR',
                is_active: true,
              },
            },
            include: {
              user: {
                select: {
                  user_id: true,
                  email: true,
                },
              },
              school_grading_system: true,
              grade_reports: {
                orderBy: { submitted_at: 'desc' },
                take: 1,
              },
              prospectus: {
                include: {
                  subjects: {
                    where: { status: { in: ['PASSED', 'CREDITED'] } },
                    select: { units: true, grade: true },
                  },
                },
              },
            },
            orderBy: { profile_id: 'desc' },
          }),

          // 3. Term Enrollments Queue (exclude drafts)
          this.prisma.termEnrollment.findMany({
            where: { status: { not: 'DRAFT' } },
            orderBy: { created_at: 'desc' },
            take: 6,
            include: {
              scholar_profile: {
                select: {
                  first_name: true,
                  last_name: true,
                  school_name: true,
                  course_of_study: true,
                  user: { select: { email: true } },
                },
              },
            },
          }),

          // 4. Disbursements
          this.prisma.disbursement.findMany({
            orderBy: { disbursement_id: 'desc' },
            take: 6,
            include: {
              scholar_profile: {
                select: {
                  first_name: true,
                  last_name: true,
                  user: { select: { email: true } },
                },
              },
            },
          }),

          // 5. Coordinator Meetings
          this.prisma.meeting.findMany({
            where: {
              meeting_date: { gte: today },
            },
            orderBy: { meeting_date: 'asc' },
            take: 5,
            include: {
              scholar_profile: {
                select: {
                  first_name: true,
                  last_name: true,
                },
              },
              application: {
                include: {
                  scholar_profile: {
                    select: {
                      first_name: true,
                      last_name: true,
                    },
                  },
                },
              },
            },
          }),

          // 6. Direct Conversations with scholars
          this.prisma.conversation.findMany({
            where: {
              coordinator_user_id: coordinatorUserId,
            },
            orderBy: { updated_at: 'desc' },
            take: 5,
            include: {
              scholar: {
                select: {
                  user_id: true,
                  email: true,
                  scholar_profile: {
                    select: {
                      first_name: true,
                      last_name: true,
                      avatar_url: true,
                    },
                  },
                },
              },
              messages: {
                orderBy: { sent_at: 'desc' },
                take: 1,
              },
            },
          }),

          // 7. System Setting for grade threshold
          this.prisma.systemSetting.findFirst(),

          // 8. Total Unread Messages for Coordinator
          this.prisma.message.count({
            where: {
              conversation: {
                coordinator_user_id: coordinatorUserId,
              },
              sender_user_id: { not: coordinatorUserId },
              is_read: false,
            },
          }),
        ]);

        const gradeThreshold = resolveGradeThreshold(systemSetting);

        // A. Applicant Pipeline metrics
        const totalApplicants = applications.length;
        const stageCounts: Record<string, number> = {
          PRE_SCREENING: 0,
          DOCUMENT_VERIFICATION: 0,
          FOR_INTERVIEW: 0,
          INTERVIEW_SCHEDULED: 0,
          ENDORSED_TO_GRANTOR: 0,
          APPROVED: 0,
          REJECTED: 0,
        };

        for (const app of applications) {
          const stage = app.stage?.toUpperCase() || 'PRE_SCREENING';
          if (stageCounts[stage] !== undefined) {
            stageCounts[stage]++;
          } else {
            stageCounts.PRE_SCREENING++;
          }
        }

        const pendingReviewApplicants =
          stageCounts.PRE_SCREENING +
          stageCounts.DOCUMENT_VERIFICATION +
          stageCounts.FOR_INTERVIEW;

        // B. Scholar Health & Baseline Freeze Queue
        const {
          goodStandingCount,
          probationCount,
          actionRequiredCount,
          pendingBaselineFreezeCount,
          scholars: scholarsSummary,
        } = summarizeScholarsHealth(scholarProfiles, gradeThreshold);

        // C. Term Enrollments Queue Breakdown (only count genuine submissions with documents)
        const pendingEnrollmentsCount = pendingEnrollments.filter(
          (e) =>
            e.status === 'PENDING_REVIEW' &&
            (e.cor_document_id != null || e.soa_document_id != null),
        ).length;

        // D. Disbursements & OR Clearance Breakdown
        const { pendingOrCount, totalDisbursedSum } =
          computeDisbursementKpis(disbursements);

        return {
          kpis: {
            totalScholars: scholarProfiles.length,
            goodStandingCount,
            probationCount,
            actionRequiredCount,
            pendingBaselineFreezeCount,
            totalApplicants,
            pendingReviewApplicants,
            endorsedApplicantsCount: stageCounts.ENDORSED_TO_GRANTOR,
            pendingEnrollmentsCount,
            pendingOrCount,
            totalDisbursedSum,
            unreadMessagesCount,
          },
          applicantStages: stageCounts,
          recentApplicants: applications.slice(0, 5).map((app) => ({
            id: app.application_id,
            name:
              `${app.scholar_profile.first_name} ${app.scholar_profile.last_name}`.trim() ||
              app.scholar_profile.user.email,
            track: app.scholar_profile.scholarship_track || 'General',
            school: app.scholar_profile.school_name || 'N/A',
            stage: app.stage,
            status: app.status,
            submitted_at: app.submitted_at?.toISOString(),
          })),
          scholars: scholarsSummary.slice(0, 5),
          enrollmentQueue: pendingEnrollments.map((e) => {
            const hasCor = Boolean(e.cor_document_id);
            const hasSoa = Boolean(e.soa_document_id);
            let displayStatus = e.status;
            if (!hasCor && !hasSoa && e.status === 'PENDING_REVIEW') {
              displayStatus = 'NO_COR_SUBMITTED';
            }
            return {
              enrollment_id: e.enrollment_id,
              scholar_name:
                `${e.scholar_profile.first_name} ${e.scholar_profile.last_name}`.trim() ||
                e.scholar_profile.user.email,
              term: `${e.academic_year} • ${e.semester}`,
              units: Number(e.total_units),
              assessment: Number(e.total_assessment),
              status: displayStatus,
              has_cor: hasCor,
              has_soa: hasSoa,
              created_at: e.created_at?.toISOString(),
            };
          }),
          disbursements: disbursements.map(mapDashboardDisbursement),
          meetings: meetings.map((m) => mapDashboardMeeting(m, 'Applicant')),
          recentConversations: conversations.map(mapDashboardConversation),
        };
      },
      60 * 1000,
      forceRefresh,
    );
  }
}
