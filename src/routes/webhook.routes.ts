import crypto from "crypto";
import { Router, Request, Response } from "express";
import Stripe from "stripe";
import type { Server } from "socket.io";
import { InvoiceStatus, OrderStatus, QuoteStatus, type PaymentTerms, type Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { webhookLogger as logger } from "../lib/logger";
import { withTransaction } from "../lib/transaction";
import { getNextSequence } from "../lib/sequential-number";
import { emitDashboardEvent, emitPaymentEvent } from "../lib/socket-emitter";
import { ROOM_PREFIXES } from "../lib/socket-rooms";
import { envStore } from "../env-store";
import { notifyOfficeManagersOrderCreated, notifyResearchLeader } from "../services/notification.service";
import { cancelClientReminders } from "../workers/client-reminder.worker";
import { tryTransitionToResearchQueued } from "../services/payment-gate.service";

// ---------------------------------------------------------------------------
// Normalized Stripe payment payload used by the Checkout webhook handler.
// ---------------------------------------------------------------------------
interface StripePaymentEvent {
  eventType: string;
  payload?: {
    Payment?: {
      Id?: string;
      TotalAmt?: number;
      PaymentMethod?: string;
      TransactionNum?: string;
      LinkedTxns?: Array<{ TxnId?: string; TxnType?: string }>;
    };
  };
}

interface SendGridEvent {
  event: string;
  email?: string;
  timestamp?: number;
  sg_message_id?: string;
  custom_args?: Record<string, string>;
}

export function createWebhookRouter(io: Server): Router {
  const router = Router();

  // -------------------------------------------------------------------------
// POST /stripe → Stripe Checkout / PaymentIntent payment handler
  // -------------------------------------------------------------------------
  router.post("/stripe", async (req: Request, res: Response) => {
    try {
      const signature = req.headers["stripe-signature"] as string | undefined;
      if (!signature || !envStore.STRIPE_WEBHOOK_SECRET) {
        res.status(400).json({ error: "Stripe signature verification is not configured" });
        return;
      }
      const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
      if (!rawBody) {
        res.status(400).json({ error: "Missing raw Stripe webhook body" });
        return;
      }
      const stripe = new Stripe(envStore.STRIPE_SECRET_KEY);
      const event = stripe.webhooks.constructEvent(rawBody, signature, envStore.STRIPE_WEBHOOK_SECRET);
      const session = event.data.object as Stripe.Checkout.Session;
      const payment = {
        Id: session.payment_intent?.toString() ?? session.id,
        TotalAmt: (session.amount_total ?? 0) / 100,
        PaymentMethod: session.payment_method_types?.[0] === "us_bank_account" ? "ach" : "credit_card",
        TransactionNum: session.payment_intent?.toString() ?? session.id,
        LinkedTxns: [{ TxnId: session.id, TxnType: "Invoice" }],
      };

      if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
        await handleStripePaymentCompleted({ eventType: "payment.completed", payload: { Payment: payment } }, io);
      } else if (event.type === "checkout.session.async_payment_failed") {
        await handleStripePaymentFailed({ eventType: "payment.failed", payload: { Payment: payment } });
      } else {
        logger.info("[Stripe Webhook] Unhandled event", { type: event.type });
      }
      res.status(200).json({ received: true });
    } catch (err) {
      logger.error("[Stripe Webhook] Processing error", {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(400).json({ error: "Invalid Stripe webhook" });
    }
  });

  // -------------------------------------------------------------------------
  // POST /sendgrid → SendGrid delivery event handler
  // -------------------------------------------------------------------------
  router.post("/sendgrid", async (req: Request, res: Response) => {
    res.status(200).json({ received: true });

    try {
      const signature = req.headers["x-twilio-email-event-webhook-signature"] as string | undefined;
      logger.info("[SG Webhook] Received", { signature: signature ?? "(none)" });

      const events: SendGridEvent[] = Array.isArray(req.body)
        ? (req.body as SendGridEvent[])
        : [req.body as SendGridEvent];

      for (const event of events) {
        if (event.event === "delivered") {
          await handleSGDelivered(event);
        } else if (event.event === "bounce" || event.event === "bounced") {
          logger.warn("[SG Webhook] Email bounced", { email: event.email });
        } else {
          logger.info("[SG Webhook] Unhandled event", { event: event.event });
        }
      }
    } catch (err) {
      logger.error("[SG Webhook] Processing error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

// ---------------------------------------------------------------------------
// Handler: Stripe payment.completed
// ---------------------------------------------------------------------------
async function handleStripePaymentCompleted(event: StripePaymentEvent, io: Server): Promise<void> {
  const payment = event.payload?.Payment;
  if (!payment) {
    logger.warn("[Stripe Webhook] payment.completed missing payment payload");
    return;
  }

  const transactionId = payment.TransactionNum ?? payment.Id;
  const checkoutSessionId = payment.LinkedTxns?.find((t) => t.TxnType === "Invoice")?.TxnId;

  if (!checkoutSessionId) {
    logger.warn("[Stripe Webhook] payment.completed: no linked Checkout Session found");
    return;
  }

  if (transactionId) {
    const existingPayment = await prisma.payment.findFirst({
      where: { transactionId },
    });
    if (existingPayment) {
      logger.info("[Stripe Webhook] Duplicate payment, skipping", { transactionId });
      return;
    }
  }

  const invoice = await prisma.invoice.findFirst({
    where: { quickbooksInvoiceId: checkoutSessionId },
    include: {
      invoiceLineItems: true,
    },
  });

  if (!invoice) {
    // Internal Stripe collection links are not backed by an invoice. Match the
    // Checkout Session ID recorded when the pending payment was created.
    const pendingStripePayment = await prisma.payment.findFirst({
      where: { transactionId: checkoutSessionId, status: "pending", paymentSource: "stripe" },
    });
    if (pendingStripePayment?.orderId) {
      await prisma.$transaction(async (tx) => {
        const order = await tx.order.findUniqueOrThrow({
          where: { id: pendingStripePayment.orderId! },
          select: { amountPaid: true, balanceRemaining: true },
        });
        const appliedAmount = Number(pendingStripePayment.baseAmount ?? pendingStripePayment.amount);
        const amountPaid = Math.round((Number(order.amountPaid) + appliedAmount) * 100) / 100;
        const balanceRemaining = Math.max(0, Math.round((Number(order.balanceRemaining) - appliedAmount) * 100) / 100);
        await tx.payment.update({
          where: { id: pendingStripePayment.id },
          data: { status: "completed", completedAt: new Date(), paymentDate: new Date(), transactionId },
        });
        await tx.order.update({ where: { id: pendingStripePayment.orderId! }, data: { amountPaid, balanceRemaining } });
      });
      await advanceOrderOnPayment(pendingStripePayment.orderId, io);
      return;
    }
    logger.warn("[Stripe Webhook] Invoice not found for Checkout Session", { checkoutSessionId });
    return;
  }

  const amount = payment.TotalAmt ?? 0;
  const feeBreakdown = extractFeeBreakdown(invoice.invoiceLineItems, amount);

  if (invoice.quoteId) {
    await handleQuotePayment(invoice, feeBreakdown, transactionId, io);
  } else {
    await handleStandardPayment(invoice, amount, transactionId, io);
  }

  logger.info("[Stripe Webhook] Payment recorded", {
    invoiceId: invoice.id,
    amount,
    transactionId,
    quoteLinked: !!invoice.quoteId,
  });
}

// ---------------------------------------------------------------------------
// Standard payment (existing order-based invoices)
// ---------------------------------------------------------------------------
async function handleStandardPayment(
  invoice: { id: string; invoiceNumber: string; orderId: string | null; amountPaid: { toNumber: () => number }; balanceDue: { toNumber: () => number } },
  amount: number,
  transactionId: string | undefined,
  io: Server,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const pendingPayment = invoice.orderId
      ? await tx.payment.findFirst({
          where: { orderId: invoice.orderId, status: "pending", paymentSource: "stripe" },
          orderBy: { createdAt: "desc" },
        })
      : null;

    if (pendingPayment) {
      await tx.payment.update({
        where: { id: pendingPayment.id },
        data: {
          status: "completed",
          completedAt: new Date(),
          transactionId: transactionId ?? null,
          invoiceId: invoice.id,
          amount,
          paymentDate: new Date(),
        },
      });

      if (invoice.orderId) {
        const order = await tx.order.findUnique({
          where: { id: invoice.orderId },
          select: { price: true, amountPaid: true, balanceRemaining: true },
        });
        if (order) {
          const price = Number(order.price ?? 0);
          const newAmountPaid = Number(order.amountPaid) + amount;
          const newBalance = Math.max(0, Math.round((price - newAmountPaid) * 100) / 100);
          await tx.order.update({
            where: { id: invoice.orderId },
            data: { amountPaid: Math.round(newAmountPaid * 100) / 100, balanceRemaining: newBalance },
          });
        }
      }
    } else {
      const paymentNumber = await getNextSequence("PAY");
      await tx.payment.create({
        data: {
          paymentNumber,
          invoiceId: invoice.id,
          orderId: invoice.orderId,
          paymentDate: new Date(),
          amount,
          paymentMethod: "other",
          transactionId: transactionId ?? null,
          paymentSource: "stripe",
          completedAt: new Date(),
          notes: `Stripe payment — Invoice ${invoice.invoiceNumber}`,
        },
      });
    }

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: InvoiceStatus.paid,
        amountPaid: invoice.amountPaid.toNumber() + amount,
        balanceDue: Math.max(0, invoice.balanceDue.toNumber() - amount),
      },
    });
  });

  if (invoice.orderId) {
    const rooms = [ROOM_PREFIXES.ORDER(invoice.orderId)];
    emitPaymentEvent("payment:status_changed", rooms, {
      orderId: invoice.orderId,
      status: "completed",
      completedAt: new Date().toISOString(),
    });
  }

  io.emit("invoice:payment_received", {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    orderId: invoice.orderId,
    amount,
    transactionId,
  });

  io.emit("payment:received", {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    orderId: invoice.orderId,
    amount,
    transactionId,
  });

  if (invoice.orderId) {
    await advanceOrderOnPayment(invoice.orderId, io);
  }
}

async function advanceOrderOnPayment(
  orderId: string,
  io: Server,
): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { client: true },
  });

  if (!order) {
    logger.warn("[Stripe Webhook] Order not found for payment advancement", { orderId });
    return;
  }

  if (order.status !== OrderStatus.pending_payment) {
    logger.info("[Stripe Webhook] Order not in pending_payment, skipping advancement", {
      orderId,
      currentStatus: order.status,
    });
    return;
  }

  await cancelClientReminders("payment", "order", order.id);

  const transitioned = await tryTransitionToResearchQueued(orderId, null, "Stripe Webhook", io);

  if (transitioned) {
    logger.info("[Stripe Webhook] Order advanced to research_queued after payment", {
      orderId,
      orderNumber: order.orderNumber,
    });
  } else {
    logger.info("[Stripe Webhook] Payment recorded but conditions not fully met for research_queued transition", {
      orderId,
      orderNumber: order.orderNumber,
    });
  }
}

