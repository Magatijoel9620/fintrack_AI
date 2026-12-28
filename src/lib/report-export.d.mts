export type ExportSheet = { name: string; columns: string[]; rows: Array<Array<string | number | boolean | null | undefined>> };
export function escapeXml(value: unknown): string;
export function escapeHtml(value: unknown): string;
export function buildCsv(columns?: string[], rows?: Array<Array<string | number | boolean | null | undefined>>): string;
export function buildExcelXmlWorkbook(sheets?: ExportSheet[], title?: string): string;
export function buildPrintableReportHtml(title: string, subtitle: string, sheets?: ExportSheet[]): string;
export function buildXlsxWorkbook(sheets?: ExportSheet[], title?: string): Uint8Array;
