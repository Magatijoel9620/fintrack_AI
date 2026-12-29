import { isAuthorizedCronRequest } from "./cron-auth.mjs";
import { safeCronErrorDetails } from "./cron-diagnostics.mjs";

export function createCronHandler({ jobName, failureCode, logLabel, runJob }) {
  return async function POST(request) {
    if (!isAuthorizedCronRequest(request, process.env.CRON_SECRET)) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }

    try {
      const result = await runJob();
      return Response.json({ ok: true, job: jobName, ...result });
    } catch (error) {
      console.error(`${logLabel} cron failed`, safeCronErrorDetails(error));
      return Response.json({ ok: false, error: failureCode }, { status: 500 });
    }
  };
}
