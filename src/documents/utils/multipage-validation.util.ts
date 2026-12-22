import { matchApplicantName, tokenizeName, type NameProfile } from './name-match.util.js';

export const MAX_FILES_PER_UPLOAD = 10;

export type ExpectedMultiPageFlow =
  | 'FORM_138'
  | 'TOR'
  | 'CCG'
  | 'PROSPECTUS'
  | 'COR'
  | 'SOA'
  | 'CONSOLIDATED';

export interface PageClassification {
  page_number: number;
  detected_document_type: string;
  student_name?: string | null;
  academic_year?: string | null;
  semester?: string | null;
  belongs_to_primary_document?: boolean;
  summary?: string | null;
}

export const PAGE_CLASSIFICATION_DOC_TYPES = [
  'FORM_138',
  'TRANSCRIPT_OF_RECORDS',
  'CERTIFICATE_OF_GRADES',
  'PROSPECTUS',
  'STATEMENT_OF_ACCOUNT',
  'CERTIFICATE_OF_REGISTRATION',
  'CONSOLIDATED_ENROLLMENT',
  'GRADING_LEGEND',
  'CONTINUATION',
  'RECEIPT',
  'ID_CARD',
  'BLANK_OR_UNREADABLE',
  'OTHER',
] as const;

export const PAGE_CLASSIFICATION_SCHEMA_FIELDS = {
  has_mixed_or_unrelated_pages: {
    type: 'boolean',
    description:
      'True if ANY page in the upload is a different document type, belongs to a different student, is from a different academic term (when single-term), or is unrelated to the primary document. False if every page legitimately belongs to the same document (including continuation pages and back-of-TOR grading legends).',
  },
  page_classifications: {
    type: 'array',
    description:
      'Per-page integrity audit covering EVERY page of the uploaded file(s) in order (page_number starts at 1). Always populate one entry per page.',
    items: {
      type: 'object',
      properties: {
        page_number: {
          type: 'integer',
          description: '1-based page number inside the merged document.',
        },
        detected_document_type: {
          type: 'string',
          enum: [...PAGE_CLASSIFICATION_DOC_TYPES],
          description:
            "Document type visible on this specific page. Use 'STATEMENT_OF_ACCOUNT' for Statement of Account (SOA), Tuition Fee Assessment, Assessment Form, Student Portal Assessment, Student Ledger, or Billing Statement. Use 'CERTIFICATE_OF_REGISTRATION' for COR, Class Schedule, Study Load, or Form 1. Use 'CONSOLIDATED_ENROLLMENT' for forms containing both enrolled subjects and tuition fees. Use 'PROSPECTUS' for Curriculum Prospectus, Program Checklist, or Evaluation Sheet. Use 'CONTINUATION' for legitimate continuation pages (e.g., Page 2 of a Form 9, extra pages of a TOR/Prospectus). Use 'GRADING_LEGEND' for the grading system/scale table on the back of a TOR/grade report.",
        },
        student_name: {
          type: 'string',
          description:
            'Student name printed on this specific page, if visible. Null if not printed on this page.',
        },
        academic_year: {
          type: 'string',
          description:
            'Academic/school year printed on this specific page (e.g. "2024-2025", or "2024" for Summer 2024), if visible. Null if not printed on this page.',
        },
        semester: {
          type: 'string',
          description:
            'Semester/term printed on this specific page (e.g. "1st Semester", "2nd Semester", "Summer"), if visible. Null if not printed on this page.',
        },
        belongs_to_primary_document: {
          type: 'boolean',
          description:
            'True ONLY if this page legitimately belongs to the same primary document as Page 1. False if this page is a different document type (e.g. a Prospectus appended to a Form 9), another student, or blank/unreadable.',
        },
        summary: {
          type: 'string',
          description: 'Short 1-line description of what this page contains.',
        },
      },
      required: [
        'page_number',
        'detected_document_type',
        'belongs_to_primary_document',
      ],
    },
  },
};

const FLOW_LABELS: Record<ExpectedMultiPageFlow, string> = {
  FORM_138: 'Form 138 / Form 9 report card',
  TOR: 'College Transcript of Records (TOR)',
  CCG: 'Certified Copy of Grades (CCG)',
  PROSPECTUS: 'Curriculum Prospectus',
  COR: 'Certificate of Registration (COR)',
  SOA: 'Statement of Account (SOA)',
  CONSOLIDATED: 'Consolidated Enrollment & Assessment Form',
};