// ---------------------------------------------------------------------------
// Quote-linked payment: creates Order from Quote on first payment
// ---------------------------------------------------------------------------
interface InvoiceWithQuote {
  id: string;
  invoiceNumber: string;
  quoteId: string | null;
  orderId: string | null;
  clientId: string;
  totalAmount: { toNumber: () => number };
  amountPaid: { toNumber: () => number };
  balanceDue: { toNumber: () => number };
}

async function handleQuotePayment(
  invoice: InvoiceWithQuote,
  feeBreakdown: FeeBreakdown,
  transactionId: string | undefined,
  io: Server,
): Promise<void> {
  const result = await withTransaction(async (tx) => {
    const quote = await tx.quote.findUnique({
      where: { id: invoice.quoteId! },
      include: { client: true },
    });

    if (!quote) {
      logger.error("[Stripe Webhook] Quote not found for invoice", {
        invoiceId: invoice.id,
        quoteId: invoice.quoteId,
      });
      return null;
    }

    const paymentMethod = feeBreakdown.processingFee > 0 ? "credit_card" as const : "ach" as const;
    const quotePrice = Number(quote.price);
    const paymentType = resolvePaymentType(feeBreakdown, quotePrice);

    const today = new Date();

    let order = await tx.order.findFirst({
      where: { quoteId: quote.id },
    });

    if (!order) {
      const orderNumber = await getNextSequence("ORDER");
      order = await tx.order.create({
        data: {
          orderNumber,
          quoteId: quote.id,
          clientId: quote.clientId,
          billingClientId: quote.billingClientId,
          status: OrderStatus.new,
          orderType: "standard",
          propertyAddressLine1: quote.propertyAddressLine1,
          propertyAddressLine2: quote.propertyAddressLine2,
          propertyCity: quote.propertyCity,
          propertyState: quote.propertyState,
          propertyZip: quote.propertyZip,
          propertyCountry: quote.propertyCountry,
          propertyType: quote.propertyType,
          pin: quote.pin,
          additionalPins: quote.additionalPins,
          surveyType: quote.surveyType!,
          price: quotePrice,
          paymentTerms: (quote.paymentTerms ?? "pre_pay") as PaymentTerms,
          closingDate: quote.closingDate,
          onsiteContactFirstName: quote.onsiteContactFirstName,
          onsiteContactLastName: quote.onsiteContactLastName,
          onsiteContactPhone: quote.onsiteContactPhone,
          lockedGates: quote.lockedGates,
          deliveryPreference: quote.deliveryPreference,
          legalDescription: quote.legalDescription,
          source: "quote_acceptance",
          priority: quote.priority,
          team: quote.team,
          referralSource: quote.referralSource,
          internalNotes: quote.internalNotes,
          dropDeadDate: today,
          internalClosingDate: today,
          dueDate: today,
          isRush: quote.rushFeeApplied,
          rushFeeWaived: quote.rushFeeWaived,
          rushFeeWaivedReason: quote.rushFeeWaivedReason,
        },
      });
    }

    const existingFullPayment = await tx.payment.findFirst({
      where: { orderId: order.id, paymentType: "full" },
    });
    if (existingFullPayment) {
      logger.warn("Full payment already exists for order, skipping duplicate", { orderId: order.id });
      return null;
    }

    const quotePaymentNumber = await getNextSequence("PAY");
    await tx.payment.create({
      data: {
        paymentNumber: quotePaymentNumber,
        invoiceId: invoice.id,
        quoteId: quote.id,
        orderId: order.id,
        paymentDate: today,
        amount: feeBreakdown.totalAmount,
        baseAmount: feeBreakdown.baseAmount,
        taxAmount: feeBreakdown.taxAmount,
        processingFee: feeBreakdown.processingFee,
        paymentMethod,
        paymentType,
        completedAt: today,
        transactionId: transactionId ?? null,
        paymentSource: "stripe",
        notes: `Stripe payment for proposal ${quote.quoteNumber}`,
      },
    });

    // The checkout total includes any card processing fee. Only the service
    // amount reduces the order balance and is reported as the client payment.
    const amountPaid = Math.min(
      quotePrice,
      Math.round((Number(order.amountPaid) + feeBreakdown.baseAmount) * 100) / 100,
    );
    const balanceRemaining = Math.max(0, Math.round((quotePrice - amountPaid) * 100) / 100);
    order = await tx.order.update({
      where: { id: order.id },
      data: { amountPaid, balanceRemaining },
    });

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        orderId: order.id,
        status: InvoiceStatus.paid,
        amountPaid: invoice.amountPaid.toNumber() + feeBreakdown.totalAmount,
        balanceDue: Math.max(0, invoice.balanceDue.toNumber() - feeBreakdown.totalAmount),
      },
    });

    await tx.quote.update({
      where: { id: quote.id },
      data: { status: QuoteStatus.accepted },
    });

    await tx.quoteToken.updateMany({
      where: { quoteId: quote.id, tokenType: "proposal" },
      data: { usedAt: today },
    });

    return { order, quote };
  }, "Serializable");

  if (!result) return;

  emitDashboardEvent(io, "dashboard:quotes", "quote:updated", {
    quoteId: result.quote.id,
    status: QuoteStatus.accepted,
  });
  emitDashboardEvent(io, "dashboard:orders", "order:created", {
    orderId: result.order.id,
    orderNumber: result.order.orderNumber,
    status: OrderStatus.new,
  });
  // Quote payments create the order in this handler, so emit the same payment
  // event as the standard-order path. Public pages can immediately replace the
  // waiting state when the customer returns from Stripe.
  io.emit("invoice:payment_received", {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    orderId: result.order.id,
    amount: feeBreakdown.baseAmount,
    transactionId,
  });
  io.emit("payment:received", {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    orderId: result.order.id,
    amount: feeBreakdown.baseAmount,
    transactionId,
  });

  // Fire-and-forget — notify Holly across all channels
  void notifyOfficeManagersOrderCreated(result.order, result.quote, io).catch((err) =>
    logger.error("[Stripe Webhook] notifyOfficeManagersOrderCreated failed", {
      error: err instanceof Error ? err.message : String(err),
      orderId: result.order.id,
    })
  );

  await cancelClientReminders("payment", "quote", result.quote.id);

  const paymentAudit = await prisma.entityAuditLog.create({
    data: {
      entityType: "quote",
      entityId: result.quote.id,
      entityNumber: result.quote.quoteNumber,
      action: "updated",
      userName: "Stripe Webhook",
      changedAt: new Date(),
      changes: {
        amount: feeBreakdown.totalAmount,
        baseAmount: feeBreakdown.baseAmount,
        processingFee: feeBreakdown.processingFee,
        transactionId,
      } as Prisma.InputJsonValue,
      changeSummary: `Payment of $${feeBreakdown.baseAmount.toFixed(2)} received via Stripe`,
      source: "system",
    },
    include: { user: { select: { id: true, name: true } } },
  }).catch((err) => {
    logger.warn("Audit log for payment received failed", { err });
    return null;
  });

  if (paymentAudit) {
    io?.to(ROOM_PREFIXES.QUOTE(result.quote.id)).emit("quote:history:new", paymentAudit);
  }

  const orderAudit = await prisma.entityAuditLog.create({
    data: {
      entityType: "quote",
      entityId: result.quote.id,
      entityNumber: result.quote.quoteNumber,
      action: "created",
      userName: "Stripe Webhook",
      changedAt: new Date(),
      changes: {
        orderId: result.order.id,
        orderNumber: result.order.orderNumber,
      } as Prisma.InputJsonValue,
      changeSummary: `Order ${result.order.orderNumber} created from quote after payment`,
      source: "system",
    },
    include: { user: { select: { id: true, name: true } } },
  }).catch((err) => {
    logger.warn("Audit log for order creation failed", { err });
    return null;
  });

  if (orderAudit) {
    io?.to(ROOM_PREFIXES.QUOTE(result.quote.id)).emit("quote:history:new", orderAudit);
  }
}

