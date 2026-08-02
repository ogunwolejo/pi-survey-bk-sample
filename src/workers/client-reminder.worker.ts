import { OrderStatus, QuoteStatus } from "@prisma/client";
import { Queue, Worker, type Job } from "bullmq";
import { getBullMQConnection } from "../lib/bullmq-connection";
import { workerLogger as logger } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { sendEmail } from "../services/email.service";
import {
  paymentReminderEmailHtml,
  proposalReminderEmailHtml,
} from "../services/email-templates";

const QUEUE_NAME = "client-reminder-emails";
// Send immediately, then at 24, 48, and 72 hours unless the proposal has
// been signed or the payment/form state has been completed in the meantime.
const REMINDER_DELAYS = [0, 24, 48, 72].map((hours) => hours * 60 * 60 * 1000);

type SourceType = "quote" | "order";
type ReminderType = "proposal" | "payment";

interface ReminderJob {
  type: ReminderType;
  sourceType: SourceType;
  sourceId: string;
  email: string;
  firstName: string;
  sourceNumber: string;
  url: string;
  reminderNumber: number;
}

let queue: Queue<ReminderJob> | null = null;

function getQueue(): Queue<ReminderJob> {
  return queue ??= new Queue<ReminderJob>(QUEUE_NAME, {
    connection: getBullMQConnection(),
  });
}

function jobId(type: ReminderType, sourceType: SourceType, sourceId: string, reminderNumber: number): string {
  return `client-reminder:${type}:${sourceType}:${sourceId}:${reminderNumber}`;
}

export async function scheduleClientReminders(
  job: Omit<ReminderJob, "reminderNumber">,
): Promise<void> {
  await cancelClientReminders(job.type, job.sourceType, job.sourceId);
  await Promise.all(REMINDER_DELAYS.map((delay, index) => getQueue().add("send", {
    ...job,
    reminderNumber: index + 1,
  }, {
    jobId: jobId(job.type, job.sourceType, job.sourceId, index + 1),
    delay,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: true,
    removeOnFail: 100,
  })));
}

export async function cancelClientReminders(
  type: ReminderType,
  sourceType: SourceType,
  sourceId: string,
): Promise<void> {
  await Promise.all(REMINDER_DELAYS.map(async (_, index) => {
    const job = await getQueue().getJob(jobId(type, sourceType, sourceId, index + 1));
    await job?.remove();
  }));
}

async function shouldSend(job: ReminderJob): Promise<boolean> {
  if (job.type === "proposal") {
    if (job.sourceType === "quote") {
      const quote = await prisma.quote.findUnique({
        where: { id: job.sourceId },
        select: { status: true, contractSignatures: { select: { id: true }, take: 1 } },
      });
      return !!quote && quote.status === QuoteStatus.sent && quote.contractSignatures.length === 0;
    }
    const order = await prisma.order.findUnique({
      where: { id: job.sourceId },
      select: { status: true, orderContractSignatures: { select: { id: true }, take: 1 } },
    });
    return !!order && order.status === OrderStatus.pending_contract && order.orderContractSignatures.length === 0;
  }

  if (job.sourceType === "quote") {
    const quote = await prisma.quote.findUnique({
      where: { id: job.sourceId },
      select: { contractSignatures: { select: { id: true }, take: 1 }, payments: { where: { status: "completed" }, select: { id: true }, take: 1 } },
    });
    return !!quote && quote.contractSignatures.length > 0 && quote.payments.length === 0;
  }
  const order = await prisma.order.findUnique({
    where: { id: job.sourceId },
    select: { status: true, payments: { where: { status: "completed" }, select: { id: true }, take: 1 } },
  });
  return !!order && order.status === OrderStatus.pending_payment && order.payments.length === 0;
}

export function startClientReminderWorker(): Worker<ReminderJob> {
  return new Worker<ReminderJob>(QUEUE_NAME, async (job: Job<ReminderJob>) => {
    if (!await shouldSend(job.data)) return;

    const isProposal = job.data.type === "proposal";
    const html = isProposal
      ? proposalReminderEmailHtml({
        clientFirstName: job.data.firstName,
        proposalUrl: job.data.url,
        sourceNumber: job.data.sourceNumber,
        sourceType: job.data.sourceType,
        reminderNumber: job.data.reminderNumber,
      })
      : paymentReminderEmailHtml({
        clientFirstName: job.data.firstName,
        paymentUrl: job.data.url,
        sourceNumber: job.data.sourceNumber,
        sourceType: job.data.sourceType,
        reminderNumber: job.data.reminderNumber,
      });
    const subject = isProposal
      ? job.data.reminderNumber === 1 ? `Your Pi Surveying ${job.data.sourceType} is ready to sign` : `Reminder: please sign your Pi Surveying ${job.data.sourceType}`
      : job.data.reminderNumber === 1 ? `Payment is due for your Pi Surveying ${job.data.sourceType}` : `Reminder: payment is due for your Pi Surveying ${job.data.sourceType}`;

    await sendEmail({ to: job.data.email, subject, html });
    logger.info("Client reminder email sent", {
      type: job.data.type,
      sourceType: job.data.sourceType,
      sourceId: job.data.sourceId,
      reminderNumber: job.data.reminderNumber,
    });
  }, { connection: getBullMQConnection(), concurrency: 5 });
}
