-- Add explicit unattended-run opt-in flag to SavedLogin (default false)
ALTER TABLE "saved_logins" ADD COLUMN IF NOT EXISTS "allowUnattended" BOOLEAN NOT NULL DEFAULT false;