// ---------------------------------------------------------------------------
// Resolve payment type from breakdown and quote price
// ---------------------------------------------------------------------------
function resolvePaymentType(
  breakdown: FeeBreakdown,
  quotePrice: number,
): "full" | "deposit" {
  if (breakdown.hasDiscount) return "full";
  return breakdown.baseAmount >= quotePrice ? "full" : "deposit";
}

// ---------------------------------------------------------------------------
// Fee breakdown extraction from invoice line items
// ---------------------------------------------------------------------------
interface FeeBreakdown {
  baseAmount: number;
  taxAmount: number;
  processingFee: number;
  discountAmount: number;
  hasDiscount: boolean;
  totalAmount: number;
}

function extractFeeBreakdown(
  lineItems: { description: string; amount: { toNumber: () => number } }[],
  totalAmount: number,
): FeeBreakdown {
  let processingFee = 0;
  let serviceAmount = 0;
  let discountAmount = 0;

  for (const item of lineItems) {
    const amt = item.amount.toNumber();
    if (/processing fee/i.test(item.description)) {
      processingFee += amt;
    } else if (/discount/i.test(item.description)) {
      discountAmount += Math.abs(amt);
    } else {
      serviceAmount += amt;
    }
  }

  const baseAmount = lineItems.length === 0
    ? totalAmount
    : serviceAmount - discountAmount;

  return {
    baseAmount,
    taxAmount: 0,
    processingFee,
    discountAmount,
    hasDiscount: discountAmount > 0,
    totalAmount,
  };
}

