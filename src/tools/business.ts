import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { z } from 'zod';
import type { PDFFont, PDFImage, PDFPage, RGB } from '@cantoo/pdf-lib';
import { defineTool, type ToolResult } from '../registry.js';
import { expandPath, fmt, resolveInputPath } from '../lib/io.js';
import { getSharp, humanBytes } from '../lib/image.js';
import { fontFileArg, missingGlyphs, PAPER, pdfColor, pdfLib, serializePdf, unicodeFont, writePdfBytes } from '../lib/pdf.js';
import { intToWords } from './utilities.js';

// ---------------------------------------------------------------- business_calc

const calcOps = ['pricing', 'break_even', 'commission', 'salary', 'ad_metrics', 'roas', 'freelance_rate', 'ltv', 'revenue'] as const;

export const businessCalc = defineTool({
  name: 'business_calc',
  title: 'Business calculators: pricing, break-even, salary, ads, freelance rate, LTV',
  category: 'business',
  description: [
    'Business math. Ops and the fields they use:',
    'pricing — give any two of cost, price, margin (%), markup (%) and get the rest, plus profit',
    '· break_even (fixed_costs, price, variable_cost, target_profit optional) — units and revenue to break even',
    '· commission (sales, rate, or tiers [{up_to, rate}] for tiered plans)',
    '· salary (amount, period hour|day|week|month|year, hours_per_week, days_per_week, weeks_per_year) — every period',
    '· ad_metrics (any of impressions, clicks, spend, conversions, revenue) — CTR, CPC, CPM, conversion rate, CPA, ROAS',
    '· roas (revenue, spend, margin optional → break-even ROAS)',
    '· freelance_rate (target_income per year, expenses per year, billable_hours_per_week, weeks_off, tax_rate %) — hourly and day rate',
    '· ltv (arpu per month, margin %, churn % per month, cac optional) — lifetime value, LTV:CAC, payback',
    '· revenue (units, price, discount %, returns %, cost optional). Percentages are numbers (30 means 30%).',
  ].join(' '),
  input: {
    op: z.enum(calcOps),
    cost: z.number().optional(), price: z.number().optional(),
    margin: z.number().optional().describe('Profit as % of price (pricing), or gross margin % (ltv, roas, revenue).'),
    markup: z.number().optional().describe('Profit as % of cost.'),
    fixed_costs: z.number().optional(), variable_cost: z.number().optional(), target_profit: z.number().optional(),
    sales: z.number().optional(), rate: z.number().optional().describe('Percentage.'),
    tiers: z.array(z.object({ up_to: z.number().nullable().describe('Upper bound of the tier; null for the last.'), rate: z.number() })).optional(),
    amount: z.number().optional(),
    period: z.enum(['hour', 'day', 'week', 'month', 'year']).default('year'),
    hours_per_week: z.number().positive().default(40), days_per_week: z.number().positive().max(7).default(5), weeks_per_year: z.number().positive().max(53).default(52),
    impressions: z.number().optional(), clicks: z.number().optional(), spend: z.number().optional(), conversions: z.number().optional(), revenue: z.number().optional(),
    target_income: z.number().optional(), expenses: z.number().default(0), billable_hours_per_week: z.number().positive().default(25), weeks_off: z.number().min(0).max(52).default(6), tax_rate: z.number().min(0).max(90).default(0),
    arpu: z.number().optional(), churn: z.number().optional(), cac: z.number().optional(),
    units: z.number().optional(), discount: z.number().default(0), returns: z.number().default(0),
    currency: z.string().default('').describe('Symbol or code to show, e.g. "$" or "INR".'),
  },
  example: { op: 'pricing', cost: 40, margin: 35, period: 'year', hours_per_week: 40, days_per_week: 5, weeks_per_year: 52, expenses: 0, billable_hours_per_week: 25, weeks_off: 6, tax_rate: 0, discount: 0, returns: 0, currency: '$' },
  run(a) {
    const c = a.currency;
    const money = (n: number) => {
      const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return c.length <= 1 ? `${n < 0 ? '-' : ''}${c}${s}` : `${n < 0 ? '-' : ''}${s} ${c}`;
    };
    const pct = (n: number) => `${fmt(n, 2)}%`;
    const need = (...keys: (keyof typeof a)[]) => {
      const missing = keys.filter((k) => a[k] === undefined);
      if (missing.length) throw new Error(`${a.op} needs: ${missing.join(', ')}.`);
    };
    const out = (lines: string[], data: Record<string, unknown>): ToolResult => ({ text: lines.join('\n'), data });
    switch (a.op) {
      case 'pricing': {
        let { cost, price } = a;
        const given = ['cost', 'price', 'margin', 'markup'].filter((k) => a[k as 'cost'] !== undefined);
        if (given.length < 2) throw new Error('pricing needs two of: cost, price, margin, markup.');
        if (a.margin !== undefined && a.margin >= 100) throw new Error('A margin must be below 100% (it is profit as a share of the price).');
        if (cost === undefined && price !== undefined) cost = a.margin !== undefined ? price * (1 - a.margin / 100) : price / (1 + a.markup! / 100);
        if (price === undefined && cost !== undefined) price = a.margin !== undefined ? cost / (1 - a.margin / 100) : cost * (1 + a.markup! / 100);
        if (cost === undefined || price === undefined) throw new Error('pricing needs cost or price, plus one other value.');
        const profit = price - cost;
        const margin = (profit / price) * 100, markup = cost ? (profit / cost) * 100 : Infinity;
        return out([`Cost: ${money(cost)}  ·  Price: ${money(price)}  ·  Profit: ${money(profit)}`, `Margin: ${pct(margin)} of price  ·  Markup: ${Number.isFinite(markup) ? pct(markup) : '∞'} on cost`], { cost, price, profit, margin_percent: margin, markup_percent: markup });
      }
      case 'break_even': {
        need('fixed_costs', 'price', 'variable_cost');
        const unit = a.price! - a.variable_cost!;
        if (unit <= 0) throw new Error(`Each unit loses ${money(-unit)} (price ≤ variable cost), so there is no break-even point. Raise the price or cut the variable cost.`);
        const units = (a.fixed_costs! + (a.target_profit ?? 0)) / unit;
        const whole = Math.ceil(units - 1e-9);
        const lines = [`${a.target_profit ? `To earn ${money(a.target_profit)}` : 'Break-even'}: ${whole.toLocaleString('en-US')} units (${money(whole * a.price!)} revenue)`, `Contribution per unit: ${money(unit)} (${pct((unit / a.price!) * 100)} of price)`];
        return out(lines, { units: whole, exact_units: units, revenue: whole * a.price!, contribution_per_unit: unit });
      }
      case 'commission': {
        need('sales');
        if (a.tiers?.length) {
          let left = a.sales!, lower = 0, total = 0;
          const lines: string[] = [];
          for (const t of a.tiers) {
            const top = t.up_to ?? Infinity;
            const slice = Math.max(0, Math.min(left, top - lower));
            if (slice > 0) { const v = (slice * t.rate) / 100; total += v; lines.push(`  ${money(lower)}–${Number.isFinite(top) ? money(top) : '…'} at ${pct(t.rate)}: ${money(v)}`); left -= slice; }
            lower = top;
            if (left <= 0) break;
          }
          return out([`Commission on ${money(a.sales!)}: ${money(total)} (effective ${pct((total / a.sales!) * 100)})`, ...lines], { commission: total, effective_rate: (total / a.sales!) * 100 });
        }
        need('rate');
        const v = (a.sales! * a.rate!) / 100;
        return out([`Commission: ${money(v)} (${pct(a.rate!)} of ${money(a.sales!)})`], { commission: v });
      }
      case 'salary': {
        need('amount');
        const hoursYear = a.hours_per_week * a.weeks_per_year;
        const perHour = { hour: 1, day: a.hours_per_week / a.days_per_week, week: a.hours_per_week, month: hoursYear / 12, year: hoursYear }[a.period];
        const hourly = a.amount! / perHour;
        const rows = { hourly, daily: hourly * (a.hours_per_week / a.days_per_week), weekly: hourly * a.hours_per_week, monthly: (hourly * hoursYear) / 12, yearly: hourly * hoursYear };
        return out([...Object.entries(rows).map(([k, v]) => `${k[0]!.toUpperCase()}${k.slice(1)}: ${money(v)}`), `(${a.hours_per_week} h/week, ${a.days_per_week} days/week, ${a.weeks_per_year} weeks/year)`], rows);
      }
      case 'ad_metrics': {
        const { impressions: i, clicks: k, spend: s, conversions: v, revenue: r } = a;
        const rows: [string, string, number][] = [];
        if (i && k !== undefined) rows.push(['CTR', pct((k / i) * 100), (k / i) * 100]);
        if (s !== undefined && k) rows.push(['CPC', money(s / k), s / k]);
        if (s !== undefined && i) rows.push(['CPM', money((s / i) * 1000), (s / i) * 1000]);
        if (k && v !== undefined) rows.push(['Conversion rate', pct((v / k) * 100), (v / k) * 100]);
        if (s !== undefined && v) rows.push(['CPA (cost per conversion)', money(s / v), s / v]);
        if (r !== undefined && s) rows.push(['ROAS', `${fmt(r / s, 2)}× (${pct((r / s) * 100)})`, r / s]);
        if (r !== undefined && v) rows.push(['Revenue per conversion', money(r / v), r / v]);
        if (!rows.length) throw new Error('ad_metrics needs at least two of: impressions, clicks, spend, conversions, revenue.');
        return out(rows.map(([n, t]) => `${n}: ${t}`), Object.fromEntries(rows.map(([n, , x]) => [n.toLowerCase().replace(/[^a-z]+/g, '_').replace(/_$/, ''), x])));
      }
      case 'roas': {
        need('revenue', 'spend');
        const roas = a.revenue! / a.spend!;
        const lines = [`ROAS: ${fmt(roas, 2)}× — every ${money(1)} of ads brought ${money(roas)} in revenue`];
        if (a.margin !== undefined) {
          const be = 100 / a.margin;
          const profit = (a.revenue! * a.margin) / 100 - a.spend!;
          lines.push(`Break-even ROAS at ${pct(a.margin)} margin: ${fmt(be, 2)}×  ·  Profit after ads: ${money(profit)} (${roas >= be ? 'profitable' : 'losing money'})`);
          return out(lines, { roas, break_even_roas: be, profit });
        }
        return out(lines, { roas });
      }
      case 'freelance_rate': {
        need('target_income');
        const weeks = 52 - a.weeks_off;
        const hours = weeks * a.billable_hours_per_week;
        if (hours <= 0) throw new Error('No billable hours left after weeks_off.');
        // Expenses are deductible: tax applies to what is left after them.
        const gross = a.target_income! / (1 - a.tax_rate / 100) + a.expenses;
        const hourly = gross / hours;
        return out([
          `Hourly rate: ${money(hourly)}  ·  Day rate (8 h): ${money(hourly * 8)}`,
          `Bill ${money(gross)} a year over ${Math.round(hours).toLocaleString('en-US')} billable hours (${weeks} weeks × ${a.billable_hours_per_week} h)`,
          `That covers ${money(a.target_income!)} take-home${a.expenses ? `, ${money(a.expenses)} expenses` : ''}${a.tax_rate ? ` and ${pct(a.tax_rate)} tax` : ''}.`,
        ], { hourly, day_rate: hourly * 8, yearly_billing: gross, billable_hours: hours });
      }
      case 'ltv': {
        need('arpu', 'churn');
        if (a.churn! <= 0) throw new Error('churn must be above 0 (monthly % of customers who leave).');
        const m = (a.margin ?? 100) / 100;
        const life = 100 / a.churn!;
        const ltv = a.arpu! * m * life;
        const lines = [`Customer lifetime: ${fmt(life, 1)} months  ·  LTV: ${money(ltv)}${a.margin === undefined ? ' (revenue; pass margin for gross-margin LTV)' : ''}`];
        const data: Record<string, number> = { lifetime_months: life, ltv };
        if (a.cac) {
          data.ltv_to_cac = ltv / a.cac;
          data.payback_months = a.cac / (a.arpu! * m);
          lines.push(`LTV:CAC = ${fmt(ltv / a.cac, 2)} (${ltv / a.cac >= 3 ? 'healthy, ≥ 3' : ltv / a.cac >= 1 ? 'thin, aim for 3' : 'losing money on each customer'})  ·  CAC payback: ${fmt(data.payback_months, 1)} months`);
        }
        return out(lines, data);
      }
      case 'revenue': {
        need('units', 'price');
        const gross = a.units! * a.price!;
        const afterDiscount = gross * (1 - a.discount / 100);
        const net = afterDiscount * (1 - a.returns / 100);
        const lines = [`Gross: ${money(gross)}${a.discount ? `  ·  After ${pct(a.discount)} discount: ${money(afterDiscount)}` : ''}${a.returns ? `  ·  After ${pct(a.returns)} returns: ${money(net)}` : ''}`];
        const data: Record<string, number> = { gross, net };
        if (a.cost !== undefined) {
          const sold = a.units! * (1 - a.returns / 100);
          const profit = net - sold * a.cost;
          data.profit = profit;
          lines.push(`Profit: ${money(profit)} (margin ${pct(net ? (profit / net) * 100 : 0)})`);
        } else if (a.margin !== undefined) {
          data.profit = (net * a.margin) / 100;
          lines.push(`Gross profit at ${pct(a.margin)}: ${money(data.profit)}`);
        }
        return out(lines, data);
      }
    }
  },
});

