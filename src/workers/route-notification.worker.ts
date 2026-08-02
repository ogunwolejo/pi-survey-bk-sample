import { Worker, Queue } from "bullmq";
import { prisma } from "../lib/prisma";
import { workerLogger as logger } from "../lib/logger";
import { getBullMQConnection } from "../lib/bullmq-connection";
import { routeReminderNotificationHtml } from "../services/email-templates";
import { sendEmail } from "../services/email.service";

export const ROUTE_NOTIFICATION_QUEUE = "route-crew-notifications";

export interface RouteNotificationPayload {
  routeId: string;
  crewName: string;
  routeDate: string;
  jobs: Array<{ jobNumber: string; address: string }>;
  estimatedDriveTime: number | null;
  recipientEmails: string[];
}

let _queue: Queue | null = null;

export function getRouteNotificationQueue(): Queue {
  if (!_queue) {
    _queue = new Queue(ROUTE_NOTIFICATION_QUEUE, { connection: getBullMQConnection() });
  }
  return _queue;
}

export function startRouteNotificationWorker(): Worker {
  const worker = new Worker<RouteNotificationPayload>(
    ROUTE_NOTIFICATION_QUEUE,
    async (job) => {
      const p = job.data;

      if (p.recipientEmails.length === 0) {
        logger.info("No recipients for route notification", { routeId: p.routeId });
        return;
      }

      const html = routeReminderNotificationHtml({
        crewName: p.crewName,
        routeDate: p.routeDate,
        jobs: p.jobs,
        estimatedDriveTime: p.estimatedDriveTime,
      });

      await sendEmail({
        to: p.recipientEmails,
        subject: `Route Reminder — ${p.routeDate}`,
        html,
      });

      logger.info("Route reminder email sent", {
        routeId: p.routeId,
        recipientCount: p.recipientEmails.length,
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 3,
    }
  );

  worker.on("completed", (job) => {
    logger.info(`Route notification job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    logger.error(`Route notification job ${job?.id} failed`, { error: err });
  });

  return worker;
}
