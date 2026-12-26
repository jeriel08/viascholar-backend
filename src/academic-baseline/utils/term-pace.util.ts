import {
  normalizeAcademicYear,
  normalizeSemester,
} from '../../documents/utils/academic-term.util.js';
import type { ResolvedAcademicTermStatus } from '../../settings/utils/academic-term-policy.util.js';

export type TermPaceStatus = 'ON_TRACK' | 'BEHIND' | 'NOT_ENROLLED' | 'ON_HOLD';
export type TermPaceBenchmarkSource = 'SCHOOL_COHORT' | 'SYSTEM_TERM';

export interface TermPaceInfo {
  status: TermPaceStatus;
  current_term: string | null;
  current_term_short: string | null;
  academic_year: string | null;
  semester: string | null;
  stage_label: string;
  terms_behind: number;
  benchmark_term: string | null;
  benchmark_source: TermPaceBenchmarkSource | null;
  reason: string;
  sort_rank: number;
}

export interface TermPaceScholarInput {
  profile_id: number;
  school_id?: number | null;
  school_name?: string | null;
  school_grading_system?: {
    school_name?: string | null;
  } | null;
  academic_baseline_status?: string | null;
  ready_for_graduation?: boolean;
  enrollments?: Array<{
    academic_year: string;
    semester: string;
    status: string;
    created_at?: Date | string | null;
    disbursement?: {
      status?: string | null;
    } | null;
  }>;
  grade_reports?: Array<{
    academic_year: string;
    semester: string;
    status: string;
    appeal_status?: string | null;
    evaluation_flag?: string | null;
  }>;
  disbursements?: Array<{
    academic_year: string;
    semester: string;
    status: string;
  }>;
  academic_change_requests?: Array<{
    status: string;
  }>;
}

interface ParsedTerm {
  academic_year: string;
  semester: string;
  sort_rank: number;
  regular_index: number;
  full_label: string;
  short_label: string;
  source: 'ENROLLMENT' | 'GRADE_REPORT' | 'DISBURSEMENT';
}

interface BenchmarkInfo {
  regular_index: number;
  label: string;
  source: TermPaceBenchmarkSource;
}

const ONBOARDING_ACTIVE_STATUSES = new Set([
  'BASELINE_FROZEN',
  'ON_PROBATION',
]);

function extractStartYear(normalizedAy: string): number | null {
  const match = normalizedAy.match(/^(\d{4})/);
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  return Number.isFinite(year) && year >= 1990 && year <= 2100 ? year : null;
}

function getSemesterRank(normalizedSem: string): number {
  switch (normalizedSem) {
    case '1st Semester':
      return 1;
    case '2nd Semester':
      return 2;
    case '3rd Semester':
      return 3;
    case 'Summer':
      return 4;
    case 'Annual':
      return 2;
    default:
      return 1;
  }
}

function getRegularSemesterOffset(normalizedSem: string): number {
  if (normalizedSem === '1st Semester') return 0;
  return 1;
}

function formatSemesterShort(normalizedSem: string): string {
  switch (normalizedSem) {
    case '1st Semester':
      return '1st Sem';
    case '2nd Semester':
      return '2nd Sem';
    case '3rd Semester':
      return '3rd Sem';
    case 'Summer':
      return 'Summer';
    case 'Annual':
      return 'Annual';
    default:
      return normalizedSem;
  }
}

function formatRegularIndexLabel(regularIndex: number): string {
  const startYear = Math.floor(regularIndex / 2);
  const semester = regularIndex % 2 === 0 ? '1st Semester' : '2nd Semester';
  return `AY ${startYear}-${startYear + 1} ${semester}`;
}