// ---------------------------------------------------------------- business_document

const DOC_TYPES = ['invoice', 'hourly_invoice', 'receipt', 'quote', 'proforma', 'credit_note', 'bill', 'purchase_order', 'packing_slip', 'expense_report'] as const;
type DocType = (typeof DOC_TYPES)[number];
const TITLES: Record<DocType, string> = {
  invoice: 'Invoice', hourly_invoice: 'Invoice', receipt: 'Receipt', quote: 'Quote', proforma: 'Proforma Invoice', credit_note: 'Credit Note',
  bill: 'Bill', purchase_order: 'Purchase Order', packing_slip: 'Packing Slip', expense_report: 'Expense Report',
};

const party = z.object({
  name: z.string(),
  address: z.string().optional().describe('Lines separated by \\n.'),
  email: z.string().optional(), phone: z.string().optional(), website: z.string().optional(),
  tax_id: z.string().optional().describe('VAT number, GSTIN, EIN, ABN…'),
  tax_id_label: z.string().optional().describe('Label for tax_id, e.g. "GSTIN". Default "Tax ID".'),
});
type Party = z.infer<typeof party>;
const item = z.object({
  description: z.string(),
  details: z.string().optional().describe('A smaller second line.'),
  quantity: z.number().default(1).describe('Quantity, or hours for hourly_invoice.'),
  unit_price: z.number().default(0).describe('Price per unit, or hourly rate.'),
  unit: z.string().optional().describe('e.g. "hr", "pcs", "kg".'),
  discount: z.number().min(0).max(100).optional().describe('Line discount %.'),
  tax_rate: z.number().min(0).max(100).optional().describe('Overrides the document tax_rate for this line.'),
  sku: z.string().optional(), hsn: z.string().optional().describe('HSN/SAC code (India).'),
  date: z.string().optional().describe('For hourly invoices and expense reports.'),
  category: z.string().optional().describe('For expense reports.'),
});
type Item = z.infer<typeof item>;

