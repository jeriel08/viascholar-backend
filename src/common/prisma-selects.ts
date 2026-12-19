import type { Prisma } from '../generated/prisma/client.js';

export const SAFE_USER_SELECT = {
  user_id: true,
  email: true,
  role: true,
  is_active: true,
  is_email_verified: true,
  email_verified_at: true,
  two_factor_enabled: true,
  two_factor_method: true,
  email_notifs: true,
  sms_notifs: true,
  forum_digest: true,
  public_profile: true,
  password_changed_at: true,
  last_login_at: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.UserSelect;

export const DISBURSEMENT_DOCUMENT_SELECT = {
  document_id: true,
  file_url: true,
  file_name: true,
  file_size: true,
  file_type: true,
  status: true,
} satisfies Prisma.ScholarDocumentSelect;

export const DISBURSEMENT_OR_QUEUE_SELECT = {
  ...DISBURSEMENT_DOCUMENT_SELECT,
  extracted_data: true,
} satisfies Prisma.ScholarDocumentSelect;

export const DISBURSEMENT_ENROLLMENT_SELECT = {
  enrollment_id: true,
  academic_year: true,
  semester: true,
  year_level: true,
  total_units: true,
  total_assessment: true,
  cor_document: { select: DISBURSEMENT_DOCUMENT_SELECT },
  soa_document: { select: DISBURSEMENT_DOCUMENT_SELECT },
} satisfies Prisma.TermEnrollmentSelect;
