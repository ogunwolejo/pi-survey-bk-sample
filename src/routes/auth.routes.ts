import { Router } from "express";
import { z } from "zod";
import { Prisma, UserRole } from "@prisma/client";
import { requireAuth } from "../middleware/auth.middleware";
import { validateBody } from "../middleware/validate.middleware";
import { authRateLimit } from "../middleware/rate-limit.middleware";
import { sendSuccess, sendNoContent, sendError } from "../lib/response";
import { AppError, AuthorizationError, ConflictError, ValidationError } from "../lib/errors";
import * as authService from "../services/auth.service";
import * as verificationService from "../services/verification.service";
import { sendMagicLinkEmail, sendOtpEmail } from "../services/email.service";
import { envStore } from "../env-store";
import { authLogger as logger } from "../lib/logger";
import { prisma } from "../lib/prisma";

const router = Router();

// ─── Schemas ──────────────────────────────────────────────────────────────────

const signinSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  password: z.string().min(1),
  platform: z.enum(["web", "mobile"]),
});

const requestMagicLinkSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  platform: z.enum(["web", "mobile"]).default("web"),
});

const checkEmailSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  platform: z.enum(["web", "mobile"]).default("web"),
});

const requestOtpSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  platform: z.enum(["web", "mobile"]).default("web"),
});

const verifyOtpSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  code: z.string().length(6).regex(/^\d{6}$/),
  platform: z.enum(["web", "mobile"]).default("web"),
});

const resendSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  method: z.enum(["magic_link", "otp"]),
  platform: z.enum(["web", "mobile"]).default("web"),
});

const setupVerifySchema = z.object({
  method: z.enum(["magic_link", "otp"]),
});

const setupSchema = z.object({
  password: z.string().min(8).optional(),
  confirmPassword: z.string().min(1).optional(),
  notificationPreferences: z.record(z.unknown()).optional(),
});

const staffMemberSchema = z.object({
  name: z.string().trim().min(1).max(255),
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  role: z.nativeEnum(UserRole).refine((role) => role !== UserRole.super_admin, {
    message: "Staff members cannot be assigned the super admin role during setup",
  }),
  title: z.string().trim().min(1).max(255),
  platform_access: z.enum(["web", "mobile", "both"]).default("both"),
  team: z.enum(["residential", "public", "both"]).default("both"),
});

const bootstrapSchema = z.object({
  super_admin: z.object({
    name: z.string().trim().min(1).max(255),
    email: z.string().email().transform((v) => v.toLowerCase().trim()),
    title: z.string().trim().min(1).max(255).default("Super Admin"),
  }),
  staff: z.array(staffMemberSchema).max(50).default([]),
}).superRefine(({ super_admin, staff }, ctx) => {
  if (envStore.BOOTSTRAP_MODE === "testing") return;
  const emails = [super_admin.email, ...staff.map((member) => member.email)];
  if (new Set(emails).size !== emails.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Each account must use a different email address" });
  }
});

/**
 * Sign-in is deliberately an explicit account check: the client must not offer
 * a verification method for an email that cannot sign in on that platform.
 */
function assertCanSignIn(
  user: Awaited<ReturnType<typeof authService.findUserByEmail>>,
  platform: "web" | "mobile",
) {
  if (!user) {
    throw new AppError("ACCOUNT_NOT_FOUND", "No account exists for this email address.", 404);
  }
  if (!user.isActive) {
    throw new AppError("ACCOUNT_INACTIVE", "This account is inactive. Contact an administrator for access.", 403);
  }
  if (user.platformAccess !== "both" && user.platformAccess !== platform) {
    throw new AppError(
      "PLATFORM_ACCESS_DENIED",
      platform === "web"
        ? "This account is configured for mobile access only. Please use the Pi Surveying mobile app."
        : "This account is not configured for mobile access.",
      403,
    );
  }
  return user;
}

