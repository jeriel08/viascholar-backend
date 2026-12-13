-- Allow multiple meetings per application (e.g., Coordinator screening + Grantor final interview)
DROP INDEX IF EXISTS "meetings_application_id_key";
CREATE INDEX IF NOT EXISTS "meetings_application_id_idx" ON "meetings"("application_id");
