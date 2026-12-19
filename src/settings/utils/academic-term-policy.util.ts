import {
  academicYearsMatchForTerm,
  normalizeAcademicYear,
  normalizeSemester,
} from '../../documents/utils/academic-term.util.js';

export interface ResolvedAcademicTermStatus {
  ay_rollover_month: number;
  strict_active_term_policy: boolean;
  manual_academic_year: string | null;
  manual_semester: string | null;
  manual_override_expires_at: string | null;
  is_manual_override_active: boolean;
  is_manual_override_expired: boolean;
  effective_academic_year: string;
  effective_semester: string;
  auto_academic_year: string;
  auto_semester: string;
  valid_academic_years: string[];
  in_transition_window: boolean;
  updated_at?: string;
}

export function resolveActiveAcademicTerm(
  settings?: {
    ay_rollover_month?: number | null;
    strict_active_term_policy?: boolean | null;
    manual_academic_year?: string | null;
    manual_semester?: string | null;
    manual_override_expires_at?: Date | string | null;
    updated_at?: Date | string | null;
  } | null,
  now: Date = new Date(),
): ResolvedAcademicTermStatus {
  const rawRollover = Number(settings?.ay_rollover_month ?? 7);
  const rolloverMonth =
    Number.isFinite(rawRollover) && rawRollover >= 1 && rawRollover <= 12
      ? Math.floor(rawRollover)
      : 7;
  const strictPolicy = settings?.strict_active_term_policy ?? true;

  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  const autoStartYear = month >= rolloverMonth ? year : year - 1;
  const autoAcademicYear = `${autoStartYear}-${autoStartYear + 1}`;

  let autoSemester = '2nd Semester';
  if (month >= rolloverMonth) {
    autoSemester = '1st Semester';
  } else if (
    (rolloverMonth > 6 && month >= 6) ||
    (rolloverMonth <= 6 && month === rolloverMonth - 1)
  ) {
    autoSemester = 'Summer';
  }

  const manualAyRaw = settings?.manual_academic_year?.trim() || null;
  const manualAy = manualAyRaw
    ? normalizeAcademicYear(manualAyRaw) || manualAyRaw
    : null;
  const manualSem = settings?.manual_semester?.trim()
    ? normalizeSemester(settings.manual_semester)
    : null;

  const expiryDate = settings?.manual_override_expires_at
    ? new Date(settings.manual_override_expires_at)
    : null;
  const hasValidExpiry = Boolean(
    expiryDate && !Number.isNaN(expiryDate.getTime()),
  );
  const todayUtcMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const expiryUtcMs =
    hasValidExpiry && expiryDate
      ? Date.UTC(
          expiryDate.getUTCFullYear(),
          expiryDate.getUTCMonth(),
          expiryDate.getUTCDate(),
        )
      : null;

  const isManualOverrideExpired = Boolean(
    manualAy && expiryUtcMs !== null && todayUtcMs > expiryUtcMs,
  );
  const isManualOverrideActive = Boolean(manualAy && !isManualOverrideExpired);

  const effectiveAcademicYear = isManualOverrideActive
    ? (manualAy as string)
    : autoAcademicYear;
  const effectiveSemester =
    isManualOverrideActive && manualSem ? manualSem : autoSemester;

  // Transition window: 1-2 months before rollover (e.g. May-Jun for July rollover)
  // allows early next-AY registration at early-calendar universities without falsely allowing past AYs.
  const monthsBeforeRollover = month < rolloverMonth ? rolloverMonth - month : 99;
  const inTransitionWindow =
    !isManualOverrideActive &&
    monthsBeforeRollover >= 1 &&
    monthsBeforeRollover <= 2;

  const validYears = [effectiveAcademicYear];
  if (inTransitionWindow) {
    validYears.push(`${autoStartYear + 1}-${autoStartYear + 2}`);
  }

  return {
    ay_rollover_month: rolloverMonth,
    strict_active_term_policy: strictPolicy,
    manual_academic_year: manualAy,
    manual_semester: manualSem,
    manual_override_expires_at:
      hasValidExpiry && expiryDate
        ? expiryDate.toISOString().slice(0, 10)
        : null,
    is_manual_override_active: isManualOverrideActive,
    is_manual_override_expired: isManualOverrideExpired,
    effective_academic_year: effectiveAcademicYear,
    effective_semester: effectiveSemester,
    auto_academic_year: autoAcademicYear,
    auto_semester: autoSemester,
    valid_academic_years: validYears,
    in_transition_window: inTransitionWindow,
    ...(settings?.updated_at
      ? {
          updated_at:
            settings.updated_at instanceof Date
              ? settings.updated_at.toISOString()
              : String(settings.updated_at),
        }
      : {}),
  };
}

export function validateEnrollmentTermAgainstPolicy(
  docAcademicYear: string | null | undefined,
  docSemester: string | null | undefined,
  resolved: ResolvedAcademicTermStatus,
): { allowed: true } | { allowed: false; reason: string } {
  if (!resolved.strict_active_term_policy) {
    return { allowed: true };
  }

  const rawAy = docAcademicYear?.trim();
  if (!rawAy) {
    return { allowed: true };
  }

  const normDocAy = normalizeAcademicYear(rawAy) || rawAy;
  const normDocSem = docSemester ? normalizeSemester(docSemester) : '';

  const matchesValidWindow = resolved.valid_academic_years.some((validAy) => {
    if (normDocAy === validAy) return true;
    return academicYearsMatchForTerm(
      normDocAy,
      validAy,
      normDocSem || resolved.effective_semester,
    );
  });

  if (matchesValidWindow) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: `Outdated or off-cycle enrollment document: This document is for AY ${normDocAy}, while the current active academic year is AY ${resolved.effective_academic_year} (${resolved.effective_semester}). Please upload your current-term document or ask a Coordinator/Grantor if multi-year testing mode should be enabled.`,
  };
}
