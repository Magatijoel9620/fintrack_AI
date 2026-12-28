'use server';

import { getAI } from '@/ai/genkit';
import { z } from 'genkit';
import { verifyFirebaseIdToken } from '@/lib/verify-firebase-id-token';
import { enforceAiRateLimit, isValidImageDataUri } from '@/lib/ai-security';

const Input = z.object({
  idToken: z.string().min(100).max(6000),
  invoiceDataUri: z.string().refine(isValidImageDataUri, 'Use a JPEG, PNG or WebP image up to 5 MB.'),
});
const Output = z.object({
  supplier: z.string().max(160),
  invoiceNumber: z.string().max(80),
  date: z.string().max(10).refine((value) => value === '' || /^\d{4}-\d{2}-\d{2}$/.test(value), 'Date must be YYYY-MM-DD.'),
  items: z.array(z.object({
    name: z.string().max(160),
    quantity: z.number().finite().min(0).max(1_000_000_000),
    unitCost: z.number().finite().min(0).max(1_000_000_000_000),
    sku: z.string().max(80),
  })).max(100),
  subtotal: z.number().finite().min(0).max(1_000_000_000_000),
  tax: z.number().finite().min(0).max(1_000_000_000_000),
  total: z.number().finite().min(0).max(1_000_000_000_000),
});

const InvoiceImageSchema = z.object({ invoiceDataUri: z.string().refine(isValidImageDataUri, 'Invalid invoice image.') });
type InvoiceImageInput = z.infer<typeof InvoiceImageSchema>;
type InvoiceScanOutput = z.infer<typeof Output>;

let invoiceFlow: ((input: InvoiceImageInput) => Promise<InvoiceScanOutput>) | undefined;

function getInvoiceFlow() {
  if (invoiceFlow) return invoiceFlow;

  const ai = getAI();
  const prompt = ai.definePrompt({
    name: 'invoiceScannerPrompt',
    input: { schema: InvoiceImageSchema },
    output: { schema: Output },
    prompt: `Extract structured data from this supplier invoice image. Return empty strings or zero values when a field is not visible. Date must be YYYY-MM-DD.
Invoice: {{media url=invoiceDataUri}}`,
  });

  invoiceFlow = ai.defineFlow({
    name: 'automaticInvoiceScanningFlow',
    inputSchema: InvoiceImageSchema,
    outputSchema: Output,
  }, async (input: InvoiceImageInput) => {
    const { output } = await prompt(input);
    if (!output) throw new Error('The AI provider could not extract invoice details.');
    return output;
  });

  return invoiceFlow;
}

export async function scanInvoice(input: z.infer<typeof Input>): Promise<InvoiceScanOutput> {
  const parsed = Input.safeParse(input);
  if (!parsed.success) throw new Error('Choose a smaller invoice image and try again.');
  const uid = await verifyFirebaseIdToken(parsed.data.idToken);
  await enforceAiRateLimit(uid, 'invoice-scan', 5);
  return getInvoiceFlow()({ invoiceDataUri: parsed.data.invoiceDataUri });
}
