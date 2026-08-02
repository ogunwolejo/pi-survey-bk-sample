import { Queue, Worker, type Job } from "bullmq";
import { getBullMQConnection } from "../lib/bullmq-connection";
import { workerLogger as logger } from "../lib/logger";
import { sendEmail } from "../services/email.service";
import { prisma } from "../lib/prisma";
import {
  orderFormReminder1Html,
  orderFormReminder2Html,
  orderFormReminder3Html,
  orderFormReminder4Html,
  quoteFormReminderHtml,
} from "../services/email-templates";

const QUEUE = "form-abandonment-emails";
type FormType = "order" | "quote";
interface ReminderJob { formType: FormType; draftId: string; email: string; firstName: string; resumeUrl: string; reminderNumber: number; }
let queue: Queue<ReminderJob> | null = null;
export function getFormAbandonmentQueue() { return queue ??= new Queue<ReminderJob>(QUEUE, { connection: getBullMQConnection() }); }
const delays = [0, 24, 48, 72].map((hours) => hours * 60 * 60 * 1000);

export async function scheduleFormAbandonmentReminders(job: Omit<ReminderJob, "reminderNumber">): Promise<void> {
  await Promise.all(delays.map((delay, index) => getFormAbandonmentQueue().add("send", { ...job, reminderNumber: index + 1 }, {
    jobId: `form-abandonment:${job.formType}:${job.draftId}:${index + 1}`,
    delay,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: true,
    removeOnFail: 100,
  })));
}

export async function cancelFormAbandonmentReminders(formType: FormType, draftId: string): Promise<void> {
  await Promise.all(delays.map(async (_, index) => {
    const job = await getFormAbandonmentQueue().getJob(`form-abandonment:${formType}:${draftId}:${index + 1}`);
    await job?.remove();
  }));
}

export function startFormAbandonmentWorker(): Worker<ReminderJob> {
  return new Worker<ReminderJob>(QUEUE, async (job: Job<ReminderJob>) => {
    if (job.data.formType === "quote") {
      const quote = await prisma.quote.findUnique({ where: { id: job.data.draftId }, select: { status: true, quoteNumber: true } });
      if (!quote || quote.status !== "draft") return;
      await sendEmail({
        to: job.data.email,
        subject: job.data.reminderNumber === 1
          ? "You're almost there — finish your survey quote request"
          : "Reminder: complete your Pi Surveying quote request",
        html: quoteFormReminderHtml({
          clientFirstName: job.data.firstName || "there",
          formResumeUrl: job.data.resumeUrl,
          quoteNumber: quote.quoteNumber,
          reminderNumber: job.data.reminderNumber,
        }),
      });
      return;
    }

    const order = await prisma.order.findUnique({
      where: { id: job.data.draftId },
      select: { status: true, orderNumber: true },
    });
    if (!order || order.status !== "draft") return;
    const template = [orderFormReminder1Html, orderFormReminder2Html, orderFormReminder3Html, orderFormReminder4Html][job.data.reminderNumber - 1]!;
    await sendEmail({
      to: job.data.email,
      subject: job.data.reminderNumber === 1
        ? "You're almost there — finish your survey order"
        : "Reminder: complete your Pi Surveying order",
      html: template({
        clientFirstName: job.data.firstName || "there",
        formResumeUrl: job.data.resumeUrl,
        orderNumber: order.orderNumber,
      }),
    });
  }, { connection: getBullMQConnection(), concurrency: 5 });
}
