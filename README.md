# Pi Surveying Backend

Backend service for the Pi Surveying platform.

## Environment Variables

Copy `.env.example` to `.env` and fill in the values. The table below covers variables that require extra setup steps.

### Notification Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `VAPID_PUBLIC_KEY` | Optional | Public VAPID key for browser push notifications. |
| `VAPID_PRIVATE_KEY` | Optional | Private VAPID key — keep secret, never expose to clients. |
| `VAPID_SUBJECT` | Optional | Contact URI sent with push requests (e.g. `mailto:noreply@pisurveying.com`). |
| `QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN` | Optional | Token used to verify QuickBooks webhook signatures. Leave blank to skip signature verification (not recommended in production). |

### Generating VAPID Keys

VAPID keys are needed to send browser push notifications. Generate them once per environment:

```bash
cd backend
npx web-push generate-vapid-keys
```

Copy the output into `.env`:

```env
VAPID_PUBLIC_KEY="BNcR..."    # long base64 string
VAPID_PRIVATE_KEY="aB9x..."   # keep this secret
VAPID_SUBJECT="mailto:noreply@pisurveying.com"
```

> **Note:** Generate separate key pairs for each environment (local, staging, production). Never reuse production keys in local or staging.

### QuickBooks Webhook Verifier Token

This token allows the backend to verify that incoming webhook calls genuinely originate from QuickBooks, preventing spoofed requests from creating fake orders.

1. Log in to the [QuickBooks Developer Dashboard](https://developer.intuit.com)
2. Open your app → **Webhooks**
3. Copy the **Verifier Token** shown on that page
4. Paste it into `.env`:

```env
QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN="your-verifier-token"
```

If this variable is left blank, webhook signature verification is skipped and a warning is logged. This is acceptable for local development but should be set in staging and production.

---

## Initial account setup

No employee accounts or passwords are seeded. After deploying the migration, open
`/create-account` in the portal to create the first Super Admin and any initial
staff accounts. The form collects a full name, email address, display title, and
system role for each person, then sends each person a magic sign-in link.

The initial setup endpoint closes permanently as soon as the first account is
created. Use the authenticated invitation flow for future staff members.

`npx prisma db seed` is an explicit command only; application startup never runs
the seed script. It seeds non-user reference data such as holidays and settings.
