-- Country is free text so addresses outside the original county list are supported.
-- Existing county-based records were all created for the United States.
ALTER TABLE "quotes" RENAME COLUMN "property_county" TO "property_country";
ALTER TABLE "orders" RENAME COLUMN "property_county" TO "property_country";
ALTER TABLE "jobs" RENAME COLUMN "property_county" TO "property_country";

ALTER TABLE "quotes"
  ALTER COLUMN "property_country" TYPE TEXT
  USING CASE WHEN "property_country" IS NULL THEN NULL ELSE 'United States' END;
ALTER TABLE "orders"
  ALTER COLUMN "property_country" TYPE TEXT
  USING CASE WHEN "property_country" IS NULL THEN NULL ELSE 'United States' END;
ALTER TABLE "jobs"
  ALTER COLUMN "property_country" TYPE TEXT
  USING CASE WHEN "property_country" IS NULL THEN NULL ELSE 'United States' END;

ALTER INDEX IF EXISTS "quotes_property_county_idx" RENAME TO "quotes_property_country_idx";
DROP TYPE IF EXISTS "County";
