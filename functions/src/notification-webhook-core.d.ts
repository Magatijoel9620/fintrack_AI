export function verifyResendWebhookSignature(input: {
  id: string;
  timestamp: string;
  signature: string;
  rawBody: string;
  secret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): boolean;
export function mapResendDeliveryEvent(eventType: string): "sent" | "delivered" | "delayed" | "bounced" | "complained" | "failed" | "suppressed" | null;
