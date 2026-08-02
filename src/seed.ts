/**
 * Explicit reference-data seed, invoked only by the local `prisma db seed`
 * command (via tsx). Application startup never imports or runs this module.
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { seedLog } from "./lib/deploy-logger";

function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;

  const { DB_HOST, DB_PORT, DB_USERNAME, DB_PASSWORD, DB_NAME } = process.env;
  if (DB_HOST && DB_PORT && DB_USERNAME && DB_PASSWORD && DB_NAME) {
    return `postgresql://${DB_USERNAME}:${encodeURIComponent(DB_PASSWORD)}@${DB_HOST}:${DB_PORT}/${DB_NAME}`;
  }

  throw new Error("DATABASE_URL or DB_HOST/DB_PORT/DB_USERNAME/DB_PASSWORD/DB_NAME must be set");
}

export async function runSeed(): Promise<void> {
  const adapter = new PrismaPg({ connectionString: getDatabaseUrl() });
  const prisma = new PrismaClient({ adapter });

  try {
    // US Federal holidays 2026
    const holidays = [
      { date: new Date("2026-01-01"), name: "New Year's Day", recurring: true },
      { date: new Date("2026-01-19"), name: "Martin Luther King Jr. Day", recurring: false },
      { date: new Date("2026-02-16"), name: "Presidents' Day", recurring: false },
      { date: new Date("2026-05-25"), name: "Memorial Day", recurring: false },
      { date: new Date("2026-07-04"), name: "Independence Day", recurring: true },
      { date: new Date("2026-09-07"), name: "Labor Day", recurring: false },
      { date: new Date("2026-11-11"), name: "Veterans Day", recurring: true },
      { date: new Date("2026-11-26"), name: "Thanksgiving Day", recurring: false },
      { date: new Date("2026-12-25"), name: "Christmas Day", recurring: true },
    ];

    for (const h of holidays) {
      await prisma.holiday.upsert({
        where: { date: h.date },
        create: h,
        update: { name: h.name, recurring: h.recurring },
      });
    }
    seedLog(`Upserted ${holidays.length} holidays`);

    // System settings
    const settings = [
      { key: "base_survey_price", value: 495, description: "Default survey base price ($)" },
      {
        key: "county_pricing",
        value: {
          cook: 595, dupage: 595, lake: 595,
          will: 495, kane: 495, mchenry: 495, kendall: 495,
          dekalb: 495, kankakee: 495, iroquois: 495, lasalle: 495, grundy: 495,
        },
        description: "Base survey price by county ($)",
      },
      { key: "rush_fee", value: 100, description: "Rush order surcharge ($)" },
      { key: "quote_expiry_days", value: 30, description: "Days until a quote expires" },
      {
        key: "company_return_address",
        value: {
          line1: "Pi Surveying",
          line2: "123 Main St",
          city: "Austin",
          state: "TX",
          zip: "78701",
        },
        description: "Company address for return labels",
      },
      {
        key: "label_dimensions",
        value: { width: 4, height: 6, unit: "in" },
        description: "Shipping label dimensions",
      },
      { key: "auto_create_companies", value: true, description: "Auto-create company records from email domains" },
    ];

    for (const s of settings) {
      await prisma.systemSetting.upsert({
        where: { key: s.key },
        create: { key: s.key, value: s.value, description: s.description },
        update: { value: s.value, description: s.description },
      });
    }
    seedLog(`Upserted ${settings.length} system settings`);

    seedLog("Staff accounts are created through the passwordless account setup flow.");
  } finally {
    await prisma.$disconnect();
  }
}