// ---------------------------------------------------------------------------
// Handler: Stripe payment.failed
// ---------------------------------------------------------------------------
async function handleStripePaymentFailed(event: StripePaymentEvent): Promise<void> {
  const payment = event.payload?.Payment;
  if (!payment) {
    logger.warn("[Stripe Webhook] payment.failed missing payment payload");
    return;
  }

  const qbInvoiceId = payment.LinkedTxns?.find((t) => t.TxnType === "Invoice")?.TxnId;
  if (!qbInvoiceId) {
    logger.warn("[Stripe Webhook] payment.failed: no linked Checkout Session found");
    return;
  }

  const invoice = await prisma.invoice.findFirst({
    where: { quickbooksInvoiceId: qbInvoiceId },
  });
  if (!invoice) {
    logger.warn("[Stripe Webhook] Invoice not found for failed payment", { qbInvoiceId });
    return;
  }

  const pendingPayment = invoice.orderId
    ? await prisma.payment.findFirst({
        where: { orderId: invoice.orderId, status: "pending", paymentSource: "stripe" },
        orderBy: { createdAt: "desc" },
      })
    : null;

  if (pendingPayment) {
    await prisma.payment.update({
      where: { id: pendingPayment.id },
      data: {
        status: "failed",
        failedAt: new Date(),
        failureReason: payment.TransactionNum ?? "Payment failed via Stripe",
      },
    });
    logger.info("[Stripe Webhook] Pending payment marked as failed", {
      paymentId: pendingPayment.id,
      invoiceId: invoice.id,
    });
  } else {
    logger.warn("[Stripe Webhook] No pending payment found to mark as failed", {
      invoiceId: invoice.id,
      orderId: invoice.orderId,
    });
  }
}

