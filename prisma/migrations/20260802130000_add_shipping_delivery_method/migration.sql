ALTER TABLE "shipping_tasks"
  ADD COLUMN "delivery_method" "DeliveryPreference" NOT NULL DEFAULT 'pdf_only';
