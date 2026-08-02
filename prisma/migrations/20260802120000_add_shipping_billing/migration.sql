ALTER TABLE "shipping_tasks"
  ADD COLUMN "shipping_fee" DECIMAL(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN "late_fee" DECIMAL(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN "payment_required" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "payment_requested_at" TIMESTAMP(3),
  ADD COLUMN "ready_at" TIMESTAMP(3),
  ADD COLUMN "late_fee_applied_at" TIMESTAMP(3);
