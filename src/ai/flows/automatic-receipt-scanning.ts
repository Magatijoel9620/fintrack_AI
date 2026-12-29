'use server';

/**
 * Server action for extracting expense details from a receipt image.
 * Genkit is initialised only when the action runs, not when this module loads.
 */

import { getAI } from '@/ai/genkit';
import { z } from 'genkit';
import { verifyFirebaseIdToken } from '@/lib/verify-firebase-id-token';
import { enforceAiRateLimit, isValidImageDataUri } from '@/lib/ai-security';
import { friendlyAppError } from '@/lib/app-errors.mjs';

const ScanReceiptInputSchema = z.object({
  idToken: z.string().min(100).max(6000),
  receiptDataUri: z.string().refine(isValidImageDataUri, 'Use a JPEG, PNG or WebP image up to 5 MB.').describe(
    "A receipt photo as a base64 data URI including its MIME type, for example 'data:image/jpeg;base64,...'.",
  ),
});
export type ScanReceiptInput = z.infer<typeof ScanReceiptInputSchema>;

const ScanReceiptOutputSchema = z.object({
  amount: z.number().finite().min(0).max(1_000_000_000_000).describe('The total amount on the receipt.'),
  date: z.string().max(10).refine((value) => value === '' || /^\d{4}-\d{2}-\d{2}$/.test(value), 'Date must be YYYY-MM-DD.'),
  category: z.string().max(80).describe('The category of the expense.'),
  merchant: z.string().max(160).describe('The name of the merchant.'),
});
export type ScanReceiptOutput = z.infer<typeof ScanReceiptOutputSchema>;

const ReceiptImageSchema = z.object({ receiptDataUri: z.string().refine(isValidImageDataUri, 'Invalid receipt image.') });
type ReceiptImageInput = z.infer<typeof ReceiptImageSchema>;

let receiptFlow: ((input: ReceiptImageInput) => Promise<ScanReceiptOutput>) | undefined;

function getScanReceiptFlow() {
  if (receiptFlow) return receiptFlow;

  const ai = getAI();
  const receiptPrompt = ai.definePrompt({
    name: 'receiptPrompt',
    input: { schema: ReceiptImageSchema },
    output: { schema: ScanReceiptOutputSchema },
    prompt: `You are an AI assistant specialized in extracting information from receipts.
Given a receipt image, extract the total amount, date (YYYY-MM-DD), category, and merchant name.
Return only the structured fields. Use zero or an empty string when a value is not visible.
Receipt Image: {{media url=receiptDataUri}}`,
  });

  receiptFlow = ai.defineFlow({
    name: 'scanReceiptFlow',
    inputSchema: ReceiptImageSchema,
    outputSchema: ScanReceiptOutputSchema,
  }, async (input: ReceiptImageInput) => {
    const { output } = await receiptPrompt(input);
    if (!output) throw new Error('The AI provider could not extract receipt details.');
    return output;
  });

  return receiptFlow;
}

export type ScanReceiptResult =
  | { ok: true; data: ScanReceiptOutput }
  | { ok: false; error: string };

export async function scanReceipt(input: ScanReceiptInput): Promise<ScanReceiptResult> {
  const parsed = ScanReceiptInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Choose a smaller receipt image and try again.' };

  try {
    const uid = await verifyFirebaseIdToken(parsed.data.idToken);
    await enforceAiRateLimit(uid, 'receipt-scan', 5);
    const data = await getScanReceiptFlow()({ receiptDataUri: parsed.data.receiptDataUri });
    return { ok: true, data };
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : 'unclassified';
    // Return a safe, categorized message from the Server Action. In production,
    // Next.js intentionally redacts arbitrary thrown Server Action details.
    console.warn('Receipt AI action failed', { code });
    return {
      ok: false,
      error: friendlyAppError(error, 'FinAI could not read this receipt. Check the AI service and try again or enter the expense manually.'),
    };
  }
}
