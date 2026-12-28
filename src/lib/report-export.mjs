function cleanXml(value) {
  return String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

export function escapeXml(value) {
  return cleanXml(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function escapeHtml(value) {
  return cleanXml(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function protectCsvFormula(value) {
  if (typeof value !== "string") return value;
  return /^[\s]*[=+@\-]/.test(value) ? `'${value}` : value;
}

function csvCell(value) {
  const safe = protectCsvFormula(value);
  const text = safe === null || safe === undefined ? "" : String(safe);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function buildCsv(columns = [], rows = []) {
  const lines = [columns.map(csvCell).join(",")];
  for (const row of rows) lines.push(columns.map((_, index) => csvCell(row[index])).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

function safeSheetName(name, used) {
  const base = String(name || "Sheet")
    .replace(/[\\/?*\[\]:]/g, " ")
    .replace(/^'+|'+$/g, "")
    .trim()
    .slice(0, 31) || "Sheet";
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const ending = ` ${suffix++}`;
    candidate = `${base.slice(0, 31 - ending.length)}${ending}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function spreadsheetCell(value, header = false) {
  const style = header ? ' ss:StyleID="Header"' : "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<Cell${style}><Data ss:Type="Number">${value}</Data></Cell>`;
  }
  if (typeof value === "boolean") {
    return `<Cell${style}><Data ss:Type="Boolean">${value ? 1 : 0}</Data></Cell>`;
  }
  return `<Cell${style}><Data ss:Type="String">${escapeXml(value ?? "")}</Data></Cell>`;
}

/** Excel 2003 SpreadsheetML workbook. Opens in Excel without a third-party runtime dependency. */
export function buildExcelXmlWorkbook(sheets = [], title = "finAI financial report") {
  const usedNames = new Set();
  const worksheets = sheets.map((sheet) => {
    const name = safeSheetName(sheet.name, usedNames);
    const header = `<Row>${(sheet.columns || []).map((column) => spreadsheetCell(column, true)).join("")}</Row>`;
    const rows = (sheet.rows || []).map((row) => `<Row>${(sheet.columns || []).map((_, index) => spreadsheetCell(row[index])).join("")}</Row>`).join("");
    return `<Worksheet ss:Name="${escapeXml(name)}"><Table>${header}${rows}</Table><WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><FreezePanes/><FrozenNoSplit/><SplitHorizontal>1</SplitHorizontal><TopRowBottomPane>1</TopRowBottomPane></WorksheetOptions></Worksheet>`;
  }).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><DocumentProperties xmlns="urn:schemas-microsoft-com:office:office"><Title>${escapeXml(title)}</Title><Author>finAI</Author></DocumentProperties><Styles><Style ss:ID="Header"><Font ss:Bold="1"/><Interior ss:Color="#E9EAF4" ss:Pattern="Solid"/><Alignment ss:Vertical="Center"/></Style></Styles>${worksheets}</Workbook>`;
}

export function buildPrintableReportHtml(title, subtitle, sheets = []) {
  const sections = sheets.map((sheet) => {
    const header = (sheet.columns || []).map((column) => `<th>${escapeHtml(column)}</th>`).join("");
    const rows = (sheet.rows || []).map((row) => `<tr>${(sheet.columns || []).map((_, index) => `<td>${escapeHtml(row[index] ?? "")}</td>`).join("")}</tr>`).join("");
    return `<section><h2>${escapeHtml(sheet.name)}</h2><table><thead><tr>${header}</tr></thead><tbody>${rows || `<tr><td colspan="${Math.max(1, (sheet.columns || []).length)}">No records for this section.</td></tr>`}</tbody></table></section>`;
  }).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>
    :root{color-scheme:light}*{box-sizing:border-box}body{font:13px/1.45 Arial,sans-serif;color:#172033;margin:32px}header{border-bottom:2px solid #29365b;padding-bottom:16px;margin-bottom:24px}h1{font-size:24px;margin:0 0 6px}header p{margin:0;color:#596579}h2{font-size:16px;margin:24px 0 8px;color:#29365b}table{width:100%;border-collapse:collapse;table-layout:auto}th,td{border:1px solid #d9deea;padding:7px 9px;text-align:left;vertical-align:top}th{background:#eef1f7;font-weight:700}tr{break-inside:avoid}section{break-inside:auto}footer{margin-top:28px;padding-top:10px;border-top:1px solid #d9deea;color:#667085;font-size:10px}@media print{body{margin:12mm}header{break-after:avoid}h2{break-after:avoid}table{font-size:10px}th,td{padding:5px 6px}section{break-inside:auto}@page{size:A4 landscape;margin:12mm}}
  </style></head><body><header><h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle)}</p><p>Generated ${escapeHtml(new Date().toLocaleString())}</p></header>${sections}<footer>Generated by finAI. Figures reflect records available in this workspace and the selected reporting period.</footer><script>window.addEventListener('load',function(){setTimeout(function(){window.print()},250)})</script></body></html>`;
}

function columnName(index) {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function worksheetXml(sheet) {
  const rows = [sheet.columns || [], ...(sheet.rows || [])];
  const body = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      if (value === null || value === undefined || value === "") return "";
      const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
      if (typeof value === "boolean") return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
      const text = escapeXml(value);
      return `<c r="${ref}" t="inlineStr"${rowIndex === 0 ? ' s="1"' : ""}><is><t xml:space="preserve">${text}</t></is></c>`;
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData><autoFilter ref="A1:${columnName(Math.max(0, (sheet.columns || []).length - 1))}${Math.max(1, rows.length)}"/></worksheet>`;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const checksum = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    localParts.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, localOffset, true);
    central.set(name, 46);
    centralParts.push(central);
    localOffset += local.length;
    centralSize += central.length;
  }

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  const centralOffset = localOffset;
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, centralOffset, true);
  endView.setUint16(20, 0, true);

  const total = localParts.reduce((sum, part) => sum + part.length, 0)
    + centralParts.reduce((sum, part) => sum + part.length, 0) + end.length;
  const archive = new Uint8Array(total);
  let offset = 0;
  for (const part of localParts) { archive.set(part, offset); offset += part.length; }
  for (const part of centralParts) { archive.set(part, offset); offset += part.length; }
  archive.set(end, offset);
  return archive;
}

/** Creates a dependency-free OOXML .xlsx workbook with multiple worksheets. */
export function buildXlsxWorkbook(sheets = [], title = "finAI financial report") {
  const names = new Set();
  const normalizedSheets = sheets.map((sheet) => ({ ...sheet, name: safeSheetName(sheet.name, names) }));
  const sheetXmlFiles = normalizedSheets.map((sheet, index) => ({
    name: `xl/worksheets/sheet${index + 1}.xml`,
    data: worksheetXml(sheet),
  }));
  const workbookSheets = normalizedSheets.map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("");
  const relationships = normalizedSheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")
    + `<Relationship Id="rId${normalizedSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  const contentTypes = normalizedSheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Aptos"/></font><font><b/><sz val="11"/><name val="Aptos"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE9EAF4"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="1" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>`;
  const entries = [
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${contentTypes}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXml(title)}</dc:title><dc:creator>finAI</dc:creator></cp:coreProperties>` },
    { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>` },
    { name: "xl/styles.xml", data: styles },
    ...sheetXmlFiles,
  ];
  return zipStored(entries);
}
