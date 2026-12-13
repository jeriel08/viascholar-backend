-- Store reusable grantor e-signature on employee profile and snapshot issuing grantor details on contracts
ALTER TABLE "employees"
  ADD COLUMN IF NOT EXISTS "signature_url" VARCHAR(255);

ALTER TABLE "contracts"
  ADD COLUMN IF NOT EXISTS "issued_by_user_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "grantor_name" VARCHAR(150),
  ADD COLUMN IF NOT EXISTS "grantor_signature_url" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "grantor_signed_at" TIMESTAMP(3);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'contracts_issued_by_user_id_fkey'
  ) THEN
    ALTER TABLE "contracts"
      ADD CONSTRAINT "contracts_issued_by_user_id_fkey"
      FOREIGN KEY ("issued_by_user_id") REFERENCES "users"("user_id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
