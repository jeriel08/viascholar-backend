export interface MatchableProspectusSubject {
  subject_id?: number;
  subject_code?: string | null;
  descriptive_title?: string | null;
  status?: string | null;
}

export interface SubjectMatchCandidate {
  curriculum_subject_id?: number | string | null;
  subject_code?: string | null;
  descriptive_title?: string | null;
}

/**
 * Normalizes a subject code for comparison by stripping separators and
 * converting trailing Roman numerals preceded by a letter (e.g. "MATH II" -> "MATH2").
 */
export function normalizeSubjectCode(code?: string | null): string {
  if (!code) return '';
  return code
    .trim()
    .toUpperCase()
    .replace(/[\s\-_./\\]+/g, '')
    .replace(/(?<=[A-Z])III$/g, '3')
    .replace(/(?<=[A-Z])II$/g, '2')
    .replace(/(?<=[A-Z])I$/g, '1');
}

/**
 * Strips trailing LAB/LEC/numeric-suffixed L markers to match combined or paired
 * lecture/laboratory curriculum subjects without mangling codes like "FIL" or "ENGL".
 */
export function getBaseSubjectCode(code?: string | null): string {
  const norm = normalizeSubjectCode(code);
  if (!norm) return '';
  return norm
    .replace(/(?:LAB|LEC)$/i, '')
    .replace(/(?<=\d[A-Z]?)L$/i, '')
    .replace(/(?<=\d)L$/i, '');
}

/**
 * Normalizes a descriptive subject title for fuzzy fallback matching,
 * stripping lecture/laboratory labels and punctuation.
 */
export function normalizeSubjectTitle(title?: string | null): string {
  return (title || '')
    .toLowerCase()
    .replace(/\b(lab|laboratory|lec|lecture)\b/g, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

/**
 * Finds the best matching prospectus subject for an enrolled/audited subject
 * using curriculum_subject_id, exact normalized code, base code (preferring UNTAKEN),
 * and normalized title (length > 3, preferring UNTAKEN).
 */
export function findMatchingProspectusSubject<
  T extends MatchableProspectusSubject,
>(
  prospectusSubjects: T[],
  candidate: SubjectMatchCandidate,
  options: {
    codeFirst?: boolean;
    normalizeCode?: (code: string) => string;
  } = {},
): T | undefined {
  const normFn = options.normalizeCode ?? normalizeSubjectCode;
  const targetId = candidate.curriculum_subject_id
    ? Number(candidate.curriculum_subject_id)
    : NaN;

  const findById = () =>
    Number.isFinite(targetId)
      ? prospectusSubjects.find((ps) => ps.subject_id === targetId)
      : undefined;

  const findByCode = () => {
    if (!candidate.subject_code) return undefined;
    const normCode = normFn(candidate.subject_code);
    if (!normCode) return undefined;
    return prospectusSubjects.find(
      (ps) => ps.subject_code && normFn(ps.subject_code) === normCode,
    );
  };

  let matchingSubject = options.codeFirst
    ? findByCode() || findById()
    : findById() || findByCode();

  if (!matchingSubject && candidate.subject_code) {
    const baseCode = getBaseSubjectCode(candidate.subject_code);
    if (baseCode) {
      matchingSubject =
        prospectusSubjects.find(
          (ps) =>
            ps.subject_code &&
            getBaseSubjectCode(ps.subject_code) === baseCode &&
            ps.status === 'UNTAKEN',
        ) ||
        prospectusSubjects.find(
          (ps) =>
            ps.subject_code && getBaseSubjectCode(ps.subject_code) === baseCode,
        );
    }
  }

  if (!matchingSubject && candidate.descriptive_title) {
    const normTitle = normalizeSubjectTitle(candidate.descriptive_title);
    if (normTitle.length > 3) {
      matchingSubject =
        prospectusSubjects.find(
          (ps) =>
            ps.descriptive_title &&
            normalizeSubjectTitle(ps.descriptive_title) === normTitle &&
            ps.status === 'UNTAKEN',
        ) ||
        prospectusSubjects.find(
          (ps) =>
            ps.descriptive_title &&
            normalizeSubjectTitle(ps.descriptive_title) === normTitle,
        );
    }
  }

  return matchingSubject;
}
