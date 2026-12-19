import {
  calculateScholarGwa,
  evaluateScholarHealth,
} from './scholar-evaluation.util.js';

export function resolveGradeThreshold(
  systemSetting?: { grade_threshold?: unknown } | null,
): number {
  return systemSetting?.grade_threshold
    ? Number(systemSetting.grade_threshold)
    : 90.0;
}

export function summarizeScholarsHealth(
  scholarProfiles: any[],
  gradeThreshold: number,
) {
  let goodStandingCount = 0;
  let probationCount = 0;
  let actionRequiredCount = 0;
  let pendingBaselineFreezeCount = 0;

  const scholars = scholarProfiles.map((scholar) => {
    const name =
      `${scholar.first_name} ${scholar.last_name}`.trim() ||
      scholar.user.email.split('@')[0];
    const school =
      scholar.school_name ||
      scholar.school_grading_system?.school_name ||
      'Unassigned';
    const course = scholar.course_of_study || 'General';

    const isBaselinePending =
      scholar.academic_baseline_status === 'PENDING_COORDINATOR_REVIEW' ||
      !scholar.prospectus?.is_frozen;
    if (isBaselinePending) {
      pendingBaselineFreezeCount++;
    }

    const gwa = calculateScholarGwa(scholar, gradeThreshold);
    const latestReport = scholar.grade_reports[0];
    const health = evaluateScholarHealth(
      gwa,
      scholar,
      latestReport,
      gradeThreshold,
    );

    if (health === 'bad') {
      actionRequiredCount++;
    } else if (health === 'warn') {
      probationCount++;
    } else {
      goodStandingCount++;
    }

    return {
      id: scholar.profile_id,
      user_id: scholar.user.user_id,
      name,
      email: scholar.user.email,
      school,
      course,
      gwa: Number(gwa.toFixed(2)),
      health,
      academic_baseline_status: scholar.academic_baseline_status,
      is_frozen: scholar.prospectus?.is_frozen || false,
    };
  });

  return {
    goodStandingCount,
    probationCount,
    actionRequiredCount,
    pendingBaselineFreezeCount,
    scholars,
  };
}

export function computeDisbursementKpis(disbursements: any[]) {
  const pendingOrCount = disbursements.filter(
    (d) =>
      (d.status === 'RELEASED' || d.status === 'CLAIMED') && !d.or_document_id,
  ).length;

  const totalDisbursedSum = disbursements
    .filter(
      (d) =>
        d.status === 'RELEASED' ||
        d.status === 'CLAIMED' ||
        d.status === 'SETTLED',
    )
    .reduce((acc, d) => acc + Number(d.amount), 0);

  return { pendingOrCount, totalDisbursedSum };
}

export function mapDashboardDisbursement(d: any) {
  return {
    disbursement_id: d.disbursement_id,
    scholar_name:
      `${d.scholar_profile.first_name} ${d.scholar_profile.last_name}`.trim() ||
      d.scholar_profile.user.email,
    term: `${d.academic_year} • ${d.semester}`,
    amount: Number(d.amount),
    status: d.status,
    has_or: Boolean(d.or_document_id),
    date_issued: d.date_issued?.toISOString() || null,
    date_claimed: d.date_claimed?.toISOString() || null,
  };
}

export function mapDashboardMeeting(m: any, fallbackAttendee: string) {
  const attendee = m.scholar_profile
    ? `${m.scholar_profile.first_name} ${m.scholar_profile.last_name}`.trim()
    : m.application?.scholar_profile
      ? `${m.application.scholar_profile.first_name} ${m.application.scholar_profile.last_name}`.trim()
      : fallbackAttendee;

  return {
    id: m.meeting_id,
    title: m.title,
    attendee,
    date: m.meeting_date?.toISOString(),
    time: m.meeting_time || 'Scheduled Time',
    meeting_link: m.meeting_link,
    status: m.status || 'SCHEDULED',
  };
}

export function mapDashboardConversation(c: any) {
  return {
    id: c.conversation_id,
    scholar_id: c.scholar.user_id,
    scholar_name:
      `${c.scholar.scholar_profile?.first_name || ''} ${c.scholar.scholar_profile?.last_name || ''}`.trim() ||
      c.scholar.email,
    email: c.scholar.email,
    last_message:
      c.messages[0]?.message_text ||
      c.last_message_preview ||
      'No messages yet',
    last_message_at:
      c.messages[0]?.sent_at?.toISOString() || c.updated_at?.toISOString(),
  };
}
