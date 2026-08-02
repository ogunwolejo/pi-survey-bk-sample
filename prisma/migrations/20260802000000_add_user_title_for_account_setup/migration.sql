-- A staff member's display title is configured during account setup.  It is
-- intentionally separate from the system role used for authorization.
ALTER TABLE "users" ADD COLUMN "title" TEXT;
ALTER TABLE "invitations" ADD COLUMN "title" TEXT;
