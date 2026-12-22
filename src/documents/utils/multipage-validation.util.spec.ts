import { describe, expect, it } from 'vitest';
import {
  getMaxPageCountForDocumentType,
  validateExtractedPages,
} from './multipage-validation.util.js';

describe('multipage-validation.util', () => {
  it('returns the expected page limits per document type', () => {
    expect(getMaxPageCountForDocumentType('Form 138')).toBe(6);
    expect(getMaxPageCountForDocumentType('CCG')).toBe(6);
    expect(getMaxPageCountForDocumentType('COR')).toBe(6);
    expect(getMaxPageCountForDocumentType('SOA')).toBe(6);
    expect(getMaxPageCountForDocumentType('TOR')).toBe(15);
    expect(getMaxPageCountForDocumentType('PROSPECTUS')).toBe(15);
  });

  it('rejects Form 9 + Prospectus mixed upload naming Page 2', () => {
    const result = validateExtractedPages({
      expectedFlow: 'FORM_138',
      hasMixedOrUnrelatedPages: true,
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'FORM_138',
          student_name: 'SANAO, JERIEL',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'PROSPECTUS',
          belongs_to_primary_document: false,
          summary: 'BSIT curriculum checklist',
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('Curriculum Prospectus');
  });

  it('rejects TOR + COR mixed upload', () => {
    const result = validateExtractedPages({
      expectedFlow: 'TOR',
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'TRANSCRIPT_OF_RECORDS',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'CERTIFICATE_OF_REGISTRATION',
          belongs_to_primary_document: false,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('Certificate of Registration');
  });

  it('rejects CCG with a different student name on Page 2', () => {
    const result = validateExtractedPages({
      expectedFlow: 'CCG',
      profile: { first_name: 'Jeriel', last_name: 'Sanao' },
      enforceSingleTerm: true,
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'CERTIFICATE_OF_GRADES',
          student_name: 'Jeriel Sanao',
          academic_year: '2025-2026',
          semester: '1st Semester',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'CONTINUATION',
          student_name: 'Maria Clara Santos',
          academic_year: '2025-2026',
          semester: '1st Semester',
          belongs_to_primary_document: true,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('different student');
  });

  it('rejects CCG with a different academic term on Page 2', () => {
    const result = validateExtractedPages({
      expectedFlow: 'CCG',
      profile: { first_name: 'Jeriel', last_name: 'Sanao' },
      enforceSingleTerm: true,
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'CERTIFICATE_OF_GRADES',
          student_name: 'Jeriel Sanao',
          academic_year: '2025-2026',
          semester: '1st Semester',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'CERTIFICATE_OF_GRADES',
          student_name: 'Jeriel Sanao',
          academic_year: '2025-2026',
          semester: '2nd Semester',
          belongs_to_primary_document: true,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('different academic term');
  });

  it('rejects Prospectus + Form 9 mixed upload', () => {
    const result = validateExtractedPages({
      expectedFlow: 'PROSPECTUS',
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'PROSPECTUS',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'FORM_138',
          belongs_to_primary_document: false,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('Form 138 / Form 9');
  });

  it('rejects COR + SOA mixed upload in COR mode', () => {
    const result = validateExtractedPages({
      expectedFlow: 'COR',
      enforceSingleTerm: true,
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'CERTIFICATE_OF_REGISTRATION',
          academic_year: '2025-2026',
          semester: '1st Semester',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'STATEMENT_OF_ACCOUNT',
          academic_year: '2025-2026',
          semester: '1st Semester',
          belongs_to_primary_document: false,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2');
    expect(result.reason).toContain('Statement of Account');
  });

  it('accepts valid multi-page TOR with CONTINUATION and GRADING_LEGEND', () => {
    const result = validateExtractedPages({
      expectedFlow: 'TOR',
      profile: { first_name: 'Jeriel', last_name: 'Sanao' },
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'TRANSCRIPT_OF_RECORDS',
          student_name: 'SANAO, JERIEL LIAN D.',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'CONTINUATION',
          student_name: 'SANAO, JERIEL LIAN D.',
          belongs_to_primary_document: true,
        },
        {
          page_number: 3,
          detected_document_type: 'GRADING_LEGEND',
          belongs_to_primary_document: true,
        },
      ],
    });

    expect(result).toEqual({ valid: true, reason: null });
  });

  it('rejects blank or unreadable pages explicitly', () => {
    const result = validateExtractedPages({
      expectedFlow: 'FORM_138',
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'FORM_138',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'BLANK_OR_UNREADABLE',
          belongs_to_primary_document: false,
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('Page 2 is blank or unreadable');
  });

  it('normalizes assessment synonyms to STATEMENT_OF_ACCOUNT for SOA flow', () => {
    for (const synonym of ['ASSESSMENT_FORM', 'TUITION_ASSESSMENT', 'STUDENT_LEDGER']) {
      const result = validateExtractedPages({
        expectedFlow: 'SOA',
        enforceSingleTerm: true,
        pageClassifications: [
          {
            page_number: 1,
            detected_document_type: synonym,
            belongs_to_primary_document: true,
          },
        ],
      });

      expect(result).toEqual({ valid: true, reason: null });
    }
  });

  it('reconciles single-page OTHER when primaryDocumentType matches the expected flow and belongs_to_primary_document is true', () => {
    const result = validateExtractedPages({
      expectedFlow: 'SOA',
      primaryDocumentType: 'STATEMENT_OF_ACCOUNT',
      hasMixedOrUnrelatedPages: false,
      enforceSingleTerm: true,
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'OTHER',
          belongs_to_primary_document: true,
        },
      ],
    });

    expect(result).toEqual({ valid: true, reason: null });
  });

  it('still rejects single-page OTHER when belongs_to_primary_document is false or multi-page mixes OTHER', () => {
    const singleRejected = validateExtractedPages({
      expectedFlow: 'SOA',
      primaryDocumentType: 'STATEMENT_OF_ACCOUNT',
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'OTHER',
          belongs_to_primary_document: false,
        },
      ],
    });
    expect(singleRejected.valid).toBe(false);

    const multiRejected = validateExtractedPages({
      expectedFlow: 'SOA',
      primaryDocumentType: 'STATEMENT_OF_ACCOUNT',
      pageClassifications: [
        {
          page_number: 1,
          detected_document_type: 'STATEMENT_OF_ACCOUNT',
          belongs_to_primary_document: true,
        },
        {
          page_number: 2,
          detected_document_type: 'OTHER',
          belongs_to_primary_document: true,
        },
      ],
    });
    expect(multiRejected.valid).toBe(false);
    expect(multiRejected.reason).toContain('Page 2');
  });
});