// ---------------------------------------------------------------------------
// Handler: Stripe payment.refunded
// ---------------------------------------------------------------------------
async function handleStripePaymentRefunded(event: StripePaymentEvent): Promise<void> {
  const payment = event.payload?.Payment;
  if (!payment) {
    logger.warn("[Stripe Webhook] payment.refunded missing payment payload");
    return;
  }

  const qbInvoiceId = payment.LinkedTxns?.find((t) => t.TxnType === "Invoice")?.TxnId;
  if (!qbInvoiceId) {
    logger.warn("[Stripe Webhook] payment.refunded: no linked Checkout Session found");
    return;
  }

  const invoice = await prisma.invoice.findFirst({
    where: { quickbooksInvoiceId: qbInvoiceId },
    include: { client: { select: { id: true } } },
  });

  if (!invoice) {
    logger.warn("[Stripe Webhook] Invoice not found for refund", { qbInvoiceId });
    return;
  }

  const systemAdmin = await prisma.user.findFirst({
    where: { role: "super_admin", isActive: true },
    select: { id: true },
  });

  if (!systemAdmin) {
    logger.error("[Stripe Webhook] No super_admin found to record credit approver", { invoiceId: invoice.id });
    return;
  }

  const refundAmount = payment.TotalAmt ?? 0;

  await prisma.$transaction(async (tx) => {
    await tx.credit.create({
      data: {
        clientId: invoice.client.id,
        invoiceId: invoice.id,
        amount: refundAmount,
        reason: `Stripe refund — Checkout Session ID: ${qbInvoiceId}`,
        approvedBy: systemAdmin.id,
        approvedAt: new Date(),
      },
    });

    await tx.invoice.update({
      where: { id: invoice.id },
      data: { status: InvoiceStatus.refunded },
    });
  });

  logger.info("[Stripe Webhook] Refund credit recorded", { invoiceId: invoice.id, refundAmount });
}