const ALLOWED_PAGE_TYPES: Record<ExpectedMultiPageFlow, string[]> = {
  FORM_138: ['FORM_138', 'CONTINUATION', 'GRADING_LEGEND'],
  TOR: ['TRANSCRIPT_OF_RECORDS', 'CONTINUATION', 'GRADING_LEGEND'],
  CCG: ['CERTIFICATE_OF_GRADES', 'CONTINUATION', 'GRADING_LEGEND'],
  PROSPECTUS: ['PROSPECTUS', 'CONTINUATION'],
  COR: ['CERTIFICATE_OF_REGISTRATION', 'CONSOLIDATED_ENROLLMENT', 'CONTINUATION'],
  SOA: ['STATEMENT_OF_ACCOUNT', 'CONSOLIDATED_ENROLLMENT', 'CONTINUATION'],
  CONSOLIDATED: [
    'CONSOLIDATED_ENROLLMENT',
    'CERTIFICATE_OF_REGISTRATION',
    'STATEMENT_OF_ACCOUNT',
    'CONTINUATION',
  ],
};

const DETECTED_TYPE_LABELS: Record<string, string> = {
  FORM_138: 'a Form 138 / Form 9 report card',
  TRANSCRIPT_OF_RECORDS: 'a Transcript of Records (TOR)',
  CERTIFICATE_OF_GRADES: 'a Certified Copy of Grades (CCG)',
  PROSPECTUS: 'a Curriculum Prospectus',
  STATEMENT_OF_ACCOUNT: 'a Statement of Account / Billing',
  CERTIFICATE_OF_REGISTRATION: 'a Certificate of Registration (COR)',
  CONSOLIDATED_ENROLLMENT: 'a Consolidated Enrollment & Assessment Form',
  GRADING_LEGEND: 'a grading legend page',
  CONTINUATION: 'a continuation page',
  RECEIPT: 'an Official Receipt',
  ID_CARD: 'an ID card',
  BLANK_OR_UNREADABLE: 'blank or unreadable',
  OTHER: 'an unrelated document',
};

export function getMaxPageCountForDocumentType(documentType: string): number {
  const type = (documentType || '').trim();
  if (/tor|transcript|prospectus|curriculum/i.test(type)) {
    return 15;
  }
  if (
    /138|137|form\s*9|sf9|report\s*card|ccg|cog|grades|cor|soa|enrollment|consolidated/i.test(
      type,
    )
  ) {
    return 6;
  }
  return 10;
}

const PAGE_DOC_TYPE_SYNONYMS: Record<string, string> = {
  SOA: 'STATEMENT_OF_ACCOUNT',
  ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  ASSESSMENT_FORM: 'STATEMENT_OF_ACCOUNT',
  TUITION_ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  TUITION_FEE_ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  FEE_ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  PORTAL_ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  STUDENT_PORTAL_ASSESSMENT: 'STATEMENT_OF_ACCOUNT',
  STUDENT_LEDGER: 'STATEMENT_OF_ACCOUNT',
  BILLING: 'STATEMENT_OF_ACCOUNT',
  BILLING_STATEMENT: 'STATEMENT_OF_ACCOUNT',
  COR: 'CERTIFICATE_OF_REGISTRATION',
  CLASS_SCHEDULE: 'CERTIFICATE_OF_REGISTRATION',
  STUDY_LOAD: 'CERTIFICATE_OF_REGISTRATION',
  ENROLLMENT_SCHEDULE: 'CERTIFICATE_OF_REGISTRATION',
  FORM_1: 'CERTIFICATE_OF_REGISTRATION',
  MATRICULATION: 'CONSOLIDATED_ENROLLMENT',
  CERTIFICATE_OF_MATRICULATION: 'CONSOLIDATED_ENROLLMENT',
  COM: 'CONSOLIDATED_ENROLLMENT',
  CCG: 'CERTIFICATE_OF_GRADES',
  COG: 'CERTIFICATE_OF_GRADES',
  GRADE_SLIP: 'CERTIFICATE_OF_GRADES',
  GRADE_REPORT: 'CERTIFICATE_OF_GRADES',
  TOR: 'TRANSCRIPT_OF_RECORDS',
  TRANSCRIPT: 'TRANSCRIPT_OF_RECORDS',
  FORM_9: 'FORM_138',
  SF9: 'FORM_138',
  REPORT_CARD: 'FORM_138',
};