const CURRENCY_WORDS: Record<string, [string, string, 'international' | 'indian']> = {
  USD: ['dollars', 'cents', 'international'], CAD: ['Canadian dollars', 'cents', 'international'], AUD: ['Australian dollars', 'cents', 'international'],
  NZD: ['New Zealand dollars', 'cents', 'international'], SGD: ['Singapore dollars', 'cents', 'international'], EUR: ['euros', 'cents', 'international'],
  GBP: ['pounds', 'pence', 'international'], INR: ['rupees', 'paise', 'indian'], JPY: ['yen', '', 'international'], CHF: ['francs', 'centimes', 'international'],
  AED: ['dirhams', 'fils', 'international'], ZAR: ['rand', 'cents', 'international'], PKR: ['rupees', 'paisa', 'indian'], NPR: ['rupees', 'paisa', 'indian'], LKR: ['rupees', 'cents', 'international'], BDT: ['taka', 'poisha', 'indian'],
};

function amountInWords(amount: number, currency: string, digits: number): string {
  const [major, minor, system] = CURRENCY_WORDS[currency] ?? [currency, 'cents', 'international' as const];
  const whole = Math.floor(Math.abs(amount) + 1e-9);
  const cents = digits ? Math.round((Math.abs(amount) - whole) * 10 ** digits) : 0;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  let s = `${intToWords(String(whole), system)} ${major}`;
  if (cents && minor) s += ` and ${intToWords(String(cents), system)} ${minor}`;
  return `${cap(s)} only`;
}

