import { PAGE_CLASSIFICATION_SCHEMA_FIELDS } from '../utils/multipage-validation.util.js';

export const DOCUMENT_DATA_SCHEMA = {
  type: 'object',
  properties: {
    detected_document_type: {
      type: 'string',
      enum: [
        'FORM_138',
        'TRANSCRIPT_OF_RECORDS',
        'CERTIFICATE_OF_GRADES',
        'PROSPECTUS',
        'STATEMENT_OF_ACCOUNT',
        'CERTIFICATE_OF_REGISTRATION',
        'OTHER',
      ],
      description:
        "Classification of the document. 'FORM_138' for DepEd Form 138 / SF9-SHS / SF9-JHS / Form 9 / Form 137 / Progress Report Card; 'TRANSCRIPT_OF_RECORDS' for College Official Transcript of Records (TOR); 'CERTIFICATE_OF_GRADES' for Certified Copy of Grades (COG) / CCG / Grade Slip; 'PROSPECTUS' for College Curriculum Prospectus / Program Checklist / Study Plan; 'STATEMENT_OF_ACCOUNT' for billing statements / tuition assessments; 'CERTIFICATE_OF_REGISTRATION' for Certificate of Registration (COR) / Certificate of Matriculation (COM) / Class Schedule; 'OTHER' for unrelated or other documents.",
    },
    ...PAGE_CLASSIFICATION_SCHEMA_FIELDS,
    student_name: {
      type: 'string',
      description:
        "Student's full name from the document. Format as 'LAST NAME, FIRST NAME MIDDLE NAME' or 'FIRST NAME LAST NAME'.",
    },
    school_name: {
      type: 'string',
      description:
        'Name of the college, university, or high school issuing the document.',
    },
    course_name: {
      type: 'string',
      description:
        "For College: Degree program (e.g., 'BS Information Technology', 'Bachelor of Science in Accountancy'). For High School / Senior High: The Track & Strand / Specialization (e.g. 'Academic Track - Accountancy, Business and Management (ABM)', 'STEM', 'TVL-ICT', 'HUMSS', 'GAS').",
    },
    track: {
      type: 'string',
      description:
        "For Senior High (Form 138 / SF9): The Track if specified (e.g., 'Academic Track', 'Technical-Vocational-Livelihood (TVL) Track', 'Arts and Design'). Null if not high school.",
    },
    strand: {
      type: 'string',
      description:
        "For Senior High (Form 138 / SF9): The specific Strand name (e.g., 'ABM', 'Accountancy, Business and Management', 'STEM', 'HUMSS', 'GAS', 'ICT'). Null if not high school.",
    },
    grade_level: {
      type: 'string',
      description:
        "Grade or Year level. For Form 138 / Form 9, check the 'Grade' or 'Grade / Section' field (e.g., if 'Grade: 11' or '11 - ABM', extract 'Grade 11' or '11'). For college, extract '1st Year', '2nd Year', etc.",
    },
    section: {
      type: 'string',
      description:
        "Class section identifier. For Form 138 / Form 9, check the 'Section' or 'Grade & Section' field (e.g., '11-ABM', '12-STEM 1', '7-Diamond', 'ABM-A'). Extract the clean section code (e.g., '11-ABM' or 'ABM'), NOT the full school or program name.",
    },
    has_signature: {
      type: 'boolean',
      description:
        'True if a registrar signature, authorized signature line, or official school seal/stamp is visible; otherwise false.',
    },
    general_average: {
      type: 'number',
      description:
        "The overall 'General Average' or 'GWA' printed at the bottom of the document or grade table. Null if unavailable.",
    },
    academic_year: {
      type: 'string',
      description:
        'School year / Academic year (e.g., "2023-2024", "2024-2025", or single 4-digit year "2024" for "Summer 2024"). Remove prefixes like "A.Y.", "AY", "S.Y.", "SY".',
    },
    semester: {
      type: 'string',
      description:
        'Main semester/cycle (e.g., "1st Semester", "2nd Semester", "Summer", "1st Trimester"). Return "Annual" for high school Form 138 unless explicitly separated.',
    },
    term: {
      type: 'string',
      description:
        'Specific sub-term or period within semester if stated (e.g., "1st Term", "2nd Term"). Default to "Full Semester" if not specified.',
    },
    first_sem_average: {
      type: 'number',
      description:
        'General average for First Semester at footer of 1st Semester table.',
    },
    second_sem_average: {
      type: 'number',
      description:
        'General average for Second Semester at footer of 2nd Semester table.',
    },
    grades: {
      type: 'array',
      description:
        'List of all individual academic subjects and their final grades extracted from the document.',
      items: {
        type: 'object',
        properties: {
          subject_code: {
            type: 'string',
            description:
              'Course code or subject identifier (e.g., "COR 1", "APP 1", "ABM 1", "NSTP 1", "GE 2"). If the code and title are printed together in one cell (e.g. "COR 1 Oral Communication"), extract the prefix as subject_code.',
          },
          subject_name: {
            type: 'string',
            description:
              'Descriptive title of the subject (e.g., "Oral Communication", "General Mathematics", "Organization and Management"). REQUIRED for every grade item. NEVER leave blank or null.',
          },
          units: {
            type: 'number',
            description:
              'Credit units. For college documents, extract listed units. For high school Form 138 / SF9, default to 1.0 if not listed.',
          },
          grade: {
            type: 'number',
            description:
              'Final numerical grade earned. For DepEd Form 138 / SF9 / Form 9 report cards, extract the value in the "Final Grade" / "Semestral Final Grade" / "FG" column. Do NOT extract quarter grades (1, 2, 3, 4).',
          },
          semester: {
            type: 'string',
            description:
              '"1st Semester" or "2nd Semester" based on table section.',
          },
        },
        required: ['subject_name', 'grade'],
      },
    },
    grading_legend: {
      type: 'object',
      description:
        'Grading system / evaluation legend printed on the document (often found on the reverse side or footer of Transcript of Records / Grade Report). Null if no legend is found.',
      properties: {
        legend_title: {
          type: 'string',
          description:
            'Header or title of the applicable grading legend (e.g., "GRADING SYSTEM & EQUIVALENT EFFECTIVE 1ST SEMESTER SY 2020-2021 (FOR UNDERGRADUATE)").',
        },
        grading_scale: {
          type: 'string',
          enum: [
            'NUMERIC_5_POINT',
            'NUMERIC_4_POINT',
            'PERCENTAGE_100',
            'OTHER',
          ],
          description:
            '"NUMERIC_4_POINT" if 4.0 is highest and 1.0 or 2.0 is lowest/passing (e.g. UM: 4.00 Excellent/100%, 2.00 Passing/75%, 1.00 Failure/50%); "NUMERIC_5_POINT" if 1.0 is highest and 3.0 is passing, 5.0 is failing (e.g. USEP, UP, ADDU); "PERCENTAGE_100" if 75-100% scale (e.g. DepEd Form 138).',
        },
        highest_grade: {
          type: 'number',
          description:
            'Top/highest numerical mark (e.g., 1.00 for 5-point scale, 4.00 for 4-point scale, 100.00 for percentage).',
        },
        passing_grade: {
          type: 'number',
          description:
            'Minimum passing mark (e.g., 3.00 for 5-point scale, 2.00 for 4-point scale, 75.00 for percentage).',
        },
        failing_grade: {
          type: 'number',
          description:
            'Failing mark (e.g., 5.00 for 5-point scale, 1.00 for 4-point scale, 50.00 for percentage).',
        },
        special_codes: {
          type: 'object',
          description:
            'Key-value pairs of special codes or non-numeric marks listed in the legend (e.g., {"7.1": "LACKING_PAYMENT", "7.2": "LACKING_REQUIREMENTS", "9.0": "DROPPED", "INC": "INCOMPLETE", "PSD": "PASSED"}).',
        },
        notes: {
          type: 'string',
          description:
            'Any notable remarks, percentage equivalents, or policies extracted from the legend.',
        },
      },
    },
  },
  required: ['student_name', 'grades'],
};