function parseTerm(
  rawAy?: string | null,
  rawSem?: string | null,
  source: ParsedTerm['source'] = 'ENROLLMENT',
): ParsedTerm | null {
  const ayNorm = normalizeAcademicYear(rawAy);
  if (!ayNorm) return null;
  const startYear = extractStartYear(ayNorm);
  if (startYear === null) return null;

  const fullAy = ayNorm.includes('-') ? ayNorm : `${startYear}-${startYear + 1}`;
  const semNorm = normalizeSemester(rawSem) || '1st Semester';
  const semRank = getSemesterRank(semNorm);
  const regularOffset = getRegularSemesterOffset(semNorm);

  return {
    academic_year: fullAy,
    semester: semNorm,
    sort_rank: startYear * 10 + semRank,
    regular_index: startYear * 2 + regularOffset,
    full_label: `AY ${fullAy} ${semNorm}`,
    short_label: `${fullAy} · ${formatSemesterShort(semNorm)}`,
    source,
  };
}

function sameTerm(
  rawAy: string | null | undefined,
  rawSem: string | null | undefined,
  target: ParsedTerm,
): boolean {
  const parsed = parseTerm(rawAy, rawSem);
  if (!parsed) return false;
  return (
    parsed.academic_year === target.academic_year &&
    parsed.semester === target.semester
  );
}

function mapDisbursementStage(status?: string | null): string {
  switch (status) {
    case 'SETTLED':
      return 'Awaiting Grades';
    case 'OR_SUBMITTED':
      return 'OR Under Review';
    case 'CHECK_ISSUED':
    case 'CLAIMED':
    case 'RELEASED':
      return 'Awaiting OR';
    case 'AUTHORIZED':
      return 'Check Pending';
    case 'CANCELLED':
      return 'Disbursement Cancelled';
    default:
      return 'Disbursement Pending';
  }
}

function deriveStageLabel(
  scholar: TermPaceScholarInput,
  latest: ParsedTerm | null,
): string {
  if (scholar.ready_for_graduation) {
    return 'Ready for Graduation';
  }

  const baselineStatus = scholar.academic_baseline_status || '';
  const isBaselineIncomplete =
    !ONBOARDING_ACTIVE_STATUSES.has(baselineStatus);

  if (!latest && isBaselineIncomplete) {
    return 'Onboarding';
  }

  const hasPendingShift = (scholar.academic_change_requests || []).some(
    (r) => r.status === 'PENDING_GRANTOR',
  );
  if (hasPendingShift) {
    return 'Shift / Transfer Pending';
  }

  if (!latest) {
    return 'Not Yet Enrolled';
  }

  const matchingGrade = (scholar.grade_reports || []).find(
    (gr) => gr.status !== 'REJECTED' && sameTerm(gr.academic_year, gr.semester, latest),
  );
  if (matchingGrade) {
    if (matchingGrade.status === 'APPROVED') {
      return 'Term Completed';
    }
    if (
      matchingGrade.status === 'FLAGGED' &&
      matchingGrade.appeal_status === 'PENDING_GRANTOR'
    ) {
      return 'Appeal Pending';
    }
    if (
      matchingGrade.status === 'FLAGGED' ||
      matchingGrade.status === 'REJECTED'
    ) {
      return 'Grade Flagged';
    }
    return 'Grades Under Review';
  }

  const matchingEnrollment = (scholar.enrollments || []).find(
    (en) => en.status !== 'REJECTED' && sameTerm(en.academic_year, en.semester, latest),
  );
  const matchingDisb = (scholar.disbursements || []).find(
    (d) => d.status !== 'CANCELLED' && sameTerm(d.academic_year, d.semester, latest),
  );

  if (matchingEnrollment) {
    const disbStatus =
      matchingEnrollment.disbursement?.status || matchingDisb?.status || null;
    if (
      disbStatus &&
      ['SETTLED', 'OR_SUBMITTED', 'CHECK_ISSUED', 'CLAIMED', 'RELEASED', 'AUTHORIZED'].includes(
        disbStatus,
      )
    ) {
      return mapDisbursementStage(disbStatus);
    }

    switch (matchingEnrollment.status) {
      case 'PENDING_REVIEW':
        return 'Enrollment Under Review';
      case 'CHANGES_REQUESTED':
        return 'Revision Requested';
      case 'VERIFIED':
        return 'Enrollment Verified';
      case 'APPROVED':
        return 'Enrolled · Awaiting Disbursement';
      default:
        return 'Enrolled';
    }
  }

  if (matchingDisb) {
    return mapDisbursementStage(matchingDisb.status);
  }

  return 'Not Yet Enrolled';
}