interface Totals {
  lines: { item: Item; gross: number; net: number; rate: number }[];
  subtotal: number; discount: number; taxable: number;
  taxes: { name: string; amount: number }[]; shipping: number; total: number; paid: number; due: number;
}

function computeTotals(a: { items: Item[]; tax_rate: number; taxes?: { name: string; rate: number }[]; tax_inclusive: boolean; discount?: number; discount_percent?: number; shipping: number; paid: number; type: DocType }, round: (n: number) => number): Totals {
  const noPrice = a.type === 'packing_slip';
  const lines = a.items.map((it) => {
    const gross = a.type === 'expense_report' && it.quantity === 1 ? it.unit_price : it.quantity * it.unit_price;
    const net = round(gross * (1 - (it.discount ?? 0) / 100));
    const rate = it.tax_rate ?? (a.taxes ? a.taxes.reduce((s, t) => s + t.rate, 0) : a.tax_rate);
    return { item: it, gross: round(gross), net, rate };
  });
  const subtotal = round(lines.reduce((s, l) => s + l.net, 0));
  const docDiscount = round(a.discount_percent ? (subtotal * a.discount_percent) / 100 : a.discount ?? 0);
  if (docDiscount > subtotal + 1e-9 && !noPrice) throw new Error(`The discount (${docDiscount}) is larger than the subtotal (${subtotal}).`);
  const share = subtotal ? 1 - docDiscount / subtotal : 1;
  // Group the tax base by rate, after the document discount.
  const byRate = new Map<number, number>();
  for (const l of lines) byRate.set(l.rate, (byRate.get(l.rate) ?? 0) + l.net * share);
  const taxes: { name: string; amount: number }[] = [];
  let taxable = 0;
  for (const [rate, base] of byRate) {
    const exclusive = a.tax_inclusive ? base / (1 + rate / 100) : base;
    taxable += exclusive;
    if (!rate) continue;
    const named = a.taxes && lines.some((l) => l.rate === rate && l.item.tax_rate === undefined) ? a.taxes : undefined;
    if (named) for (const t of named) taxes.push({ name: `${t.name} ${fmt(t.rate, 3)}%`, amount: round((exclusive * t.rate) / 100) });
    else taxes.push({ name: `Tax ${fmt(rate, 3)}%`, amount: round((exclusive * rate) / 100) });
  }
  taxable = round(taxable);
  const taxTotal = round(taxes.reduce((s, t) => s + t.amount, 0));
  const total = round((a.tax_inclusive ? subtotal - docDiscount : taxable + taxTotal) + a.shipping);
  const paid = round(a.type === 'receipt' && !a.paid ? total : a.paid);
  return { lines, subtotal, discount: docDiscount, taxable, taxes, shipping: a.shipping, total, paid, due: round(total - paid) };
}

