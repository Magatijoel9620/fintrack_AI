export const MAX_NOTIFICATION_DELIVERY_ATTEMPTS: number;
export function notificationRetryDelayMs(attemptNumber: number): number;
export function isRetryableDeliveryHttpStatus(status: number): boolean;
export function escapeEmailHtml(value: unknown): string;
export function buildNotificationEmail(input: { title: string; message: string; actionUrl?: string; businessName?: string }): { subject: string; text: string; html: string };
export function notificationEmailIdempotencyKey(businessId: string, notificationId: string): string;
export function nextNotificationRetryAt(attemptNumber: number, nowMs?: number): number;
export function deliveryStatusIsTerminal(status: unknown): boolean;

export function resolveDeliveryChannelStatus(channel: string, currentState: Record<string, unknown> | null | undefined, proposedStatus: string): string;
export function canRetryNotificationDeliveryChannel(state: Record<string, unknown> | null | undefined, preferenceEnabled?: boolean): boolean;
