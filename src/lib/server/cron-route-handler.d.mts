export function createCronHandler(options: {
  jobName: string;
  failureCode: string;
  logLabel: string;
  runJob: () => Promise<object>;
}): (request: Request) => Promise<Response>;