export const businessDocument = defineTool({
  name: 'business_document',
  title: 'Invoices, receipts, quotes, purchase orders and more as PDF',
  category: 'business',
  description:
    'Make a professional PDF from structured data: invoice, hourly_invoice, receipt, quote, proforma, credit_note, bill, purchase_order, packing_slip or expense_report. getmcp does the maths (line discounts, document discount, one or several taxes such as CGST+SGST, tax-inclusive prices, shipping, paid and balance due) in the currency\'s format, writes the amount in words (Indian lakh/crore for INR), and can add a logo, a payment QR code (UPI or a payment link), bank details, notes, terms and a signature. Long item lists continue on more pages.',
  input: {
    type: z.enum(DOC_TYPES).default('invoice'),
    number: z.string().optional().describe('Document number, e.g. INV-2026-014.'),
    date: z.string().optional().describe('YYYY-MM-DD. Default: today.'),
    due_date: z.string().optional().describe('YYYY-MM-DD, or use due_days.'),
    due_days: z.number().int().min(0).optional().describe('Payment terms in days, e.g. 30 → "Net 30" and a due date.'),
    from: party.describe('Your business (seller, or the employee for expense reports).'),
    to: party.optional().describe('The customer (or vendor for a purchase order).'),
    ship_to: party.optional(),
    items: z.array(item).min(1),
    currency: z.string().length(3).default('USD').describe('ISO code: USD, EUR, INR, GBP…'),
    locale: z.string().optional().describe('Number and date format, e.g. en-US, en-IN, de-DE. Default from the currency.'),
    tax_rate: z.number().min(0).max(100).default(0).describe('Tax % for all lines (lines can override).'),
    taxes: z.array(z.object({ name: z.string(), rate: z.number().min(0).max(100) })).optional().describe('Named taxes instead of tax_rate, e.g. [{name:"CGST",rate:9},{name:"SGST",rate:9}].'),
    tax_inclusive: z.boolean().default(false).describe('Prices already include tax.'),
    discount: z.number().min(0).optional().describe('Document discount as an amount.'),
    discount_percent: z.number().min(0).max(100).optional(),
    shipping: z.number().min(0).default(0),
    paid: z.number().min(0).default(0).describe('Amount already paid (receipts default to paid in full).'),
    reference: z.string().optional().describe('PO number, project or order reference.'),
    payment: z.object({
      details: z.string().optional().describe('Bank details or instructions, lines separated by \\n.'),
      upi_id: z.string().optional().describe('UPI ID (India): adds a scan-to-pay QR code with the amount due.'),
      link: z.string().optional().describe('A payment link (Stripe, PayPal…): adds a QR code.'),
    }).optional(),
    notes: z.string().optional(), terms: z.string().optional(),
    logo_file: z.string().optional(), signature_file: z.string().optional(),
    accent: z.string().default('#2563eb').describe('Accent colour (hex).'),
    page_size: z.enum(['a4', 'letter']).optional().describe('Default: letter for USD and CAD, otherwise A4.'),
    amount_in_words: z.boolean().optional().describe('Default: on for INR and other South Asian currencies.'),
    font_file: fontFileArg,
    output_file: z.string().optional(),
    overwrite: z.boolean().default(false),
  },
  example: {
    type: 'invoice', number: 'INV-1001', due_days: 14, currency: 'USD',
    from: { name: 'Acme Studio', address: '1 Main St\nSpringfield', email: 'billing@acme.example' },
    to: { name: 'Globex Corp', address: '42 Market Rd\nShelbyville' },
    items: [{ description: 'Website design', quantity: 1, unit_price: 2400 }, { description: 'Hosting (12 months)', quantity: 12, unit_price: 20 }],
    tax_rate: 8, tax_inclusive: false, shipping: 0, paid: 0, accent: '#2563eb', overwrite: false,
  },
  selftest: (dir) => ({
    type: 'invoice', number: 'GST-7', currency: 'INR', from: { name: 'Sharma Traders', tax_id: '27ABCDE1234F1Z5', tax_id_label: 'GSTIN' }, to: { name: 'Mehta & Co' },
    items: [{ description: 'Cotton shirts', quantity: 10, unit_price: 799, hsn: '6205' }], taxes: [{ name: 'CGST', rate: 2.5 }, { name: 'SGST', rate: 2.5 }],
    payment: { upi_id: 'sharma@upi' }, output_file: `${dir}/inv.pdf`, overwrite: true,
  }),
  async run(a) {
    const L = await pdfLib();
    const type = a.type;
    if (a.taxes && a.tax_rate) throw new Error('Give tax_rate or taxes, not both.');
    if (a.discount && a.discount_percent) throw new Error('Give discount or discount_percent, not both.');
    const cur = a.currency.toUpperCase();
    const locale = a.locale ?? ({ INR: 'en-IN', PKR: 'en-IN', NPR: 'en-IN', BDT: 'en-IN', GBP: 'en-GB', AUD: 'en-AU', CAD: 'en-CA', NZD: 'en-NZ', SGD: 'en-SG', ZAR: 'en-ZA', IEP: 'en-IE' } as Record<string, string>)[cur] ?? 'en-US';
    let nf: Intl.NumberFormat;
    try { nf = new Intl.NumberFormat(locale, { style: 'currency', currency: cur }); } catch { throw new Error(`Unknown currency "${a.currency}" or locale "${locale}".`); }
    const digits = nf.resolvedOptions().maximumFractionDigits ?? 2;
    const round = (n: number) => Math.round((n + Number.EPSILON) * 10 ** digits) / 10 ** digits;
    const money = (n: number) => nf.format(round(n) || 0);
    const num = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(n);
    const parseDate = (s: string, what: string) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
      const d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : new Date(NaN);
      if (Number.isNaN(d.getTime()) || d.getUTCDate() !== +(m?.[3] ?? 0)) throw new Error(`${what} must be a date like 2026-12-31 (got "${s}").`);
      return d;
    };
    const df = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
    const today = new Date();
    const date = a.date ? parseDate(a.date, 'date') : new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
    const due = a.due_date ? parseDate(a.due_date, 'due_date') : a.due_days !== undefined ? new Date(date.getTime() + a.due_days * 86400000) : undefined;
    const t = computeTotals({ ...a, type }, round);
    const priced = type !== 'packing_slip';
    const words = a.amount_in_words ?? ['INR', 'PKR', 'NPR', 'BDT', 'LKR'].includes(cur);

    // Fonts: DejaVu covers Latin, Greek, Cyrillic and currency signs like ₹ € £ ₺ ₫; other scripts need font_file.
    const allText = JSON.stringify([a.from, a.to, a.ship_to, a.items, a.notes, a.terms, a.payment, a.reference, a.number]) + money(1234.5) + TITLES[type] + df.format(date);
    const missing = await missingGlyphs(allText, 'regular', a.font_file);
    if (missing.length) throw new Error(`The ${a.font_file ? 'font_file' : 'bundled font'} has no glyphs for: ${missing.slice(0, 12).join(' ')}. Pass font_file: a .ttf or .otf that covers them (for example Noto Sans Devanagari or Noto Sans CJK).`);
    const doc = await L.PDFDocument.create();
    const f = { r: await unicodeFont(doc, 'regular', { fontFile: a.font_file }), b: await unicodeFont(doc, 'bold', { fontFile: a.font_file }) };
    const accent = await pdfColor(a.accent);
    const ink = L.rgb(0.11, 0.12, 0.14), muted = L.rgb(0.42, 0.45, 0.5), line = L.rgb(0.86, 0.87, 0.9), soft = L.rgb(0.965, 0.97, 0.98);
    const [W, H] = PAPER[a.page_size ?? (['USD', 'CAD'].includes(cur) ? 'letter' : 'a4')]!;
    const M = 46;
    const pages: PDFPage[] = [];
    let page!: PDFPage;
    let y = 0;
    const newPage = () => { page = doc.addPage([W, H]); pages.push(page); y = H - M; };
    const text = (s: string, x: number, yy: number, o: { size?: number; bold?: boolean; color?: RGB; align?: 'left' | 'right' | 'center'; maxW?: number } = {}) => {
      const font = o.bold ? f.b : f.r, size = o.size ?? 9.5;
      let str = s;
      if (o.maxW) while (str.length > 1 && font.widthOfTextAtSize(str, size) > o.maxW) str = str.slice(0, -2) + '…';
      const w = font.widthOfTextAtSize(str, size);
      page.drawText(str, { x: o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x, y: yy, size, font, color: o.color ?? ink });
      return w;
    };
    const wrap = (s: string, font: PDFFont, size: number, maxW: number): string[] => {
      const out: string[] = [];
      for (const para of s.split('\n')) {
        let cur = '';
        for (const word of para.split(/\s+/)) {
          const next = cur ? `${cur} ${word}` : word;
          if (cur && font.widthOfTextAtSize(next, size) > maxW) { out.push(cur); cur = word; } else cur = next;
        }
        out.push(cur);
      }
      return out;
    };
    const embedImage = async (file: string): Promise<PDFImage> => {
      const p = resolveInputPath(file);
      const ext = extname(p).toLowerCase();
      if (ext === '.png') return doc.embedPng(readFileSync(p));
      if (ext === '.jpg' || ext === '.jpeg') return doc.embedJpg(readFileSync(p));
      return doc.embedPng(await (await getSharp())(p, { density: 300 }).png().toBuffer());
    };

    // ---- header
    newPage();
    let leftY = y;
    if (a.logo_file) {
      const img = await embedImage(a.logo_file);
      const s = Math.min(150 / img.width, 54 / img.height);
      page.drawImage(img, { x: M, y: y - img.height * s, width: img.width * s, height: img.height * s });
      leftY = y - img.height * s - 12;
    }
    const partyLines = (p: Party) => [
      ...(p.address ? p.address.split('\n') : []),
      ...[p.email, p.phone, p.website].filter(Boolean) as string[],
      ...(p.tax_id ? [`${p.tax_id_label ?? 'Tax ID'}: ${p.tax_id}`] : []),
    ];
    text(a.from.name, M, leftY - 11, { size: 13, bold: true });
    leftY -= 26;
    for (const l of partyLines(a.from)) { text(l, M, leftY, { color: muted, maxW: W / 2 - M }); leftY -= 12.5; }
    let rightY = y - 18;
    text(TITLES[type].toUpperCase(), W - M, rightY, { size: 22, bold: true, color: accent, align: 'right' });
    rightY -= 24;
    const meta: [string, string][] = [];
    if (a.number) meta.push([type === 'quote' ? 'Quote no.' : type === 'purchase_order' ? 'PO no.' : type === 'receipt' ? 'Receipt no.' : 'No.', a.number]);
    meta.push([type === 'receipt' ? 'Paid on' : 'Date', df.format(date)]);
    if (due) meta.push([type === 'quote' ? 'Valid until' : type === 'purchase_order' ? 'Deliver by' : 'Due', df.format(due)]);
    if (a.due_days !== undefined && !a.due_date && !['quote', 'purchase_order', 'receipt'].includes(type)) meta.push(['Terms', a.due_days ? `Net ${a.due_days}` : 'Due on receipt']);
    if (a.reference) meta.push(['Reference', a.reference]);
    for (const [k, v] of meta) { text(k, W - M - 150, rightY, { color: muted }); text(v, W - M, rightY, { bold: true, align: 'right', maxW: 140 }); rightY -= 13; }
    y = Math.min(leftY, rightY) - 18;

    // ---- parties
    const blocks: [string, Party][] = [];
    if (a.to) blocks.push([type === 'purchase_order' ? 'Vendor' : type === 'expense_report' ? 'Submitted to' : type === 'receipt' ? 'Received from' : type === 'packing_slip' ? 'Customer' : 'Bill to', a.to]);
    if (a.ship_to) blocks.push(['Ship to', a.ship_to]);
    if (blocks.length) {
      const colW = (W - 2 * M) / 2;
      let low = y;
      blocks.forEach(([label, p], i) => {
        const x = M + i * colW;
        let yy = y;
        text(label.toUpperCase(), x, yy, { size: 7.5, bold: true, color: muted });
        yy -= 14;
        text(p.name, x, yy, { bold: true, size: 10.5, maxW: colW - 12 });
        yy -= 13;
        for (const l of partyLines(p)) { text(l, x, yy, { color: muted, maxW: colW - 12 }); yy -= 12; }
        low = Math.min(low, yy);
      });
      y = low - 14;
    }

    // ---- items table
    const hasDisc = t.lines.some((l) => l.item.discount);
    const rates = new Set(t.lines.map((l) => l.rate));
    const showTax = priced && type !== 'expense_report' && rates.size > 1;
    const hasHsn = t.lines.some((l) => l.item.hsn), hasSku = t.lines.some((l) => l.item.sku), hasDate = t.lines.some((l) => l.item.date), hasCat = t.lines.some((l) => l.item.category);
    interface Col { label: string; w: number; align: 'left' | 'right'; get: (l: Totals['lines'][number], i: number) => string }
    const cols: Col[] = [];
    if (type === 'expense_report') {
      if (hasDate) cols.push({ label: 'Date', w: 70, align: 'left', get: (l) => (l.item.date ? df.format(parseDate(l.item.date, 'item date')) : '') });
      cols.push({ label: 'Description', w: 0, align: 'left', get: (l) => l.item.description });
      if (hasCat) cols.push({ label: 'Category', w: 90, align: 'left', get: (l) => l.item.category ?? '' });
      if (t.lines.some((l) => l.item.quantity !== 1)) cols.push({ label: 'Qty', w: 40, align: 'right', get: (l) => num(l.item.quantity) });
      cols.push({ label: 'Amount', w: 85, align: 'right', get: (l) => money(l.net) });
    } else {
      cols.push({ label: '#', w: 22, align: 'left', get: (_, i) => String(i + 1) });
      if (hasDate) cols.push({ label: 'Date', w: 66, align: 'left', get: (l) => (l.item.date ? df.format(parseDate(l.item.date, 'item date')) : '') });
      if (hasSku) cols.push({ label: 'SKU', w: 70, align: 'left', get: (l) => l.item.sku ?? '' });
      cols.push({ label: type === 'hourly_invoice' ? 'Work' : 'Description', w: 0, align: 'left', get: (l) => l.item.description });
      if (hasHsn) cols.push({ label: 'HSN/SAC', w: 52, align: 'left', get: (l) => l.item.hsn ?? '' });
      cols.push({ label: type === 'hourly_invoice' ? 'Hours' : 'Qty', w: 46, align: 'right', get: (l) => `${num(l.item.quantity)}${l.item.unit && type !== 'hourly_invoice' ? ` ${l.item.unit}` : ''}` });
      if (priced) {
        cols.push({ label: type === 'hourly_invoice' ? 'Rate' : 'Unit price', w: 78, align: 'right', get: (l) => money(l.item.unit_price) });
        if (hasDisc) cols.push({ label: 'Disc.', w: 40, align: 'right', get: (l) => (l.item.discount ? `${num(l.item.discount)}%` : '') });
        if (showTax) cols.push({ label: 'Tax', w: 40, align: 'right', get: (l) => `${num(l.rate)}%` });
        cols.push({ label: 'Amount', w: 84, align: 'right', get: (l) => money(l.net) });
      }
    }
    const flex = W - 2 * M - cols.reduce((s, c) => s + c.w, 0);
    const descCol = cols.find((c) => c.w === 0)!;
    descCol.w = Math.max(120, flex);
    const header = () => {
      page.drawRectangle({ x: M, y: y - 20, width: W - 2 * M, height: 20, color: accent });
      let x = M + 6;
      for (const c of cols) { text(c.label, c.align === 'right' ? x + c.w - 12 : x, y - 13.5, { size: 8, bold: true, color: L.rgb(1, 1, 1), align: c.align }); x += c.w; }
      y -= 26;
    };
    header();
    t.lines.forEach((l, i) => {
      const descLines = wrap(l.item.description, f.r, 9.5, descCol.w - 14);
      const detLines = l.item.details ? wrap(l.item.details, f.r, 8, descCol.w - 14) : [];
      const h = descLines.length * 12 + detLines.length * 10.5 + 8;
      if (y - h < M + 40) { newPage(); header(); }
      if (i % 2 === 1) page.drawRectangle({ x: M, y: y - h + 6, width: W - 2 * M, height: h, color: soft });
      let x = M + 6;
      for (const c of cols) {
        if (c === descCol) {
          descLines.forEach((s, k) => text(s, x, y - 4 - k * 12));
          detLines.forEach((s, k) => text(s, x, y - 4 - descLines.length * 12 - k * 10.5, { size: 8, color: muted }));
        } else text(c.get(l, i), c.align === 'right' ? x + c.w - 12 : x, y - 4, { align: c.align, maxW: c.w - 8 });
        x += c.w;
      }
      y -= h;
    });
    page.drawLine({ start: { x: M, y: y + 4 }, end: { x: W - M, y: y + 4 }, thickness: 0.8, color: line });
    y -= 10;

    // ---- totals
    const rows: [string, string, boolean?][] = [];
    if (priced) {
      const showSub = t.discount || t.taxes.length || t.shipping || t.paid;
      if (showSub) rows.push(['Subtotal', money(t.subtotal)]);
      if (t.discount) rows.push([a.discount_percent ? `Discount ${num(a.discount_percent)}%` : 'Discount', `−${money(t.discount)}`]);
      if (a.tax_inclusive && t.taxes.length) rows.push(['Taxable amount', money(t.taxable)]);
      for (const tx of t.taxes) rows.push([`${tx.name}${a.tax_inclusive ? ' (included)' : ''}`, money(tx.amount)]);
      if (t.shipping) rows.push(['Shipping', money(t.shipping)]);
      rows.push([type === 'credit_note' ? 'Total credit' : type === 'expense_report' ? 'Total expenses' : 'Total', money(t.total), true]);
      if (t.paid && type !== 'receipt') rows.push([type === 'expense_report' ? 'Advance received' : 'Paid', `−${money(t.paid)}`]);
      if (type === 'receipt') rows.push(['Amount paid', money(t.paid), true]);
      else if (t.paid) rows.push([type === 'expense_report' ? 'Reimbursement due' : 'Balance due', money(t.due), true]);
    } else rows.push(['Total items', num(t.lines.reduce((s, l) => s + l.item.quantity, 0)), true]);
    const needH = rows.length * 17 + 20;
    if (y - needH < M + 30) newPage();
    const tx0 = W - M - 230;
    for (const [k, v, strong] of rows) {
      if (strong) page.drawRectangle({ x: tx0 - 8, y: y - 6, width: W - M - tx0 + 8, height: 19, color: soft });
      text(k, tx0, y, { bold: strong, color: strong ? ink : muted });
      text(v, W - M - 6, y, { bold: strong, align: 'right', size: strong ? 10.5 : 9.5, color: strong ? accent : ink });
      y -= 19;
    }
    if (words && priced) {
      y -= 6;
      const w = wrap(`Amount in words: ${amountInWords(type === 'receipt' ? t.paid : t.total, cur, digits)}`, f.r, 8.5, W - 2 * M);
      for (const s of w) { text(s, M, y, { size: 8.5, color: muted }); y -= 11; }
    }
    if (type === 'receipt' || (t.paid && t.due <= 0 && priced)) {
      // A "PAID" stamp near the totals.
      const s = 'PAID';
      const sz = 26;
      const sw = f.b.widthOfTextAtSize(s, sz);
      page.drawRectangle({ x: M + 10, y: y + 30, width: sw + 20, height: sz + 8, borderColor: L.rgb(0.09, 0.6, 0.3), borderWidth: 2, rotate: L.degrees(8), borderOpacity: 0.8 });
      page.drawText(s, { x: M + 20, y: y + 38, size: sz, font: f.b, color: L.rgb(0.09, 0.6, 0.3), rotate: L.degrees(8), opacity: 0.8 });
    }
    y -= 14;

    // ---- payment, notes, terms, signature
    const section = async (title: string, body: string) => {
      const lines = wrap(body, f.r, 9, W - 2 * M - (qr ? 110 : 0));
      if (y - (lines.length * 11.5 + 18) < M + 20) newPage();
      text(title.toUpperCase(), M, y, { size: 7.5, bold: true, color: muted });
      y -= 13;
      for (const s of lines) { text(s, M, y, { size: 9 }); y -= 11.5; }
      y -= 10;
    };
    let qr: PDFImage | undefined;
    let qrLabel = '';
    if (a.payment?.upi_id || a.payment?.link) {
      const QR = (await import('qrcode')).default;
      let payload = a.payment.link ?? '';
      if (a.payment.upi_id) {
        if (cur !== 'INR') throw new Error('UPI payments are in INR; set currency to INR or use payment.link.');
        const amt = (type === 'receipt' ? 0 : t.due).toFixed(2);
        payload = `upi://pay?pa=${encodeURIComponent(a.payment.upi_id)}&pn=${encodeURIComponent(a.from.name)}&am=${amt}&cu=INR${a.number ? `&tn=${encodeURIComponent(a.number)}` : ''}`;
        qrLabel = `Scan to pay ${money(t.due)} with any UPI app`;
      } else qrLabel = 'Scan to pay online';
      qr = await doc.embedPng(await QR.toBuffer(payload, { margin: 1, width: 320, errorCorrectionLevel: 'M' }));
    }
    const payText = [a.payment?.details, a.payment?.upi_id ? `UPI: ${a.payment.upi_id}` : undefined, a.payment?.link].filter(Boolean).join('\n');
    if (payText || qr) {
      if (y - 110 < M + 20) newPage();
      const top = y;
      if (payText) await section(type === 'purchase_order' ? 'Delivery & payment' : 'Payment details', payText);
      if (qr) {
        const size = 88;
        page.drawImage(qr, { x: W - M - size, y: top - size, width: size, height: size });
        wrap(qrLabel, f.r, 7.5, 110).forEach((s, k) => text(s, W - M - size / 2, top - size - 10 - k * 9, { size: 7.5, color: muted, align: 'center' }));
        y = Math.min(y, top - size - 26);
      }
    }
    qr = undefined;
    if (a.notes) await section('Notes', a.notes);
    if (a.terms) await section('Terms', a.terms);
    if (a.signature_file) {
      const img = await embedImage(a.signature_file);
      const s = Math.min(140 / img.width, 50 / img.height);
      if (y - 80 < M) newPage();
      page.drawImage(img, { x: W - M - 160, y: y - img.height * s, width: img.width * s, height: img.height * s });
      page.drawLine({ start: { x: W - M - 160, y: y - img.height * s - 4 }, end: { x: W - M, y: y - img.height * s - 4 }, thickness: 0.6, color: muted });
      text(`Authorised signatory, ${a.from.name}`, W - M - 160, y - img.height * s - 15, { size: 8, color: muted, maxW: 160 });
    }

    // ---- footer on every page
    pages.forEach((p, i) => {
      page = p;
      p.drawLine({ start: { x: M, y: 32 }, end: { x: W - M, y: 32 }, thickness: 0.5, color: line });
      text([a.from.name, a.number].filter(Boolean).join(' · '), M, 20, { size: 7.5, color: muted });
      if (pages.length > 1) text(`Page ${i + 1} of ${pages.length}`, W - M, 20, { size: 7.5, color: muted, align: 'right' });
    });
    doc.setTitle(`${TITLES[type]}${a.number ? ` ${a.number}` : ''} — ${a.from.name}`);
    doc.setAuthor(a.from.name);
    doc.setProducer('getmcp (getmcp.sh)');
    doc.setCreator('getmcp business_document');
    const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const outPath = a.output_file ? expandPath(a.output_file) : expandPath(`${process.cwd()}/${slug(TITLES[type])}${a.number ? `-${slug(a.number)}` : ''}.pdf`);
    const r = writePdfBytes(await serializePdf(doc), outPath.toLowerCase().endsWith('.pdf') ? outPath : `${outPath}.pdf`, a.overwrite);
    const summary = priced
      ? [`Subtotal ${money(t.subtotal)}`, ...(t.discount ? [`discount −${money(t.discount)}`] : []), ...t.taxes.map((x) => `${x.name} ${money(x.amount)}`), ...(t.shipping ? [`shipping ${money(t.shipping)}`] : []), `total ${money(t.total)}`, ...(t.paid ? [`paid ${money(t.paid)}`] : []), ...(t.paid && type !== 'receipt' ? [`due ${money(t.due)}`] : [])].join(' · ')
      : `${t.lines.length} line${t.lines.length === 1 ? '' : 's'}`;
    return {
      text: `${TITLES[type]}${a.number ? ` ${a.number}` : ''} → ${r.out} (${pages.length} page${pages.length === 1 ? '' : 's'}, ${humanBytes(r.bytes)})\n${summary}${due ? `\nDue ${df.format(due)}` : ''}`,
      data: { output_file: r.out, subtotal: t.subtotal, discount: t.discount, taxes: t.taxes, shipping: t.shipping, total: t.total, paid: t.paid, due: t.due, currency: cur },
    };
  },
});

export const BUSINESS_TOOLS = [businessCalc, businessDocument];