export function normalizePageDocType(rawType?: string | null): string {
  const normalized = (rawType || 'OTHER')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (!normalized) return 'OTHER';
  return PAGE_DOC_TYPE_SYNONYMS[normalized] ?? normalized;
}

export function formatDetectedPageType(type?: string | null): string {
  const normalized = normalizePageDocType(type);
  return DETECTED_TYPE_LABELS[normalized] ?? 'an unrelated document';
}

function normalizeTermYear(rawAy?: string | null): string | null {
  if (!rawAy || typeof rawAy !== 'string') return null;
  const trimmed = rawAy.trim();
  if (!trimmed) return null;

  const rangeMatch = trimmed.match(/\b(20\d{2})\s*[-/]\s*(\d{2,4})\b/);
  if (rangeMatch) {
    const y1 = rangeMatch[1];
    const y2 =
      rangeMatch[2].length === 2 ? `20${rangeMatch[2]}` : rangeMatch[2];
    return `${y1}-${y2}`;
  }

  const singleYearMatch = trimmed.match(/\b(20\d{2})\b/);
  if (singleYearMatch) {
    return singleYearMatch[1];
  }
  return null;
}

function normalizeTermSemester(rawSem?: string | null): string | null {
  if (!rawSem || typeof rawSem !== 'string') return null;
  const lower = rawSem.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('summer') || lower.includes('midyear')) return 'Summer';
  if (lower.includes('2nd') || lower.includes('second')) return '2nd Semester';
  if (lower.includes('3rd') || lower.includes('third')) return '3rd Trimester';
  if (lower.includes('1st') || lower.includes('first')) return '1st Semester';
  return null;
}

function formatTermDisplay(ay: string | null, sem: string | null): string {
  return [sem, ay].filter(Boolean).join(' ') || 'unknown term';
}

function hasAnyOverlappingNameToken(a: string, b: string): boolean {
  const tokensA = tokenizeName(a).filter((t) => t.length >= 2);
  const tokensB = new Set(tokenizeName(b).filter((t) => t.length >= 2));
  if (tokensA.length === 0 || tokensB.size === 0) return true;
  return tokensA.some((t) => tokensB.has(t));
}

export interface ValidateExtractedPagesOptions {
  expectedFlow: ExpectedMultiPageFlow;
  pageClassifications?: PageClassification[] | null;
  hasMixedOrUnrelatedPages?: boolean | null;
  primaryDocumentType?: string | null;
  profile?: NameProfile | null;
  enforceSingleTerm?: boolean;
}

export interface PageValidationResult {
  valid: boolean;
  reason: string | null;
}

