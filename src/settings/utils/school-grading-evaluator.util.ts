/**
 * Pure utility to evaluate student grades and GWA retention compliance across school configurations.
 * Handles numeric grades, UM decimal codes (e.g. 9.0, 7.1, 7.2), and alphanumeric marks (PSD, TWE, INC, DRP).
 */
export function evaluateStudentGrade(grade: number | string, schoolConfig: any) {
  const rawGradeStr = String(grade ?? '').trim();
  const specialCodes =
    (schoolConfig?.special_codes as Record<string, string>) || {};

  // 1. Evaluate Special Status Codes first (checking exact match, case-insensitive, or fixed float)
  const numGrade = Number(grade);
  const isNum = !isNaN(numGrade) && rawGradeStr !== '';
  const gradeKeyFormatted = isNum ? numGrade.toFixed(1) : rawGradeStr;

  let matchedStatus: string | undefined = undefined;
  for (const [codeKey, statusVal] of Object.entries(specialCodes)) {
    const cleanKey = String(codeKey).trim().toUpperCase();
    if (
      cleanKey === rawGradeStr.toUpperCase() ||
      (isNum && cleanKey === gradeKeyFormatted) ||
      (isNum && cleanKey === String(numGrade))
    ) {
      matchedStatus = String(statusVal).trim().toUpperCase();
      break;
    }
  }

  if (matchedStatus) {
    const pendingKeywords = [
      'LACKING_REQUIREMENTS',
      'LACKING_PAYMENT',
      'NOT_FULLY_PAID',
      'INCOMPLETE',
      'INC',
      'LEAVE_OF_ABSENCE',
      'LOA',
      'ON_HOLD',
      'PENDING',
      'LACKING PAYMENT',
      'LACKING REQUIREMENTS',
    ];
    if (
      pendingKeywords.includes(matchedStatus) ||
      matchedStatus.includes('LACKING') ||
      matchedStatus.includes('INCOMPLETE') ||
      matchedStatus.includes('PAYMENT') ||
      matchedStatus.includes('REQUIREMENT') ||
      matchedStatus.includes('HOLD')
    ) {
      return {
        isPassing: false,
        flag: 'PENDING_REQUIREMENTS',
        statusLabel: matchedStatus,
      };
    }

    const passedKeywords = [
      'PASSED',
      'PASS',
      'PSD',
      'P',
      'CREDITED',
      'SATISFACTORY',
      'S',
    ];
    if (
      passedKeywords.includes(matchedStatus) ||
      matchedStatus.startsWith('PASS') ||
      matchedStatus === 'P' ||
      matchedStatus === 'PSD'
    ) {
      return {
        isPassing: true,
        flag: 'CLEARED',
        statusLabel: matchedStatus,
      };
    }

    const failureKeywords = [
      'DROPPED',
      'FAILED',
      'FAIL',
      'FAILURE_DUE_TO_ABSENCES',
      'FA',
      'TOTAL_WITHDRAWAL',
      'TWE',
      'DISQUALIFIED',
      'UNSATISFACTORY',
      'U',
    ];
    if (
      failureKeywords.includes(matchedStatus) ||
      matchedStatus.includes('DROP') ||
      matchedStatus.includes('FAIL') ||
      matchedStatus.includes('WITHDRAW') ||
      matchedStatus.includes('DISQUALIF')
    ) {
      return {
        isPassing: false,
        flag: 'ACADEMIC_FAILURE',
        statusLabel: matchedStatus,
      };
    }

    return {
      isPassing: false,
      flag: 'ACADEMIC_FAILURE',
      statusLabel: matchedStatus,
    };
  }

  // 2. Non-numeric marks not in special_codes (common fallback keywords)
  if (!isNum) {
    const upper = rawGradeStr.toUpperCase();
    if (/^(PASSED|PASS|PSD|P|CREDITED|SATISFACTORY|S)$/i.test(upper)) {
      return { isPassing: true, flag: 'CLEARED', statusLabel: 'PASSED' };
    }
    if (/^(DROPPED|DROP|DRP|FAILED|FAIL|TWE|FA)$/i.test(upper)) {
      return {
        isPassing: false,
        flag: 'ACADEMIC_FAILURE',
        statusLabel: upper,
      };
    }
    if (/^(INC|INCOMPLETE|LOA|HOLD)$/i.test(upper)) {
      return {
        isPassing: false,
        flag: 'PENDING_REQUIREMENTS',
        statusLabel: upper,
      };
    }
    return {
      isPassing: false,
      flag: 'BELOW_PASSING_MARK',
      statusLabel: upper || 'UNKNOWN',
    };
  }

  // 3. Evaluate Numerical Thresholds (Respecting scale direction)
  let highest = Number(schoolConfig?.highest_grade);
  let passing = Number(schoolConfig?.passing_grade);
  let failing = Number(schoolConfig?.failing_grade);

  if (!schoolConfig || isNaN(highest) || isNaN(passing)) {
    if (numGrade <= 5.0 && numGrade >= 1.0) {
      highest = 1.0;
      passing = 3.0;
      failing = 5.0;
    } else {
      highest = 100;
      passing = 75;
      failing = 50;
    }
  }

  const isPassing =
    highest < failing
      ? numGrade <= passing && numGrade >= highest
      : numGrade >= passing && numGrade <= highest;

  return {
    isPassing,
    flag: isPassing ? 'CLEARED' : 'BELOW_PASSING_MARK',
    statusLabel: isPassing ? 'PASSED' : 'FAILED',
  };
}

/**
 * Evaluates if computed GWA meets retention threshold across different grading scales.
 * e.g., A 90% threshold translates to:
 * - 90.00 on a 100% percentage scale
 * - 3.50 on UM's 4.0 scale (where 2.0 = 75%, 4.0 = 100%, 3.50 = 90%)
 * - 1.80 on USEP / UP 5.0 scale (where 3.0 = 75%, 1.0 = 100%, 1.80 = 90%)
 */
export function evaluateGwaThreshold(
  gwa: number,
  globalThresholdPercent: number,
  schoolConfig?: any,
): boolean {
  if (!schoolConfig || schoolConfig.grading_scale === 'PERCENTAGE_100') {
    return gwa >= globalThresholdPercent;
  }

  const highest = Number(schoolConfig.highest_grade ?? 1.0);
  const passing = Number(schoolConfig.passing_grade ?? 3.0);
  const failing = Number(schoolConfig.failing_grade ?? 5.0);

  const normalizedPercent = Math.max(
    75,
    Math.min(100, globalThresholdPercent),
  );

  if (highest < failing) {
    const thresholdGwa =
      passing - ((normalizedPercent - 75) / 25) * (passing - highest);
    return gwa <= Number(thresholdGwa.toFixed(2));
  }

  const thresholdGwa =
    normalizedPercent <= 90
      ? passing + ((normalizedPercent - 75) / 15) * 1.5
      : 3.5 + ((normalizedPercent - 90) / 10) * (highest - 3.5);
  return gwa >= Number(thresholdGwa.toFixed(2));
}