// ─── POST /auth/bootstrap ───────────────────────────────────────────────────
// The first account is created through this endpoint. Once any user exists it
// is permanently closed, so it cannot be used as a public registration route.
router.post("/bootstrap", authRateLimit, validateBody(bootstrapSchema), async (req, res) => {
  try {
    const { super_admin, staff } = req.body as z.infer<typeof bootstrapSchema>;

    const users = await prisma.$transaction(async (tx) => {
      const submittedEmails = [...new Set([super_admin.email, ...staff.map((member) => member.email)])];
      const existingUsers = await tx.user.findMany({
        where: { email: { in: submittedEmails } },
        select: { email: true },
      });
      if (existingUsers.length > 0) {
        throw new ConflictError(
          `An account already exists for: ${existingUsers.map((user) => user.email).join(", ")}`,
        );
      }

      const userCount = await tx.user.count();
      if (userCount > 0) {
        throw new ConflictError("Initial account setup has already been completed");
      }

      const superAdmin = await tx.user.create({
        data: {
          name: super_admin.name,
          email: super_admin.email,
          title: super_admin.title,
          role: UserRole.super_admin,
          platformAccess: "both",
          team: "both",
          isActive: true,
        },
      });

      const usersByEmail = new Map([[superAdmin.email, superAdmin]]);
      const staffUsers = await Promise.all(staff.map(async (member) => {
        // User.email is intentionally unique. In testing mode, repeating an
        // email means the same login represents those bootstrap entries; the
        // super-admin role remains the highest effective permission.
        const existing = usersByEmail.get(member.email);
        if (existing && envStore.BOOTSTRAP_MODE === "testing") return existing;

        const staffUser = await tx.user.create({
          data: {
            name: member.name,
            email: member.email,
            title: member.title,
            role: member.role,
            platformAccess: member.platform_access,
            team: member.team,
            isActive: true,
          },
        });
        usersByEmail.set(member.email, staffUser);
        return staffUser;
      }));

      return [...new Map([superAdmin, ...staffUsers].map((user) => [user.id, user])).values()];
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    await Promise.all(users.map(async (user) => {
      const { token } = await verificationService.createMagicLink({
        email: user.email,
        userId: user.id,
        method: "magic_link",
        purpose: "signin",
      });
      const magicLinkUrl = `${envStore.FRONTEND_URL}/magic-link/${token}`;
      await sendMagicLinkEmail(user.email, magicLinkUrl, "signin").catch((error) => {
        logger.error("Failed to send initial magic link", { email: user.email, error: String(error) });
      });
    }));

    logger.info("Initial passwordless accounts created", {
      superAdminId: users[0]!.id,
      staffCount: staff.length,
    });
    sendSuccess(res, {
      message: "Accounts created. Each person has been sent a magic sign-in link.",
      staffCount: staff.length,
    }, 201);
  } catch (err) {
    sendError(res, err);
  }
});

// ─── POST /auth/check-email ─────────────────────────────────────────────────
// Called before the UI displays a verification method. This is intentionally
// not enumeration-safe because the product requires a clear unknown-email error.
router.post(
  "/check-email",
  authRateLimit,
  validateBody(checkEmailSchema),
  async (req, res) => {
    try {
      const { email, platform } = req.body as z.infer<typeof checkEmailSchema>;
      const user = assertCanSignIn(await authService.findUserByEmail(email), platform);
      sendSuccess(res, { email: user.email, exists: true });
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── POST /auth/signin (Mobile Only) ─────────────────────────────────────────

router.post(
  "/signin",
  authRateLimit,
  validateBody(signinSchema),
  async (req, res) => {
    try {
      const { email, password, platform } = req.body as z.infer<typeof signinSchema>;

      if (platform === "web") {
        sendError(res, new AppError("WEB_SIGNIN_DISABLED", "Password sign-in is not available on web. Please use magic link or OTP.", 403));
        return;
      }

      const result = await authService.signIn(email, password, platform);
      logger.info("[Auth] Mobile sign-in", { email });
      sendSuccess(res, result);
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── POST /auth/signout ──────────────────────────────────────────────────────

router.post("/signout", requireAuth, async (req, res) => {
  try {
    const token = req.headers.authorization!.slice(7);
    await authService.signOut(req.user!.userId, token);
    logger.info("User signed out", { userId: req.user!.userId });
    sendNoContent(res);
  } catch (err) {
    sendError(res, err);
  }
});

// ─── POST /auth/magic-link ───────────────────────────────────────────────────

router.post(
  "/magic-link",
  authRateLimit,
  validateBody(requestMagicLinkSchema),
  async (req, res) => {
    try {
      const { email, platform } = req.body as z.infer<typeof requestMagicLinkSchema>;

      const user = assertCanSignIn(await authService.findUserByEmail(email), platform);
      const { token } = await verificationService.createMagicLink({
        email,
        userId: user.id,
        method: "magic_link",
        purpose: "signin",
      });

      const magicLinkUrl = `${envStore.FRONTEND_URL}/magic-link/${token}`;

      await sendMagicLinkEmail(email, magicLinkUrl, "signin").catch((err) => {
        logger.error("[Auth] Failed to send magic link email", { error: String(err), email });
      });

      logger.info("Magic link sign-in request processed", { email });
      sendSuccess(res, {
        message: "A sign-in link has been sent to your email.",
        expiresInSeconds: 900,
      });
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── GET /auth/magic-link/verify/:token ──────────────────────────────────────

router.get("/magic-link/verify/:token", async (req, res) => {
  try {
    const result = await verificationService.verifyMagicLink({
      token: req.params["token"]!,
    });

    if (result.purpose === "invitation" && result.invitationToken) {
      const setupResult = await authService.completeInvitationSetup(
        result.invitationToken,
        result.email,
      );
      sendSuccess(res, setupResult);
      return;
    }

    const session = await authService.createSessionForUser(result.email, "web");
    logger.info("Magic link verified, session created", { email: result.email });
    sendSuccess(res, session);
  } catch (err) {
    sendError(res, err);
  }
});

// ─── POST /auth/otp ──────────────────────────────────────────────────────────

router.post(
  "/otp",
  authRateLimit,
  validateBody(requestOtpSchema),
  async (req, res) => {
    try {
      const { email, platform } = req.body as z.infer<typeof requestOtpSchema>;

      const user = assertCanSignIn(await authService.findUserByEmail(email), platform);
      await verificationService.createOtp({
        email,
        userId: user.id,
        method: "otp",
        purpose: "signin",
      });

      const code = await verificationService.getOtpCode(email);
      if (code) {
        await sendOtpEmail(email, code, "signin").catch((err) => {
          logger.error("[Auth] Failed to send OTP email", { error: String(err), email });
        });
      }

      logger.info("OTP sign-in request processed", { email, existingUser: true });
      sendSuccess(res, {
        message: "A verification code has been sent to your email.",
        expiresInSeconds: 600,
      });
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── POST /auth/otp/verify ───────────────────────────────────────────────────

router.post(
  "/otp/verify",
  validateBody(verifyOtpSchema),
  async (req, res) => {
    try {
      const { email, code, platform } = req.body as z.infer<typeof verifyOtpSchema>;

      const result = await verificationService.verifyOtp({ email, code });

      if (result.purpose === "invitation" && result.invitationToken) {
        const setupResult = await authService.completeInvitationSetup(
          result.invitationToken,
          result.email,
        );
        sendSuccess(res, setupResult);
        return;
      }

      const session = await authService.createSessionForUser(result.email, platform);
      logger.info("OTP verified, session created", { email: result.email, platform });
      sendSuccess(res, session);
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── POST /auth/resend ───────────────────────────────────────────────────────

router.post(
  "/resend",
  authRateLimit,
  validateBody(resendSchema),
  async (req, res) => {
    try {
      const { email, method, platform } = req.body as z.infer<typeof resendSchema>;

      const cooldown = await verificationService.checkCooldown(email);
      if (cooldown > 0) {
        sendError(res, new AppError("COOLDOWN_ACTIVE", `Please wait ${cooldown} seconds before requesting again.`, 429));
        return;
      }

      const user = assertCanSignIn(await authService.findUserByEmail(email), platform);

      if (method === "magic_link") {
        const { token } = await verificationService.createMagicLink({
          email,
          userId: user.id,
          method: "magic_link",
          purpose: "signin",
        });
        const magicLinkUrl = `${envStore.FRONTEND_URL}/magic-link/${token}`;
        await sendMagicLinkEmail(email, magicLinkUrl, "signin").catch((err) => {
          logger.error("[Auth] Failed to resend magic link", { error: String(err), email });
        });
      } else {
        await verificationService.createOtp({
          email,
          userId: user.id,
          method: "otp",
          purpose: "signin",
        });
        const code = await verificationService.getOtpCode(email);
        if (code) {
          await sendOtpEmail(email, code, "signin").catch((err) => {
            logger.error("[Auth] Failed to resend OTP", { error: String(err), email });
          });
        }
      }

      const expiresInSeconds = method === "magic_link" ? 900 : 600;

      sendSuccess(res, {
        message: "A new verification has been sent to your email.",
        expiresInSeconds,
        cooldownSeconds: 60,
      });
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── GET /auth/setup/:token ──────────────────────────────────────────────────

router.get("/setup/:token", async (req, res) => {
  try {
    const result = await authService.validateInvitation(req.params["token"]!);
    sendSuccess(res, result);
  } catch (err) {
    sendError(res, err);
  }
});

// ─── POST /auth/setup/:token/verify ─────────────────────────────────────────

router.post(
  "/setup/:token/verify",
  authRateLimit,
  validateBody(setupVerifySchema),
  async (req, res) => {
    try {
      const invitation = await authService.validateInvitation(req.params["token"]!);
      const invitationEmail = (invitation as { email: string }).email;
      const { method } = req.body as z.infer<typeof setupVerifySchema>;

      if (method === "magic_link") {
        const { token: magicToken } = await verificationService.createMagicLink({
          email: invitationEmail,
          userId: null,
          method: "magic_link",
          purpose: "invitation",
          invitationToken: req.params["token"]!,
        });
        const magicLinkUrl = `${envStore.FRONTEND_URL}/magic-link/${magicToken}`;
        await sendMagicLinkEmail(invitationEmail, magicLinkUrl, "invitation").catch((err) => {
          logger.error("[Auth] Failed to send invitation magic link", { error: String(err), email: invitationEmail });
        });
      } else {
        await verificationService.createOtp({
          email: invitationEmail,
          userId: null,
          method: "otp",
          purpose: "invitation",
          invitationToken: req.params["token"]!,
        });
        const code = await verificationService.getOtpCode(invitationEmail);
        if (code) {
          await sendOtpEmail(invitationEmail, code, "invitation").catch((err) => {
            logger.error("[Auth] Failed to send invitation OTP", { error: String(err), email: invitationEmail });
          });
        }
      }

      sendSuccess(res, {
        message: "Verification sent to your email.",
        method,
        expiresInSeconds: method === "magic_link" ? 900 : 600,
      });
    } catch (err) {
      sendError(res, err);
    }
  },
);

// ─── POST /auth/setup/:token — Complete account setup ────────────────────────
// Password is required when platformAccess is "mobile" or "both",
// optional when platformAccess is "web" (user can sign in via magic link/OTP).

router.post("/setup/:token", validateBody(setupSchema), async (req, res) => {
  try {
    const { password, confirmPassword, notificationPreferences } =
      req.body as z.infer<typeof setupSchema>;

    const invitation = await authService.validateInvitation(req.params["token"]!);
    const platformAccess = (invitation as { platformAccess: string }).platformAccess;
    const needsPassword = platformAccess === "mobile" || platformAccess === "both";

    if (needsPassword && !password) {
      return sendError(res, new ValidationError(
        "Password is required for mobile app access"
      ));
    }

    if (password) {
      const result = await authService.completeSetup(
        req.params["token"]!,
        password,
        confirmPassword ?? "",
        notificationPreferences,
      );
      logger.info("Account setup completed with password", { platformAccess });
      res.status(201).json({ data: result });
    } else {
      const result = await authService.completeInvitationSetup(
        req.params["token"]!,
        (invitation as { email: string }).email,
      );
      logger.info("Account setup completed without password", { platformAccess });
      res.status(201).json({ data: result });
    }
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
