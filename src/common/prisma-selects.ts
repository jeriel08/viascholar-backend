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