export function extractScholarLatestTerm(
  scholar: TermPaceScholarInput,
): ParsedTerm | null {
  let best: ParsedTerm | null = null;
  const consider = (candidate: ParsedTerm | null) => {
    if (!candidate) return;
    if (!best || candidate.sort_rank > best.sort_rank) {
      best = candidate;
    }
  };

  for (const en of scholar.enrollments || []) {
    if (en.status === 'REJECTED') continue;
    consider(parseTerm(en.academic_year, en.semester, 'ENROLLMENT'));
  }
  for (const gr of scholar.grade_reports || []) {
    if (gr.status === 'REJECTED') continue;
    consider(parseTerm(gr.academic_year, gr.semester, 'GRADE_REPORT'));
  }
  for (const d of scholar.disbursements || []) {
    if (d.status === 'CANCELLED') continue;
    consider(parseTerm(d.academic_year, d.semester, 'DISBURSEMENT'));
  }

  return best;
}

function getSchoolKey(scholar: TermPaceScholarInput): {
  key: string;
  label: string;
} {
  const displaySchool =
    scholar.school_name?.trim() ||
    scholar.school_grading_system?.school_name?.trim() ||
    '';

  if (scholar.school_id != null) {
    return {
      key: `id:${scholar.school_id}`,
      label: displaySchool || 'same-school',
    };
  }

  if (displaySchool) {
    return {
      key: `name:${displaySchool.toLowerCase().replace(/\s+/g, ' ')}`,
      label: displaySchool,
    };
  }

  return { key: 'unassigned', label: 'cohort' };
}