export function validateExtractedPages(
  opts: ValidateExtractedPagesOptions,
): PageValidationResult {
  const {
    expectedFlow,
    pageClassifications,
    hasMixedOrUnrelatedPages,
    primaryDocumentType,
    profile,
    enforceSingleTerm = false,
  } = opts;

  const expectedLabel = FLOW_LABELS[expectedFlow];
  const allowedTypes = ALLOWED_PAGE_TYPES[expectedFlow];
  const normalizedPrimary = primaryDocumentType
    ? normalizePageDocType(primaryDocumentType)
    : null;
  const pages = Array.isArray(pageClassifications) ? pageClassifications : [];

  if (pages.length === 0) {
    if (hasMixedOrUnrelatedPages === true) {
      return {
        valid: false,
        reason: `Mixed or unrelated pages detected in this upload. Please ensure all pages belong to the same ${expectedLabel} and re-upload.`,
      };
    }
    return { valid: true, reason: null };
  }

  // 1. Validate per-page document type and belonging flag
  for (const page of pages) {
    const pageNum = page.page_number || 1;
    let normalizedType = normalizePageDocType(page.detected_document_type);

    // Reconcile single-page false-negative 'OTHER' when top-level classification already matched
    if (
      pages.length === 1 &&
      normalizedType === 'OTHER' &&
      normalizedPrimary &&
      allowedTypes.includes(normalizedPrimary) &&
      page.belongs_to_primary_document !== false &&
      hasMixedOrUnrelatedPages !== true
    ) {
      normalizedType = normalizedPrimary;
    }

    if (normalizedType === 'BLANK_OR_UNREADABLE') {
      return {
        valid: false,
        reason: `Page ${pageNum} is blank or unreadable. Please remove blank or blurry pages and re-upload your ${expectedLabel}.`,
      };
    }

    const typeAllowed = allowedTypes.includes(normalizedType);
    if (!typeAllowed) {
      const detectedLabel = formatDetectedPageType(normalizedType);
      return {
        valid: false,
        reason: `Page ${pageNum} appears to be ${detectedLabel} instead of a ${expectedLabel}. Please remove unrelated pages and re-upload.`,
      };
    }

    if (page.belongs_to_primary_document === false) {
      const detectedLabel = formatDetectedPageType(normalizedType);
      const detail =
        normalizedType !== 'CONTINUATION' &&
        normalizedType !== 'GRADING_LEGEND' &&
        !allowedTypes.includes(normalizedType)
          ? detectedLabel
          : page.summary
            ? `unrelated content (${page.summary})`
            : 'an unrelated page';
      return {
        valid: false,
        reason: `Page ${pageNum} appears to be ${detail} that does not belong to your ${expectedLabel}. Please remove unrelated pages and re-upload.`,
      };
    }
  }

  if (hasMixedOrUnrelatedPages === true) {
    return {
      valid: false,
      reason: `This upload mixes multiple unrelated documents. Please upload pages from a single ${expectedLabel} only.`,
    };
  }

  // 2. Cross-page student identity consistency (all flows except Prospectus)
  if (expectedFlow !== 'PROSPECTUS') {
    let firstNamedPage: { pageNum: number; name: string } | null = null;
    for (const page of pages) {
      const name = typeof page.student_name === 'string' ? page.student_name.trim() : '';
      if (!name) continue;
      const pageNum = page.page_number || 1;

      if (profile && (profile.first_name || profile.last_name)) {
        const match = matchApplicantName(profile, name);
        if (!match.matched) {
          return {
            valid: false,
            reason: `Page ${pageNum} appears to belong to a different student ("${name}"). All pages must belong to your own document.`,
          };
        }
      }

      if (!firstNamedPage) {
        firstNamedPage = { pageNum, name };
      } else if (!hasAnyOverlappingNameToken(firstNamedPage.name, name)) {
        return {
          valid: false,
          reason: `Page ${pageNum} lists a different student name ("${name}") than Page ${firstNamedPage.pageNum} ("${firstNamedPage.name}"). Please upload pages belonging to one student only.`,
        };
      }
    }
  }

  // 3. Cross-page academic term consistency (single-term flows)
  if (enforceSingleTerm) {
    let firstYearPage: { pageNum: number; ay: string; sem: string | null } | null = null;
    let firstSemPage: { pageNum: number; ay: string | null; sem: string } | null = null;

    for (const page of pages) {
      const pageNum = page.page_number || 1;
      const ay = normalizeTermYear(page.academic_year);
      const sem = normalizeTermSemester(page.semester);

      if (ay) {
        if (!firstYearPage) {
          firstYearPage = { pageNum, ay, sem };
        } else if (firstYearPage.ay !== ay) {
          return {
            valid: false,
            reason: `Page ${pageNum} is for a different academic term (${formatTermDisplay(ay, sem)}) than Page ${firstYearPage.pageNum} (${formatTermDisplay(firstYearPage.ay, firstYearPage.sem)}). Please upload pages from a single term only.`,
          };
        }
      }

      if (sem) {
        if (!firstSemPage) {
          firstSemPage = { pageNum, ay, sem };
        } else if (firstSemPage.sem !== sem) {
          return {
            valid: false,
            reason: `Page ${pageNum} is for a different academic term (${formatTermDisplay(ay, sem)}) than Page ${firstSemPage.pageNum} (${formatTermDisplay(firstSemPage.ay, firstSemPage.sem)}). Please upload pages from a single term only.`,
          };
        }
      }
    }
  }

  return { valid: true, reason: null };
}