// ---------------------------------------------------------------------------
// Handler: SendGrid delivered
// ---------------------------------------------------------------------------
async function handleSGDelivered(event: SendGridEvent): Promise<void> {
  const orderId = event.custom_args?.["order_id"];

  if (!orderId) {
    logger.info("[SG Webhook] delivered event missing order_id custom_arg", {
      email: event.email,
      sg_message_id: event.sg_message_id,
    });
    return;
  }

  const tracking = await prisma.deliveryTracking.findFirst({
    where: { orderId },
  });

  if (!tracking) {
    logger.warn("[SG Webhook] No delivery tracking for order", { orderId });
    return;
  }

  const deliveredAt = event.timestamp ? new Date(event.timestamp * 1000) : new Date();

  await prisma.deliveryTracking.update({
    where: { id: tracking.id },
    data: { emailSentAt: deliveredAt },
  });

  const checklist = await prisma.deliveryChecklist.findUnique({
    where: { orderId },
    include: {
      items: {
        where: { stepKey: "email_sent" },
        select: { id: true, isConfirmed: true },
      },
    },
  });

  if (checklist) {
    const emailSentItem = checklist.items[0];
    if (emailSentItem && !emailSentItem.isConfirmed) {
      await prisma.deliveryChecklistItem.update({
        where: { id: emailSentItem.id },
        data: { isConfirmed: true, confirmedAt: deliveredAt },
      });
      logger.info("[SG Webhook] Auto-confirmed email_sent checklist item", { orderId });
    }
  }

  logger.info("[SG Webhook] Email delivered, tracking updated", { orderId, deliveredAt });
}