export const PROSPECTUS_DATA_SCHEMA = {
  type: 'object',
  properties: {
    detected_document_type: {
      type: 'string',
      enum: [
        'PROSPECTUS',
        'FORM_138',
        'TRANSCRIPT_OF_RECORDS',
        'CERTIFICATE_OF_GRADES',
        'STATEMENT_OF_ACCOUNT',
        'CERTIFICATE_OF_REGISTRATION',
        'RECEIPT',
        'OTHER',
      ],
      description:
        "Classification of the primary document. 'PROSPECTUS' for a college curriculum prospectus, program checklist, evaluation sheet, or multi-year study plan. Classify accurately if a wrong document (e.g. Form 138, TOR, CCG, COR, SOA, Receipt) was uploaded.",
    },
    ...PAGE_CLASSIFICATION_SCHEMA_FIELDS,
    course_name: {
      type: 'string',
      description:
        'Full program or degree name (e.g., "Bachelor of Science in Information Technology", "BS Computer Science").',
    },
    course_code: {
      type: 'string',
      description:
        'Course code or program abbreviation (e.g., "BSIT", "BSCS", "BSIS").',
    },
    curriculum_year: {
      type: 'string',
      description:
        'Effective curriculum school year (e.g., "2023-2024", "2024-2025", "Effective SY 2021-2022").',
    },
    total_units: {
      type: 'number',
      description: 'Total credit units required across all years.',
    },
    subjects: {
      type: 'array',
      description:
        'All curriculum subjects organized across all year levels and semesters.',
      items: {
        type: 'object',
        properties: {
          subject_code: {
            type: 'string',
            description:
              'Course / subject code (e.g., "IT 101", "CCE 102", "GE 2", "NSTP 1").',
          },
          descriptive_title: {
            type: 'string',
            description:
              'Descriptive title of the subject (e.g., "Introduction to Computing").',
          },
          units: {
            type: 'number',
            description:
              'Credit units (e.g. 3.0). If lecture and laboratory are listed separately, sum them.',
          },
          year_level: {
            type: 'number',
            description:
              'Numeric year level (1 for 1st Year, 2 for 2nd Year, 3 for 3rd Year, 4 for 4th Year).',
          },
          semester: {
            type: 'string',
            description:
              'Term/semester ("1st Semester", "2nd Semester", or "Summer").',
          },
          grade: {
            type: 'string',
            description:
              'Grade mark or rating obtained if the subject is completed/taken on this evaluation sheet (e.g. "4.0", "3.5", "3.0", "2.5", "2.0", "1.0", "PSD", "PASSED", "7.1", "9.0", "INC"). Set to null if untaken/no grade.',
          },
          status: {
            type: 'string',
            description:
              'Course completion status on the evaluation sheet (e.g. "PASSED", "CREDITED", "ENROLLED", "FAILED", "UNTAKEN"). If grade is passing (e.g. 2.0-4.0 in UM or 1.0-3.0 in UP/USEP or PSD), set to "PASSED" or "CREDITED".',
          },
          credited_term: {
            type: 'string',
            description:
              'Academic year / semester or term label when this course was taken (e.g., "1st Year - 1st Sem", "2023-2024 1st Sem", or null).',
          },
          prerequisites: {
            type: 'array',
            items: { type: 'string' },
            description:
              'List of prerequisite subject codes (e.g. ["CCE 101"]). Empty array if none.',
          },
        },
        required: [
          'subject_code',
          'descriptive_title',
          'units',
          'year_level',
          'semester',
        ],
      },
    },
  },
  required: ['subjects'],
};
