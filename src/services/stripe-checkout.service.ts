import Stripe from "stripe";
import { envStore } from "../env-store";
import { paymentLogger as logger } from "../lib/logger";

export interface CheckoutLineItem {
  description: string;
  amount: number;
}

export interface CreateCheckoutParams {
  customerEmail: string;
  customerName: string;
  lineItems: CheckoutLineItem[];
  paymentMethod: "credit_card" | "ach";
  referenceNumber: string;
  metadata: Record<string, string>;
}

let stripe: Stripe | null = null;

function getStripe(): Stripe {
  if (!envStore.STRIPE_SECRET_KEY) {
    throw new Error("STRIPE_SECRET_KEY is required to create a payment checkout session");
  }
  return stripe ??= new Stripe(envStore.STRIPE_SECRET_KEY);
}

export async function createPaymentCheckout(params: CreateCheckoutParams): Promise<{
  id: string;
  url: string;
}> {
  const totalCents = Math.round(
    params.lineItems.reduce((total, item) => total + item.amount, 0) * 100,
  );
  if (totalCents <= 0) throw new Error("Payment amount must be greater than zero");

  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    customer_email: params.customerEmail,
    payment_method_types: params.paymentMethod === "ach" ? ["us_bank_account"] : ["card"],
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: totalCents,
        product_data: { name: `Pi Surveying payment — ${params.referenceNumber}` },
      },
    }],
    metadata: { ...params.metadata, referenceNumber: params.referenceNumber },
    // Checkout uses Stripe's PaymentIntent API underneath. Persist the same
    // metadata on that intent so payment webhooks remain provider-native.
    payment_intent_data: {
      metadata: { ...params.metadata, referenceNumber: params.referenceNumber },
    },
    success_url: `${envStore.FRONTEND_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${envStore.FRONTEND_URL}/payment/cancelled`,
  });

  if (!session.url) throw new Error("Stripe did not return a checkout URL");
  logger.info("Stripe checkout session created", {
    sessionId: session.id,
    referenceNumber: params.referenceNumber,
  });
  return { id: session.id, url: session.url };
}

export async function getCheckoutUrl(sessionId: string): Promise<string> {
  const session = await getStripe().checkout.sessions.retrieve(sessionId);
  if (!session.url) throw new Error("Stripe checkout session has no URL");
  return session.url;
}
