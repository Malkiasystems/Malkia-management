import { PDFDocument, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";
import { type LedgerLine, money } from "./documents.ts";

export type StatementLine = LedgerLine & {
  description: string | null;
  due_date: string | null;
  is_open: boolean;
  remaining_amount: number;
};

export type StatementCustomer = {
  company: string | null;
  name: string;
  customer_number: string;
  contact_person: string | null;
  address: string | null;
  whatsapp: string;
  balance: number;
  credit_limit: number;
  payment_terms: string | null;
  credit_days: number;
};

export type StatementCompany = {
  company_name: string;
  tagline: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  tin: string | null;
  logo_url: string | null;
  logo_position: string;
  logo_height_px: number;
  bank_name: string | null;
  bank_account_number: string | null;
  bank_account_name: string | null;
  bank_branch: string | null;
  mpesa_till_number: string | null;
  mpesa_business_number: string | null;
  statement_footer_note: string | null;
};

export type StatementVoucher = {
  ref: string;
  payment_method: string | null;
  notes: string | null;
};
export type StatementLogo = { bytes: Uint8Array; kind: "png" | "jpg" };

const debitTypes = ["invoice", "debit_note"];
const creditTypes = ["receipt", "credit_note"];
const agingLabels = ["CURRENT", "1-30 D", "31-60 D", "61-90 D", "90+ D"];
const agingColors = ["#22c55e", "#e5a300", "#fb923c", "#f87171", "#dc2626"];
const agingBorders = ["#b5ebc9", "#ffe18e", "#fcd6b5", "#fcc4c4", "#f4b7b7"];
const methodLabels: Record<string, string> = {
  cash: "Cash",
  mpesa: "M-Pesa",
  mixx: "Mixx by Yas",
  airtel: "Airtel Money",
  rtgs: "Bank Transfer",
  cheque: "Cheque",
  deposit: "Cash Deposit",
  pos: "POS",
};
const daysBetween = (a: string, b: string) =>
  Math.floor((Date.parse(a) - Date.parse(b)) / 86_400_000);
const formatAmount = (value: number) => "TZS " + money(value);

export async function statementPdf(
  customer: StatementCustomer,
  company: StatementCompany,
  date: string,
  entries: StatementLine[],
  vouchers: StatementVoucher[],
  logo?: StatementLogo,
) {
  const defaultStart = new Date(Date.parse(date) - 90 * 86_400_000)
    .toISOString().slice(0, 10);
  const from = entries[0]?.posting_date < defaultStart
    ? entries[0].posting_date
    : defaultStart;
  const byRef = new Map(vouchers.map((voucher) => [voucher.ref, voucher]));
  const aging = [0, 0, 0, 0, 0];
  let closingBalance = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  for (const entry of entries) {
    const amount = Number(entry.amount);
    closingBalance += amount;
    if (debitTypes.includes(entry.document_type)) {
      totalDebit += amount;
      if (entry.is_open && Number(entry.remaining_amount) > 0) {
        const days = entry.due_date ? daysBetween(date, entry.due_date) : 0;
        const bucket = Math.min(4, Math.ceil(Math.max(0, days) / 30));
        aging[bucket] += Number(entry.remaining_amount);
      }
    }
    if (creditTypes.includes(entry.document_type)) {
      totalCredit += Math.abs(amount);
    }
  }
  const agingTotal = aging.reduce((total, amount) => total + amount, 0);

  const doc = await PDFDocument.create();
  doc.setTitle("Account statement");
  const fonts = await Promise.all([
    doc.embedFont(StandardFonts.Helvetica),
    doc.embedFont(StandardFonts.HelveticaBold),
    doc.embedFont(StandardFonts.HelveticaOblique),
  ]);
  const image = logo
    ? await (logo.kind === "png"
      ? doc.embedPng(logo.bytes)
      : doc.embedJpg(logo.bytes)).catch(() => null)
    : null;
  const glyphs = new Set(fonts[0].getCharacterSet());
  const clean = (value: string) =>
    Array.from(
      value.replace(/\s+/g, " ").trim(),
      (character) =>
        glyphs.has(character.codePointAt(0)!)
          ? character
          : character === "→"
          ? ">"
          : "?",
    ).join("");
  const ink = (hex: string) =>
    rgb(...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [
      number,
      number,
      number,
    ]);
  const W = 595.28,
    H = 841.89,
    left = 46,
    right = W - left,
    width = right - left,
    bottom = 44;
  const columns = [
    left + 7,
    left + 71,
    left + 136,
    right - 121,
    right - 67,
    right - 8,
  ];
  let page = doc.addPage([W, H]);
  let y = H - 47;

  function text(
    value: string,
    x: number,
    at: number,
    size = 8,
    style = 0,
    align = "left",
    color = "#171717",
  ) {
    const safe = clean(value);
    if (!safe) return;
    const font = fonts[style];
    const length = font.widthOfTextAtSize(safe, size);
    page.drawText(safe, {
      x: x - (align === "right" ? length : align === "center" ? length / 2 : 0),
      y: at,
      size,
      font,
      color: ink(color),
    });
  }
  function wrapped(value: string, max: number, size = 8, style = 0) {
    const safe = clean(value);
    if (!safe) return [];
    const fits = (line: string) =>
      fonts[style].widthOfTextAtSize(line, size) <= max;
    const lines: string[] = [];
    let line = "";
    for (const word of safe.split(" ")) {
      const combined = line ? line + " " + word : word;
      if (fits(combined)) {
        line = combined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const ch of word) {
        if (!fits(line + ch)) {
          lines.push(line);
          line = "";
        }
        line += ch;
      }
    }
    if (line) lines.push(line);
    return lines;
  }
  function box(
    x: number,
    top: number,
    w: number,
    h: number,
    fill: string,
    border?: string,
  ) {
    page.drawRectangle({
      x,
      y: top - h,
      width: w,
      height: h,
      color: ink(fill),
      ...(border ? { borderColor: ink(border), borderWidth: 0.6 } : {}),
    });
  }
  function tableHeader() {
    const labels = [
      "DATE",
      "TYPE",
      "REFERENCE / DESCRIPTION",
      "DEBIT",
      "CREDIT",
      "BALANCE",
    ];
    labels.forEach((label, i) =>
      text(label, columns[i], y, 6.8, 1, i >= 3 ? "right" : "left")
    );
    y -= 18;
  }
  function ensure(height: number, table = false) {
    if (y - height >= bottom) return;
    page = doc.addPage([W, H]);
    y = H - 47;
    text(company.company_name, left, y, 11, 1);
    text("STATEMENT · " + customer.customer_number, right, y, 9, 1, "right");
    y -= 25;
    if (table) tableHeader();
  }
  function chip(
    value: string,
    x: number,
    at: number,
    fill: string,
    color: string,
  ) {
    const label = clean(value);
    const w = fonts[1].widthOfTextAtSize(label, 6.6) + 8;
    box(x, at + 7.6, w, 10, fill);
    text(label, x + 4, at, 6.6, 1, "left", color);
    return w;
  }

  // Statement and company heading.
  const logoX = company.logo_position === "right" ? right : left;
  const logoHeight = image
    ? Math.min(
      Number(company.logo_height_px) * .75 || 36,
      48,
      90 / image.width * image.height,
    )
    : 0;
  let brandX = left;
  if (image) {
    const logoWidth = logoHeight * image.width / image.height;
    const centered = company.logo_position === "center";
    page.drawImage(image, {
      x: centered
        ? (W - logoWidth) / 2
        : company.logo_position === "right"
        ? logoX - logoWidth
        : logoX,
      y: y + 9 - logoHeight,
      width: logoWidth,
      height: logoHeight,
    });
    if (centered) y -= logoHeight + 9;
    else if (company.logo_position === "left") brandX += logoWidth + 9;
  }
  const rightY = y -
    (company.logo_position === "right" && image ? logoHeight + 4 : 0);
  text("STATEMENT", right, rightY, 8, 0, "right");
  text(customer.customer_number, right, rightY - 14, 12, 1, "right");
  text("Period: " + from + " – " + date, right, rightY - 28, 7.5, 0, "right");
  text("Generated: " + date, right, rightY - 38, 7, 0, "right");
  for (
    const line of wrapped(company.company_name, 300 - (brandX - left), 15, 1)
  ) {
    text(line, brandX, y - 7, 15, 1);
    y -= 15;
  }
  for (
    const value of [
      company.tagline,
      [company.address, company.phone].filter(Boolean).join(" · "),
      [company.email, company.website].filter(Boolean).join(" · "),
      company.tin && "TIN: " + company.tin,
    ]
  ) {
    if (!value) continue;
    for (const line of wrapped(value, 300 - (brandX - left), 7.5)) {
      text(line, brandX, y - 5, 7.5);
      y -= 11;
    }
  }
  y = Math.min(y - 21, rightY - 77);

  // Customer identity and four account totals.
  const summaryTop = y;
  text("STATEMENT FOR", left, y, 8);
  y -= 16;
  for (const line of wrapped(customer.company || customer.name, 250, 13, 1)) {
    text(line, left, y, 13, 1);
    y -= 14;
  }
  for (
    const value of [
      customer.contact_person && "Attn: " + customer.contact_person,
      customer.address,
      customer.whatsapp,
    ]
  ) {
    if (!value) continue;
    for (const line of wrapped(value, 250)) {
      text(line, left, y + 2);
      y -= 11;
    }
  }
  const stats = [
    ["CURRENT BALANCE", formatAmount(customer.balance || 0)],
    [
      "CREDIT LIMIT",
      customer.credit_limit > 0
        ? formatAmount(customer.credit_limit)
        : "Unlimited",
    ],
    [
      "PAYMENT TERMS",
      customer.payment_terms ||
      (customer.credit_days > 0 ? customer.credit_days + " days" : "COD"),
    ],
    ["TRANSACTIONS", String(entries.length)],
  ];
  stats.forEach(([label, value], i) => {
    const x = left + 264 + (i % 2) * 124;
    const top = summaryTop - 2 - Math.floor(i / 2) * 29;
    text(label, x, top, 6.8);
    for (const [j, line] of wrapped(value, 112, 9, 1).entries()) {
      text(line, x, top - 11 - j * 10, 9, 1);
    }
  });
  y = Math.min(y, summaryTop - 55) - 15;

  if (agingTotal > 0) {
    text(
      "AGING OF OUTSTANDING BALANCE (AS OF " + date + ")",
      left + 9,
      y,
      7,
      1,
    );
    text("Total: " + formatAmount(agingTotal), right - 9, y, 8, 1, "right");
    aging.forEach((amount, i) => {
      const w = (width - 16) / 5;
      const x = left + 8 + i * w;
      if (amount > 0) box(x, y - 7, w - 4, 32, "#ffffff", agingBorders[i]);
      text(agingLabels[i], x + 6, y - 17, 6.5);
      text(
        amount > 0 ? money(amount) : "—",
        x + 6,
        y - 27,
        8,
        1,
        "left",
        amount > 0 ? agingColors[i] : "#171717",
      );
      if (amount > 0) {
        text(Math.round(amount / agingTotal * 100) + "%", x + 6, y - 35, 6.4);
      }
    });
    y -= 64;
  }

  tableHeader();
  text(from, columns[0], y, 7.6);
  text("Opening balance (brought forward)", columns[1], y, 7.6, 2);
  text("0", columns[5], y, 8, 1, "right");
  y -= 17;
  if (!entries.length) {
    text("No transactions in this period.", W / 2, y, 8, 2, "center");
    y -= 21;
  }

  let running = 0;
  for (const entry of entries) {
    const amount = Number(entry.amount);
    running += amount;
    const voucher = byRef.get(entry.document_ref);
    const method = voucher?.payment_method;
    const notes = voucher?.notes && voucher.notes.length < 120
      ? voucher.notes
      : "";
    const debit = debitTypes.includes(entry.document_type);
    const credit = creditTypes.includes(entry.document_type);
    const overdue = entry.is_open && entry.due_date
      ? daysBetween(date, entry.due_date)
      : 0;
    const badges = [
      overdue > 0
        ? overdue + "d OVERDUE"
        : entry.is_open && entry.due_date
        ? "due " + entry.due_date
        : "",
      credit && method ? methodLabels[method.toLowerCase()] || method : "",
    ].filter(Boolean);
    const descriptionWidth = columns[3] - columns[2] - 58;
    const description = wrapped(
      [entry.description, notes].filter(Boolean).join(" · "),
      descriptionWidth,
      7.5,
    );
    const ref = clean(entry.document_ref || "—");
    const firstLine = wrapped(
      [ref, ...badges].join("  "),
      descriptionWidth,
      8,
      1,
    );
    const height = 17 + 10 * (firstLine.length - 1 + description.length);
    ensure(Math.min(height, 130), true);
    if (overdue > 0) {
      box(left, y + 10, width, Math.min(height, y - bottom + 12), "#fcf5f5");
    }
    text(entry.posting_date, columns[0], y, 7.5);
    const type = entry.document_type.replaceAll("_", " ").toUpperCase();
    text(amount > 0 ? money(amount) : "", columns[3], y, 8, 0, "right");
    text(
      amount <= 0 ? money(Math.abs(amount)) : "",
      columns[4],
      y,
      8,
      0,
      "right",
    );
    text(money(running), columns[5], y, 8, 1, "right");
    chip(
      type,
      columns[1],
      y,
      debit ? "#fae4e4" : credit ? "#e1f5e8" : "#f0f0f0",
      debit ? "#ef4444" : credit ? "#1d9e51" : "#555555",
    );
    if (firstLine.length === 1) {
      text(ref, columns[2], y, 8, 1);
      let x = columns[2] + fonts[1].widthOfTextAtSize(ref, 8) + 5;
      for (const badge of badges) {
        const late = badge.endsWith("OVERDUE");
        x += chip(
          badge,
          x,
          y,
          late ? "#fce2e2" : "#eff6f1",
          late ? "#dc2626" : "#404040",
        ) + 3;
      }
    } else {
      for (const [i, line] of firstLine.entries()) {
        if (i > 0) {
          y -= 10;
          ensure(0, true);
        }
        text(line, columns[2], y, 8, 1);
      }
    }
    for (const line of description) {
      y -= 10;
      ensure(0, true);
      text(line, columns[2], y, 7.5);
    }
    y -= 17;
  }

  ensure(25, true);
  text(date, columns[0], y, 7.5);
  text("Closing Balance", columns[1], y, 10, 1);
  if (totalDebit > 0) {
    text("Period Total", columns[3], y + 7, 6.5, 0, "right");
    text(money(totalDebit), columns[3], y - 4, 8, 0, "right");
  }
  if (totalCredit > 0) {
    text("Period Total", columns[4], y + 7, 6.5, 0, "right");
    text(money(totalCredit), columns[4], y - 4, 8, 0, "right");
  }
  text(formatAmount(closingBalance), columns[5], y, 10, 1, "right");
  y -= 27;

  const bank = company.bank_name
    ? [
      [
        company.bank_name,
        company.bank_account_number && "A/C No: " + company.bank_account_number,
      ].filter(Boolean).join(" · "),
      [company.bank_account_name, company.bank_branch].filter(Boolean).join(
        " · ",
      ),
    ]
    : [];
  const mpesa = [
    company.mpesa_till_number && "Till: " + company.mpesa_till_number,
    company.mpesa_business_number &&
    "Business: " + company.mpesa_business_number,
  ].filter(Boolean);
  const details = [
    ...bank,
    ...(mpesa.length
      ? [
        "M-Pesa: Lipa kwa M-Pesa",
        [...mpesa, "Reference: invoice no."].join(" · "),
      ]
      : []),
  ];
  if (company.statement_footer_note) {
    details.push(
      [
        company.statement_footer_note,
        company.phone && "Queries: " + company.phone,
        company.email && company.email + ".",
      ].filter(Boolean).join(" · "),
    );
  }
  const payment = details.flatMap((line) => wrapped(line, width - 18, 7.5));
  const overdueText = aging[4] > 0
    ? " · " + formatAmount(aging[4]) +
      " is 90+ days overdue and requires immediate action."
    : aging[2] + aging[3] > 0
    ? " · Please settle overdue invoices to avoid credit hold."
    : "";
  const amountDue = closingBalance > 0
    ? wrapped(
      "Amount Due: " + formatAmount(closingBalance) + overdueText,
      width - 18,
      9,
      1,
    )
    : [];
  ensure(
    28 + payment.length * 11 +
      (amountDue.length ? 24 + amountDue.length * 11 : 0),
  );
  text("HOW TO PAY", left + 9, y, 7.5, 1);
  y -= 15;
  for (const line of payment) {
    text(line, left + 9, y, 7.5);
    y -= 11;
  }
  if (amountDue.length) {
    y -= 9;
    box(left, y + 7, width, 10 + amountDue.length * 11, "#fdf2f2", "#f6b2b2");
    for (const line of amountDue) {
      text(line, left + 9, y - 5, 9, 1, "left", "#dc2626");
      y -= 11;
    }
    y -= 10;
  }
  y -= 9;
  text(
    "Computer-generated statement · Reflects all transactions recorded as of " +
      date,
    W / 2,
    y,
    7,
    0,
    "center",
  );
  return { bytes: await doc.save(), closingBalance };
}