export function computeScholarsTermPace(
  scholars: TermPaceScholarInput[],
  systemActiveTerm: ResolvedAcademicTermStatus | null = null,
): Map<number, TermPaceInfo> {
  const latestByProfile = new Map<number, ParsedTerm | null>();
  const schoolGroups = new Map<
    string,
    { label: string; count: number; maxRegularIndex: number | null }
  >();

  for (const scholar of scholars) {
    const latest = extractScholarLatestTerm(scholar);
    latestByProfile.set(scholar.profile_id, latest);

    const { key, label } = getSchoolKey(scholar);
    const existing = schoolGroups.get(key) || {
      label,
      count: 0,
      maxRegularIndex: null,
    };
    existing.count += 1;
    if (latest) {
      if (
        existing.maxRegularIndex === null ||
        latest.regular_index > existing.maxRegularIndex
      ) {
        existing.maxRegularIndex = latest.regular_index;
      }
    }
    schoolGroups.set(key, existing);
  }

  const parsedSystemTerm = systemActiveTerm
    ? parseTerm(
        systemActiveTerm.effective_academic_year,
        systemActiveTerm.effective_semester,
      )
    : null;

  const systemBenchmark: BenchmarkInfo | null = parsedSystemTerm
    ? {
        regular_index: parsedSystemTerm.regular_index,
        label: formatRegularIndexLabel(parsedSystemTerm.regular_index),
        source: 'SYSTEM_TERM',
      }
    : null;

  const results = new Map<number, TermPaceInfo>();

  for (const scholar of scholars) {
    const latest = latestByProfile.get(scholar.profile_id) ?? null;
    const stageLabel = deriveStageLabel(scholar, latest);
    const { key: schoolKey, label: schoolLabel } = getSchoolKey(scholar);
    const group = schoolGroups.get(schoolKey);

    let benchmark: BenchmarkInfo | null = null;
    if (group && group.count >= 2 && group.maxRegularIndex !== null) {
      benchmark = {
        regular_index: group.maxRegularIndex,
        label: formatRegularIndexLabel(group.maxRegularIndex),
        source: 'SCHOOL_COHORT',
      };
    } else if (systemBenchmark) {
      benchmark = systemBenchmark;
    }

    const baseInfo = {
      current_term: latest?.full_label ?? null,
      current_term_short: latest?.short_label ?? null,
      academic_year: latest?.academic_year ?? null,
      semester: latest?.semester ?? null,
      stage_label: stageLabel,
      benchmark_term: benchmark?.label ?? null,
      benchmark_source: benchmark?.source ?? null,
      sort_rank: latest?.sort_rank ?? 0,
    };

    if (scholar.ready_for_graduation) {
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'ON_TRACK',
        terms_behind: 0,
        reason: '100% prospectus completed — ready for graduation confirmation.',
      });
      continue;
    }

    const baselineStatus = scholar.academic_baseline_status || '';
    const isOnboarding = !ONBOARDING_ACTIVE_STATUSES.has(baselineStatus) && !latest;
    const hasPendingShift = (scholar.academic_change_requests || []).some(
      (r) => r.status === 'PENDING_GRANTOR',
    );
    const hasUnresolvedFailureOrAppeal = (scholar.grade_reports || []).some(
      (gr) =>
        (gr.status === 'FLAGGED' ||
          gr.status === 'REJECTED' ||
          gr.evaluation_flag === 'ACADEMIC_FAILURE') &&
        gr.appeal_status !== 'APPROVED',
    );

    if (isOnboarding) {
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'ON_HOLD',
        terms_behind: 0,
        reason: 'Academic baseline onboarding in progress.',
      });
      continue;
    }

    if (hasPendingShift) {
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'ON_HOLD',
        terms_behind: 0,
        reason: 'Program shift / transfer request pending grantor review.',
      });
      continue;
    }

    if (hasUnresolvedFailureOrAppeal) {
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'ON_HOLD',
        terms_behind: 0,
        reason: 'Academic appeal or unresolved grade flag pending.',
      });
      continue;
    }

    if (!latest) {
      const targetText = benchmark
        ? benchmark.source === 'SCHOOL_COHORT'
          ? `No enrollment recorded yet. ${schoolLabel} peers are on ${benchmark.label}.`
          : `No enrollment recorded yet. Active system term is ${benchmark.label}.`
        : 'No term enrollment recorded yet.';
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'NOT_ENROLLED',
        terms_behind: 0,
        reason: targetText,
      });
      continue;
    }

    if (!benchmark) {
      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'ON_TRACK',
        terms_behind: 0,
        reason: `Latest recorded term: ${latest.full_label}.`,
      });
      continue;
    }

    const diff = benchmark.regular_index - latest.regular_index;
    if (diff >= 1) {
      const termWord = diff === 1 ? 'term' : 'terms';
      const reason =
        benchmark.source === 'SCHOOL_COHORT'
          ? `${diff} ${termWord} behind ${schoolLabel} peers (leading term: ${benchmark.label})`
          : `${diff} ${termWord} behind active system term (${benchmark.label})`;

      results.set(scholar.profile_id, {
        ...baseInfo,
        status: 'BEHIND',
        terms_behind: diff,
        reason,
      });
      continue;
    }

    const reason =
      benchmark.source === 'SCHOOL_COHORT'
        ? `Up to date with ${schoolLabel} peers (${benchmark.label})`
        : `Up to date with active system term (${benchmark.label})`;

    results.set(scholar.profile_id, {
      ...baseInfo,
      status: 'ON_TRACK',
      terms_behind: 0,
      reason,
    });
  }

  return results;
}
