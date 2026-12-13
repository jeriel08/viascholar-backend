export interface FallbackGradeItem {
  subject_code?: string | null;
  subject_name?: string | null;
  units?: number | string | null;
  grade?: number | string | null;
}

export interface FallbackGradingLegend {
  grading_scale?: string | null;
  special_codes?: Record<string, string> | null;
}

export function isHighSchoolReportCard(
  documentType?: string | null,
  detectedType?: string | null,
): boolean {
  if (detectedType === 'FORM_138') return true;
  return /138|137|form\s*9|sf9|report\s*card|high\s*school|shs|senior\s*high/i.test(
    documentType || '',
  );
}

function buildSpecialCodeSet(
  specialCodes?: Record<string, string> | null,
): Set<string> {
  const set = new Set<string>();
  if (!specialCodes || typeof specialCodes !== 'object') return set;

  for (const rawKey of Object.keys(specialCodes)) {
    const trimmed = rawKey.trim().toLowerCase();
    if (!trimmed) continue;
    set.add(trimmed);
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) {
      set.add(String(asNum));
      set.add(asNum.toFixed(1));
    }
  }
  return set;
}

function isExcludedGrade(
  rawGrade: number | string | null | undefined,
  numGrade: number,
  gradingScale: string | null | undefined,
  specialCodeSet: Set<string>,
): boolean {
  if (rawGrade == null) return true;
  const rawStr = String(rawGrade).trim().toLowerCase();
  if (!rawStr || !Number.isFinite(numGrade) || numGrade <= 0 || numGrade > 100) {
    return true;
  }

  if (
    specialCodeSet.has(rawStr) ||
    specialCodeSet.has(String(numGrade)) ||
    specialCodeSet.has(numGrade.toFixed(1))
  ) {
    return true;
  }

  if (gradingScale === 'NUMERIC_4_POINT' && numGrade > 4.0) return true;
  if (gradingScale === 'NUMERIC_5_POINT' && numGrade > 5.0) return true;
  return false;
}

export function computeFallbackGeneralAverage(params: {
  grades?: FallbackGradeItem[] | null;
  isForm138?: boolean;
  gradingLegend?: FallbackGradingLegend | null;
}): number | undefined {
  const { grades, isForm138 = false, gradingLegend } = params;
  if (!Array.isArray(grades) || grades.length === 0) return undefined;

  const specialCodes = buildSpecialCodeSet(gradingLegend?.special_codes);
  const scale = gradingLegend?.grading_scale;

  const validItems = grades.filter((item) => {
    const numGrade = Number(item.grade);
    return !isExcludedGrade(item.grade, numGrade, scale, specialCodes);
  });

  if (validItems.length === 0) return undefined;

  if (isForm138) {
    const hasMapeh = validItems.some((i) =>
      /^mapeh$/i.test(String(i.subject_code || i.subject_name || '').trim()),
    );
    const mapehSubSubjects = /^(music|arts|physical education|pe|health)$/i;
    const coreItems = hasMapeh
      ? validItems.filter(
          (i) =>
            !mapehSubSubjects.test(String(i.subject_name || '').trim()) &&
            !mapehSubSubjects.test(String(i.subject_code || '').trim()),
        )
      : validItems;

    let sum = 0;
    let count = 0;
    for (const item of coreItems) {
      const numGrade = Number(item.grade);
      if (Number.isFinite(numGrade)) {
        sum += numGrade;
        count += 1;
      }
    }
    return count > 0 ? Number((sum / count).toFixed(2)) : undefined;
  }

  let totalUnits = 0;
  let weightedSum = 0;
  for (const item of validItems) {
    const numGrade = Number(item.grade);
    let weight = 1;
    if (item.units != null && String(item.units).trim() !== '') {
      const parsedUnits = Number(item.units);
      if (Number.isFinite(parsedUnits)) {
        weight = parsedUnits;
      }
    }
    if (weight <= 0) continue;
    totalUnits += weight;
    weightedSum += numGrade * weight;
  }

  return totalUnits > 0
    ? Number((weightedSum / totalUnits).toFixed(2))
    : undefined;
}
