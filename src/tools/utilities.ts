import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { defineTool, type ToolResult } from '../registry.js';
import { fmt, writeOutputFile } from '../lib/io.js';

// ---------------------------------------------------------------- mathjs (sandboxed)

type MathJs = import('mathjs').MathJsInstance;
let mathPromise: Promise<MathJs> | undefined;

/**
 * A private mathjs instance with a few extra units, then locked down: functions that could
 * define code or mutate the instance are replaced so that user expressions cannot reach them.
 */
function getMath(): Promise<MathJs> {
  mathPromise ??= (async () => {
    const m = await import('mathjs');
    const math = m.create(m.all, { number: 'number', precision: 64 });
    const extra: Record<string, string> = {
      nmi: '1852 m',
      tsp: '4.92892159375 mL',
      tbsp: '14.78676478125 mL',
      mph: '1 mi/h',
      kph: '1 km/h',
      knot: '1852 m/h',
      kcal: '4184 J',
      cal: '4.184 J',
    };
    for (const [name, def] of Object.entries(extra)) {
      try {
        math.createUnit(name, def);
      } catch {
        /* already defined in this mathjs version */
      }
    }
    const blocked = (name: string) => () => {
      throw new Error(`${name} is disabled in getmcp calculations.`);
    };
    const evaluate = math.evaluate.bind(math);
    math.import(
      Object.fromEntries(['import', 'createUnit', 'evaluate', 'parse', 'simplify', 'derivative', 'resolve', 'reviver', 'compile', 'config', 'chain'].map((n) => [n, blocked(n)])),
      { override: true },
    );
    // Keep a working evaluate for our own calls only.
    (math as unknown as { safeEvaluate: typeof evaluate }).safeEvaluate = evaluate;
    return math;
  })();
  return mathPromise;
}

function safeEval(math: MathJs, expr: string, scope?: Record<string, unknown>): unknown {
  return (math as unknown as { safeEvaluate: (e: string, s?: Record<string, unknown>) => unknown }).safeEvaluate(expr, scope ?? {});
}

const UNIT_ALIASES: Record<string, string> = {
  c: 'degC', '°c': 'degC', celsius: 'degC',
  f: 'degF', '°f': 'degF', fahrenheit: 'degF',
  kelvin: 'K', k: 'K',
  'km/hr': 'km/h', kmh: 'km/h', kmph: 'km/h',
  lbs: 'lb', pounds: 'lb', pound: 'lb', ounces: 'oz', ounce: 'oz',
  miles: 'mi', mile: 'mi', feet: 'ft', foot: 'ft', inches: 'in', inch: 'in', yards: 'yd',
  meters: 'm', metres: 'm', meter: 'm', metre: 'm', kilometers: 'km', kilometres: 'km',
  litres: 'L', liters: 'L', litre: 'L', liter: 'L', l: 'L', ml: 'mL',
  mpg: 'mi/gallon', gallons: 'gallon', gal: 'gallon', cups: 'cup', knots: 'knot', kn: 'knot',
  kb: 'kB', bytes: 'B', byte: 'B', bits: 'b', bit: 'b',
  hr: 'h', hrs: 'h', hours: 'h', hour: 'h', mins: 'min', minutes: 'min', secs: 's', seconds: 's',
  days: 'day', weeks: 'week', months: 'month', years: 'year', yr: 'year',
  sqm: 'm2', 'm²': 'm2', 'km²': 'km2', 'cm²': 'cm2', ha: 'hectare', acres: 'acre', 'ft²': 'sqft',
  'm³': 'm3', cc: 'cm3', degrees: 'deg', degree: 'deg', radians: 'rad',
  tonnes: 'tonne', t: 'tonne', tons: 'ton',
};

function normalizeUnit(u: string): string {
  const t = u.trim();
  return UNIT_ALIASES[t] ?? UNIT_ALIASES[t.toLowerCase()] ?? t;
}

const UNIT_FAMILIES: string[][] = [
  ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi', 'nmi'],
  ['mg', 'g', 'kg', 'tonne', 'oz', 'lb', 'stone', 'ton'],
  ['degC', 'degF', 'K'],
  ['mL', 'L', 'm3', 'tsp', 'tbsp', 'cup', 'floz', 'pint', 'quart', 'gallon'],
  ['cm2', 'm2', 'km2', 'hectare', 'acre', 'sqft', 'sqmi'],
  ['m/s', 'km/h', 'mph', 'knot'],
  ['s', 'min', 'h', 'day', 'week', 'month', 'year'],
  ['b', 'B', 'kB', 'MB', 'GB', 'TB', 'KiB', 'MiB', 'GiB', 'TiB'],
  ['J', 'kJ', 'cal', 'kcal', 'Wh', 'kWh', 'BTU'],
  ['Pa', 'kPa', 'bar', 'psi', 'atm', 'mmHg'],
  ['W', 'kW', 'hp'],
  ['deg', 'rad', 'grad'],
];

function numOf(u: import('mathjs').Unit, unit: string): number {
  return u.toNumber(unit);
}

export const unitConvert = defineTool({
  name: 'unit_convert',
  title: 'Convert units',
  category: 'utilities',
  description:
    'Convert between units: length, mass, temperature, volume (incl. cooking: tsp, tbsp, cup), area, speed, time, data size (kB vs KiB), energy, pressure, power, angle, and compound units such as kg/m3 or mi/gallon. Leave "to" empty to see the value in every common unit of the same kind. Plain names work too ("celsius", "miles", "lbs").',
  input: {
    value: z.number().describe('The amount to convert.'),
    from: z.string().describe('Source unit, e.g. "km", "degF", "lb", "GiB", "mi/h".'),
    to: z.union([z.string(), z.array(z.string())]).optional().describe('Target unit, or a list of them. Omit for all common units of that kind.'),
    precision: z.number().int().min(0).max(15).default(6).describe('Maximum decimal places.'),
  },
  example: { value: 5, from: 'km', to: ['mi', 'ft'], precision: 4 },
  async run(args) {
    const math = await getMath();
    const from = normalizeUnit(args.from);
    let u: import('mathjs').Unit;
    try {
      u = math.unit(args.value, from);
    } catch {
      throw new Error(`Unknown unit "${args.from}". Examples: m, km, mi, ft, kg, lb, degC, degF, L, gallon, km/h, mph, GB, GiB, kWh, psi.`);
    }
    let targets: string[];
    if (args.to !== undefined && (typeof args.to === 'string' ? args.to.trim() : args.to.length)) {
      targets = (typeof args.to === 'string' ? [args.to] : args.to).map(normalizeUnit);
    } else {
      const family = UNIT_FAMILIES.find((f) => f.some((c) => {
        try {
          return math.unit(c).equalBase(u);
        } catch {
          return false;
        }
      }));
      if (!family) throw new Error(`No common units are listed for "${args.from}". Pass "to" with the unit you want.`);
      targets = family.filter((c) => c !== from);
    }
    const rows: string[] = [];
    const data: Record<string, number> = {};
    for (const t of targets) {
      let n: number;
      try {
        n = numOf(u, t);
      } catch (e) {
        if (/unknown|not found/i.test((e as Error).message)) throw new Error(`Unknown unit "${t}".`);
        throw new Error(`Cannot convert ${args.from} to ${t}: they measure different things.`);
      }
      data[t] = n;
      rows.push(`${fmt(n, args.precision)} ${t}`);
    }
    const head = `${fmt(args.value, args.precision)} ${from} =`;
    return { text: rows.length === 1 ? `${head} ${rows[0]}` : `${head}\n${rows.map((r) => `  ${r}`).join('\n')}`, data };
  },
});

export const calculate = defineTool({
  name: 'calculate',
  title: 'Calculator',
  category: 'utilities',
  description:
    'Evaluate math exactly instead of guessing: arithmetic, percentages, powers, roots, trig (sin(30 deg)), logs, factorials, combinatorics (combinations(10,3)), matrices, complex numbers, statistics (mean, median, std), bignumber-free unit math ("3 ft + 20 cm to m"), and multi-line scripts with variables (one statement per line). Code definition and imports are disabled.',
  input: {
    expression: z.string().describe('Expression(s). Separate statements with new lines or ";". Example: "r = 3\\npi * r^2".'),
    variables: z.record(z.string(), z.number()).default({}).describe('Variables to use, e.g. {"x": 2}.'),
    precision: z.number().int().min(1).max(64).default(14).describe('Significant digits in the result.'),
  },
  example: { expression: 'r = 3\npi * r^2\n15% * 80', variables: {}, precision: 10 },
  async run(args) {
    const math = await getMath();
    const statements = args.expression.split(/\n|;/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
    if (!statements.length) throw new Error('Give an expression to evaluate.');
    // "15% of 80" and "15% * 80" read naturally; mathjs treats "%" after a number as /100 only in some forms.
    const prep = (s: string) => s.replace(/(\d+(?:\.\d+)?)\s*%\s*of\s+/gi, '($1/100) * ').replace(/(\d+(?:\.\d+)?)\s*%(?=\s*[*×])/g, '($1/100)');
    const scope: Record<string, unknown> = { ...args.variables };
    const lines: string[] = [];
    const results: string[] = [];
    for (const s of statements) {
      let r: unknown;
      try {
        r = safeEval(math, prep(s), scope);
      } catch (e) {
        throw new Error(`Could not evaluate "${s}": ${(e as Error).message}`);
      }
      if (typeof r === 'function') throw new Error('Defining functions is disabled.');
      const out = math.format(r as never, { precision: args.precision });
      results.push(out);
      lines.push(statements.length > 1 ? `${s}  →  ${out}` : out);
    }
    return { text: lines.join('\n'), data: { results, result: results[results.length - 1] } };
  },
});

// ---------------------------------------------------------------- finance

const money = (n: number) => (Number.isInteger(Math.round(n * 100) / 100) ? fmt(n, 2) : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

const financeOps = [
  'compound_interest', 'simple_interest', 'loan', 'sip', 'cagr', 'inflation', 'rule_of_72', 'savings_goal',
  'roi', 'vat', 'discount', 'markup', 'tip', 'split', 'percentage', 'unit_price', 'fuel_cost', 'electricity_cost',
] as const;

export const financeCalc = defineTool({
  name: 'finance_calc',
  title: 'Finance calculators',
  category: 'utilities',
  description: [
    'Money math with exact formulas. Ops and the fields they use:',
    'compound_interest (amount, rate, years, compounds_per_year, monthly_contribution) · simple_interest (amount, rate, years)',
    'loan — EMI / mortgage payment with yearly schedule (amount, rate, years, down_payment) · sip — monthly investment growth (monthly_contribution, rate, years)',
    'cagr (amount = start, target = end, years) · inflation — future cost and lost purchasing power (amount, rate, years) · rule_of_72 (rate)',
    'savings_goal — monthly saving needed (target, rate, years, amount = already saved) · roi (amount = cost, target = final value, years optional)',
    'vat — add or remove tax (amount, rate, mode add|remove) · discount (amount, rate, rate2 for stacked) · markup (amount = cost, rate)',
    'tip (amount, rate, people) · split (amount, people, rate = tip %) · percentage (amount, target: what % / change / of)',
    'unit_price (items: [{label, price, quantity}]) · fuel_cost (distance, efficiency, efficiency_unit, price) · electricity_cost (watts, hours_per_day, price, days).',
    'Rates are percentages (7 means 7%).',
  ].join(' '),
  input: {
    op: z.enum(financeOps),
    amount: z.number().optional().describe('Principal, price, bill or starting value.'),
    target: z.number().optional().describe('End value or goal.'),
    rate: z.number().optional().describe('Percentage rate (annual for interest).'),
    rate2: z.number().optional().describe('Second percentage, e.g. a stacked discount.'),
    years: z.number().optional(),
    compounds_per_year: z.number().int().positive().default(12),
    monthly_contribution: z.number().default(0),
    down_payment: z.number().default(0),
    people: z.number().int().positive().default(1),
    mode: z.enum(['add', 'remove']).default('add').describe('vat: add tax to a net price, or remove it from a gross price.'),
    items: z.array(z.object({ label: z.string(), price: z.number(), quantity: z.number().positive() })).default([]),
    distance: z.number().optional(),
    efficiency: z.number().optional().describe('fuel_cost: km per litre, L/100km, or miles per gallon.'),
    efficiency_unit: z.enum(['km_per_l', 'l_per_100km', 'mpg_us', 'mpg_uk']).default('km_per_l'),
    price: z.number().optional().describe('Price per litre/gallon (fuel) or per kWh (electricity).'),
    watts: z.number().optional(),
    hours_per_day: z.number().optional(),
    days: z.number().default(30),
    currency: z.string().default('').describe('Symbol or code to show, e.g. "$" or "INR".'),
  },
  example: { op: 'loan', amount: 300000, rate: 6.5, years: 30, compounds_per_year: 12, monthly_contribution: 0, down_payment: 60000, people: 1, mode: 'add', items: [], efficiency_unit: 'km_per_l', days: 30, currency: '$' },
  run(a) {
    const need = <K extends keyof typeof a>(...keys: K[]) => {
      const missing = keys.filter((k) => a[k] === undefined);
      if (missing.length) throw new Error(`${a.op} needs: ${missing.join(', ')}.`);
    };
    const c = a.currency;
    const m = (n: number) => (c.length <= 1 ? `${n < 0 ? '-' : ''}${c}${money(Math.abs(n))}` : `${money(n)} ${c}`);
    const r = (a.rate ?? 0) / 100;
    const out = (lines: string[], data: Record<string, unknown>): ToolResult => ({ text: lines.join('\n'), data });

    switch (a.op) {
      case 'compound_interest': {
        need('amount', 'rate', 'years');
        const n = a.compounds_per_year;
        const P = a.amount!, t = a.years!;
        const growth = Math.pow(1 + r / n, n * t);
        const fromPrincipal = P * growth;
        // Monthly contributions at month end, with the effective monthly rate of the compounding schedule.
        const mr = Math.pow(1 + r / n, n / 12) - 1;
        const months = Math.round(t * 12);
        const fromContrib = a.monthly_contribution ? (mr === 0 ? a.monthly_contribution * months : a.monthly_contribution * ((Math.pow(1 + mr, months) - 1) / mr)) : 0;
        const total = fromPrincipal + fromContrib;
        const invested = P + a.monthly_contribution * months;
        return out([
          `Future value: ${m(total)}`,
          `Invested: ${m(invested)}  ·  Interest earned: ${m(total - invested)}`,
          `Effective annual rate: ${fmt((Math.pow(1 + r / n, n) - 1) * 100, 3)}%  (compounded ${n}×/year)`,
        ], { future_value: total, invested, interest: total - invested });
      }
      case 'simple_interest': {
        need('amount', 'rate', 'years');
        const i = a.amount! * r * a.years!;
        return out([`Interest: ${m(i)}`, `Total: ${m(a.amount! + i)}`], { interest: i, total: a.amount! + i });
      }
      case 'loan': {
        need('amount', 'rate', 'years');
        const P = a.amount! - a.down_payment;
        if (P <= 0) throw new Error('The down payment covers the whole amount.');
        const n = Math.round(a.years! * 12);
        const mr = r / 12;
        const pay = mr === 0 ? P / n : (P * mr) / (1 - Math.pow(1 + mr, -n));
        const total = pay * n;
        const lines = [
          `Monthly payment (EMI): ${m(pay)}`,
          `Loan: ${m(P)}${a.down_payment ? ` (after ${m(a.down_payment)} down)` : ''} over ${n} months at ${a.rate}%`,
          `Total paid: ${m(total)}  ·  Total interest: ${m(total - P)}`,
          '',
          'Year | Principal paid | Interest paid | Balance',
        ];
        let bal = P;
        const schedule: { year: number; principal: number; interest: number; balance: number }[] = [];
        for (let y = 1; y <= Math.ceil(n / 12); y++) {
          let pp = 0, ip = 0;
          for (let k = 0; k < 12 && (y - 1) * 12 + k < n; k++) {
            const int = bal * mr;
            const prin = Math.min(pay - int, bal);
            bal -= prin; pp += prin; ip += int;
          }
          schedule.push({ year: y, principal: pp, interest: ip, balance: Math.max(bal, 0) });
        }
        const show = schedule.length > 12 ? [...schedule.slice(0, 5), null, ...schedule.slice(-3)] : schedule;
        for (const s of show) lines.push(s ? `${s.year} | ${m(s.principal)} | ${m(s.interest)} | ${m(s.balance)}` : '… | … | … | …');
        return out(lines, { monthly_payment: pay, total_paid: total, total_interest: total - P, schedule });
      }
      case 'sip': {
        need('rate', 'years');
        if (!a.monthly_contribution) throw new Error('sip needs monthly_contribution.');
        const mr = r / 12, n = Math.round(a.years! * 12);
        // Contributions at the start of each month (the usual SIP convention).
        const fv = mr === 0 ? a.monthly_contribution * n : a.monthly_contribution * ((Math.pow(1 + mr, n) - 1) / mr) * (1 + mr);
        const inv = a.monthly_contribution * n;
        return out([`Future value: ${m(fv)}`, `Invested: ${m(inv)}  ·  Gains: ${m(fv - inv)}`], { future_value: fv, invested: inv, gains: fv - inv });
      }
      case 'cagr': {
        need('amount', 'target', 'years');
        const g = Math.pow(a.target! / a.amount!, 1 / a.years!) - 1;
        return out([`CAGR: ${fmt(g * 100, 3)}% per year`, `Total growth: ${fmt((a.target! / a.amount! - 1) * 100, 2)}%`], { cagr_percent: g * 100 });
      }
      case 'inflation': {
        need('amount', 'rate', 'years');
        const fut = a.amount! * Math.pow(1 + r, a.years!);
        const worth = a.amount! / Math.pow(1 + r, a.years!);
        return out([
          `${m(a.amount!)} of goods today will cost ${m(fut)} in ${a.years} years at ${a.rate}% inflation.`,
          `${m(a.amount!)} kept as cash will buy what ${m(worth)} buys today (−${fmt((1 - worth / a.amount!) * 100, 2)}%).`,
        ], { future_cost: fut, purchasing_power: worth });
      }
      case 'rule_of_72': {
        need('rate');
        const exact = Math.log(2) / Math.log(1 + r);
        return out([`Money doubles in about ${fmt(72 / a.rate!, 2)} years (rule of 72).`, `Exact, with annual compounding: ${fmt(exact, 2)} years.`], { rule_of_72: 72 / a.rate!, exact });
      }
      case 'savings_goal': {
        need('target', 'years');
        const n = Math.round(a.years! * 12), mr = r / 12;
        const have = (a.amount ?? 0) * Math.pow(1 + mr, n);
        const gap = a.target! - have;
        const monthly = gap <= 0 ? 0 : mr === 0 ? gap / n : (gap * mr) / (Math.pow(1 + mr, n) - 1);
        return out([
          gap <= 0 ? `Your current savings already reach ${m(a.target!)} — no monthly saving needed.` : `Save ${m(monthly)} per month for ${n} months to reach ${m(a.target!)}.`,
          a.amount ? `Your ${m(a.amount)} grows to ${m(have)} by then.` : '',
        ].filter(Boolean), { monthly });
      }
      case 'roi': {
        need('amount', 'target');
        const roi = (a.target! - a.amount!) / a.amount!;
        const lines = [`ROI: ${fmt(roi * 100, 2)}%  (gain ${m(a.target! - a.amount!)})`];
        if (a.years) lines.push(`Annualised: ${fmt((Math.pow(1 + roi, 1 / a.years) - 1) * 100, 2)}% per year`);
        return out(lines, { roi_percent: roi * 100 });
      }
      case 'vat': {
        need('amount', 'rate');
        const [net, gross] = a.mode === 'add' ? [a.amount!, a.amount! * (1 + r)] : [a.amount! / (1 + r), a.amount!];
        return out([`Net: ${m(net)}`, `Tax (${a.rate}%): ${m(gross - net)}`, `Gross: ${m(gross)}`], { net, tax: gross - net, gross });
      }
      case 'discount': {
        need('amount', 'rate');
        let price = a.amount! * (1 - r);
        if (a.rate2 !== undefined) price *= 1 - a.rate2 / 100;
        const eff = (1 - price / a.amount!) * 100;
        return out([`Final price: ${m(price)}`, `You save: ${m(a.amount! - price)}${a.rate2 !== undefined ? `  (effective ${fmt(eff, 2)}% off, not ${a.rate! + a.rate2}%)` : ''}`], { price, saved: a.amount! - price });
      }
      case 'markup': {
        need('amount', 'rate');
        const price = a.amount! * (1 + r);
        return out([`Selling price: ${m(price)}`, `Profit: ${m(price - a.amount!)}  ·  Margin: ${fmt(((price - a.amount!) / price) * 100, 2)}%`], { price, margin_percent: ((price - a.amount!) / price) * 100 });
      }
      case 'tip':
      case 'split': {
        need('amount');
        const tip = a.amount! * r;
        const total = a.amount! + tip;
        return out([
          `Tip (${a.rate ?? 0}%): ${m(tip)}`,
          `Total: ${m(total)}`,
          ...(a.people > 1 ? [`Each of ${a.people} pays: ${m(total / a.people)}`] : []),
        ], { tip, total, per_person: total / a.people });
      }
      case 'percentage': {
        need('amount', 'target');
        const A = a.amount!, B = a.target!;
        return out([
          `${fmt(A)} is ${fmt((A / B) * 100, 4)}% of ${fmt(B)}`,
          `${fmt(A)}% of ${fmt(B)} is ${fmt((A / 100) * B, 4)}`,
          `Change from ${fmt(A)} to ${fmt(B)}: ${B - A >= 0 ? '+' : ''}${fmt(((B - A) / A) * 100, 4)}%`,
        ], { part_of_whole: (A / B) * 100, percent_of: (A / 100) * B, change: ((B - A) / A) * 100 });
      }
      case 'unit_price': {
        if (!a.items.length) throw new Error('unit_price needs items: [{label, price, quantity}].');
        const rows = a.items.map((i) => ({ ...i, unit: i.price / i.quantity })).sort((x, y) => x.unit - y.unit);
        const best = rows[0]!;
        return out([
          ...rows.map((x) => `${x.label}: ${c.length <= 1 ? c : ''}${fmt(x.unit, 6)}${c.length > 1 ? ` ${c}` : ''} per unit${x === best ? '  ← best value' : `  (+${fmt((x.unit / best.unit - 1) * 100, 1)}%)`}`),
        ], { items: rows });
      }
      case 'fuel_cost': {
        need('distance', 'efficiency', 'price');
        const d = a.distance!, e = a.efficiency!;
        const fuel = a.efficiency_unit === 'km_per_l' ? d / e : a.efficiency_unit === 'l_per_100km' ? (d * e) / 100 : d / e;
        const unit = a.efficiency_unit.startsWith('mpg') ? (a.efficiency_unit === 'mpg_us' ? 'US gal' : 'UK gal') : 'L';
        return out([`Fuel needed: ${fmt(fuel, 2)} ${unit}`, `Cost: ${m(fuel * a.price!)}`, a.people > 1 ? `Each of ${a.people}: ${m((fuel * a.price!) / a.people)}` : ''].filter(Boolean), { fuel, cost: fuel * a.price! });
      }
      case 'electricity_cost': {
        need('watts', 'hours_per_day', 'price');
        const kwhDay = (a.watts! * a.hours_per_day!) / 1000;
        return out([
          `Energy: ${fmt(kwhDay, 3)} kWh/day · ${fmt(kwhDay * a.days, 2)} kWh over ${a.days} days · ${fmt(kwhDay * 365, 1)} kWh/year`,
          `Cost: ${m(kwhDay * a.price!)} per day · ${m(kwhDay * a.days * a.price!)} per ${a.days} days · ${m(kwhDay * 365 * a.price!)} per year`,
        ], { kwh_per_day: kwhDay, cost_per_day: kwhDay * a.price! });
      }
    }
  },
});

// ---------------------------------------------------------------- dates

function parseDate(s: string | undefined, label = 'date'): Date {
  if (!s || /^(now|today|tomorrow|yesterday)$/i.test(s.trim())) {
    const d = new Date();
    if (s && !/now/i.test(s)) d.setHours(0, 0, 0, 0);
    if (s && /tomorrow/i.test(s)) d.setDate(d.getDate() + 1);
    if (s && /yesterday/i.test(s)) d.setDate(d.getDate() - 1);
    return d;
  }
  const t = s.trim();
  if (/^-?\d{9,13}$/.test(t)) return new Date(t.length > 11 ? Number(t) : Number(t) * 1000);
  // A plain date is a local calendar date, not UTC midnight.
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(t);
  if (Number.isNaN(d.getTime())) throw new Error(`Cannot read ${label} "${s}". Use ISO format like 2026-12-09 or 2026-12-09T14:30.`);
  return d;
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const pretty = (d: Date) => d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

function parseDuration(s: string): Record<string, number> {
  const out: Record<string, number> = {};
  const re = /([+-]?\s*\d+(?:\.\d+)?)\s*(years?|yrs?|y|months?|mos?|weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
  let hit = false;
  for (const [, n, u] of s.matchAll(re)) {
    hit = true;
    const k = /^y/i.test(u!) ? 'years' : /^mo/i.test(u!) ? 'months' : /^w/i.test(u!) ? 'weeks' : /^d/i.test(u!) ? 'days' : /^h/i.test(u!) ? 'hours' : /^m/i.test(u!) ? 'minutes' : 'seconds';
    out[k] = (out[k] ?? 0) + Number(n!.replace(/\s/g, ''));
  }
  if (!hit) throw new Error(`Cannot read the duration "${s}". Example: "3 weeks 2 days", "-90d", "1 year 6 months".`);
  return out;
}

function isWorkday(d: Date, weekend: number[], holidays: Set<string>) {
  return !weekend.includes(d.getDay()) && !holidays.has(ymd(d));
}

function countWorkdays(a: Date, b: Date, weekend: number[], holidays: Set<string>): number {
  const [s, e] = a <= b ? [a, b] : [b, a];
  const cur = new Date(s.getFullYear(), s.getMonth(), s.getDate());
  const end = new Date(e.getFullYear(), e.getMonth(), e.getDate());
  if ((end.getTime() - cur.getTime()) / 864e5 > 200_000) throw new Error('The range is too long to count working days.');
  let n = 0;
  while (cur <= end) {
    if (isWorkday(cur, weekend, holidays)) n++;
    cur.setDate(cur.getDate() + 1);
  }
  return n;
}

/** Interpret "2026-12-09 14:30" as wall-clock time in `tz`. */
async function wallClockIn(s: string, tz: string): Promise<Date> {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  if (!m) return parseDate(s);
  const { TZDate } = await import('@date-fns/tz');
  return new Date(new TZDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), tz).getTime());
}

function checkTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Unknown time zone "${tz}". Use IANA names like America/New_York, Europe/London, Asia/Kolkata, UTC.`);
  }
}

function inZone(d: Date, tz: string): string {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'shortOffset' }).format(d);
  return s;
}

export const dateCalc = defineTool({
  name: 'date_calc',
  title: 'Date and time calculator',
  category: 'utilities',
  description:
    'Date math without off-by-one mistakes. difference (from, to): years/months/days plus totals and working days. add (date, duration like "3 weeks 2 days" or "-90d"). working_days (from, to, holidays) and add_working_days (date, amount). info (date): weekday, ISO week, day of year, quarter, leap year. timezone (date with a wall-clock time, from_tz, to_tz list). age (date = birth date, to). countdown (to). Dates are ISO (2026-12-09), "today", "tomorrow", "yesterday" or "now".',
  input: {
    op: z.enum(['difference', 'add', 'working_days', 'add_working_days', 'info', 'timezone', 'age', 'countdown']),
    date: z.string().optional().describe('Start / subject date. Defaults to now.'),
    from: z.string().optional().describe('difference / working_days: start date.'),
    to: z.string().optional().describe('End date.'),
    duration: z.string().optional().describe('add: e.g. "1 year 2 months", "-3 weeks", "45d 6h".'),
    amount: z.number().int().optional().describe('add_working_days: number of working days (negative goes back).'),
    holidays: z.array(z.string()).default([]).describe('Dates (YYYY-MM-DD) that are not working days.'),
    weekend: z.array(z.number().int().min(0).max(6)).default([0, 6]).describe('Weekend days, 0 = Sunday … 6 = Saturday.'),
    from_tz: z.string().default('UTC').describe('timezone: zone the given time is in.'),
    to_tz: z.array(z.string()).default(['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Tokyo']).describe('timezone: zones to show.'),
  },
  example: { op: 'difference', from: '2026-01-01', to: '2026-12-25', holidays: [], weekend: [0, 6], from_tz: 'UTC', to_tz: ['UTC'] },
  async run(a) {
    const fns = await import('date-fns');
    const hol = new Set(a.holidays.map((h) => ymd(parseDate(h, 'holiday'))));
    switch (a.op) {
      case 'difference':
      case 'working_days': {
        const f = parseDate(a.from ?? a.date, 'from'), t = parseDate(a.to, 'to');
        const [s, e] = f <= t ? [f, t] : [t, f];
        const dur = fns.intervalToDuration({ start: s, end: e });
        if ((dur.months ?? 0) >= 12) {
          dur.years = (dur.years ?? 0) + Math.floor(dur.months! / 12);
          dur.months = dur.months! % 12;
        }
        const days = fns.differenceInCalendarDays(e, s);
        const work = countWorkdays(f, t, a.weekend, hol);
        if (a.op === 'working_days') return { text: `${work} working days from ${ymd(s)} to ${ymd(e)} (both included${hol.size ? `, ${hol.size} holiday(s) excluded` : ''}).`, data: { working_days: work } };
        const parts = (['years', 'months', 'days'] as const).filter((k) => dur[k]).map((k) => `${dur[k]} ${dur[k] === 1 ? k.slice(0, -1) : k}`);
        const ms = e.getTime() - s.getTime();
        return {
          text: [
            `${ymd(s)} → ${ymd(e)}${f > t ? ' (dates were reversed)' : ''}`,
            `${parts.join(', ') || '0 days'}`,
            `= ${days.toLocaleString('en-US')} days · ${fmt(days / 7, 2)} weeks · ${fmt(ms / 36e5, 2)} hours`,
            `Working days (both ends included): ${work}`,
          ].join('\n'),
          data: { days, weeks: days / 7, hours: ms / 36e5, working_days: work, ...dur },
        };
      }
      case 'add': {
        if (!a.duration) throw new Error('add needs duration, e.g. "3 weeks 2 days".');
        const d = parseDate(a.date);
        const dur = parseDuration(a.duration);
        const intPart = Object.fromEntries(Object.entries(dur).map(([k, v]) => [k, Math.trunc(v)]));
        let r = fns.add(d, intPart);
        // Fractions: turn the leftover of each unit into milliseconds (months use 30.4375 days, years 365.25).
        const msPer: Record<string, number> = { years: 365.25 * 864e5, months: 30.4375 * 864e5, weeks: 7 * 864e5, days: 864e5, hours: 36e5, minutes: 6e4, seconds: 1e3 };
        const extra = Object.entries(dur).reduce((acc, [k, v]) => acc + (v - Math.trunc(v)) * msPer[k]!, 0);
        if (extra) r = new Date(r.getTime() + extra);
        const hasTime = /T|:/.test(a.date ?? '') || dur.hours || dur.minutes || dur.seconds || extra;
        return { text: `${pretty(r)}${hasTime ? ` ${r.toTimeString().slice(0, 5)}` : ''}  (${ymd(r)})`, data: { result: r.toISOString(), date: ymd(r) } };
      }
      case 'add_working_days': {
        if (a.amount === undefined) throw new Error('add_working_days needs amount.');
        const d = parseDate(a.date);
        const cur = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const step = a.amount < 0 ? -1 : 1;
        let left = Math.abs(a.amount);
        if (left > 100_000) throw new Error('amount is too large.');
        while (left > 0) {
          cur.setDate(cur.getDate() + step);
          if (isWorkday(cur, a.weekend, hol)) left--;
        }
        return { text: `${Math.abs(a.amount)} working days ${step > 0 ? 'after' : 'before'} ${ymd(d)} is ${pretty(cur)} (${ymd(cur)}).`, data: { date: ymd(cur) } };
      }
      case 'info': {
        const d = parseDate(a.date);
        const y = d.getFullYear();
        const leap = fns.isLeapYear(d);
        const doy = fns.getDayOfYear(d);
        const lines = [
          `${pretty(d)}`,
          `ISO week ${fns.getISOWeek(d)} of ${fns.getISOWeekYear(d)} (${fns.getISOWeeksInYear(d)} weeks in that year)`,
          `Day ${doy} of ${leap ? 366 : 365} · ${(leap ? 366 : 365) - doy} days left in ${y}`,
          `Quarter Q${fns.getQuarter(d)} · ${leap ? 'Leap year' : 'Not a leap year'} · ${fns.getDaysInMonth(d)} days in this month`,
          `Unix time: ${Math.floor(d.getTime() / 1000)}`,
        ];
        return { text: lines.join('\n'), data: { iso_week: fns.getISOWeek(d), day_of_year: doy, quarter: fns.getQuarter(d), leap_year: leap } };
      }
      case 'timezone': {
        const src = checkTz(a.from_tz);
        const when = a.date ? await wallClockIn(a.date, src) : new Date();
        const zones = [src, ...a.to_tz.filter((z) => z !== src)].map(checkTz);
        const lines = zones.map((z) => `${z.padEnd(22)} ${inZone(when, z)}`);
        return { text: lines.join('\n'), data: { utc: when.toISOString() } };
      }
      case 'age': {
        const b = parseDate(a.date, 'birth date');
        const on = parseDate(a.to ?? 'today');
        if (b > on) throw new Error('The birth date is after the reference date.');
        const dur = fns.intervalToDuration({ start: b, end: on });
        let next = new Date(on.getFullYear(), b.getMonth(), b.getDate());
        if (next < new Date(on.getFullYear(), on.getMonth(), on.getDate())) next = new Date(on.getFullYear() + 1, b.getMonth(), b.getDate());
        const until = fns.differenceInCalendarDays(next, on);
        return {
          text: [
            `Age: ${dur.years ?? 0} years, ${dur.months ?? 0} months, ${dur.days ?? 0} days`,
            `= ${fns.differenceInCalendarDays(on, b).toLocaleString('en-US')} days · ${fns.differenceInCalendarWeeks(on, b).toLocaleString('en-US')} weeks`,
            `Born on a ${b.toLocaleDateString('en-US', { weekday: 'long' })}. ${until === 0 ? 'Birthday is today!' : `Next birthday in ${until} day${until === 1 ? '' : 's'} (${ymd(next)}).`}`,
          ].join('\n'),
          data: { years: dur.years ?? 0, months: dur.months ?? 0, days: dur.days ?? 0, days_to_birthday: until },
        };
      }
      case 'countdown': {
        const t = parseDate(a.to ?? a.date, 'to');
        const now = new Date();
        const ms = t.getTime() - now.getTime();
        const abs = Math.abs(ms);
        const d = Math.floor(abs / 864e5), h = Math.floor((abs % 864e5) / 36e5), mi = Math.floor((abs % 36e5) / 6e4);
        return { text: `${d} days, ${h} hours, ${mi} minutes ${ms >= 0 ? 'until' : 'since'} ${pretty(t)} (${fns.formatDistanceStrict(t, now, { addSuffix: true })}).`, data: { ms } };
      }
    }
  },
});

// ---------------------------------------------------------------- QR and barcodes

/**
 * Terminal preview with half-block characters, two module rows per text line. Light modules are
 * drawn as blocks, so the code scans on dark terminals (the usual case).
 */
function qrToBlocks(modules: { size: number; get(r: number, c: number): number | boolean }, margin: number): string {
  const n = modules.size + margin * 2;
  const dark = (r: number, c: number) => {
    const rr = r - margin, cc = c - margin;
    return rr >= 0 && cc >= 0 && rr < modules.size && cc < modules.size && !!modules.get(rr, cc);
  };
  const lines: string[] = [];
  for (let r = 0; r < n; r += 2) {
    let line = '';
    for (let c = 0; c < n; c++) {
      const top = !dark(r, c), bottom = r + 1 < n ? !dark(r + 1, c) : false;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function escWifi(s: string) {
  return s.replace(/([\\;,:"])/g, '\\$1');
}

export const qrCode = defineTool({
  name: 'qr_code',
  title: 'QR code generator',
  category: 'utilities',
  description:
    'Make a QR code as PNG or SVG file, SVG text, or a terminal preview. Content types: text, url, wifi (ssid, password, security, hidden — phones join the network when scanned), vcard contact, email, sms, phone, geo. PNG needs output_file.',
  input: {
    type: z.enum(['text', 'url', 'wifi', 'vcard', 'email', 'sms', 'phone', 'geo']).default('text'),
    content: z.string().optional().describe('text/url: the content. phone/sms: the number. email: the address.'),
    ssid: z.string().optional(),
    password: z.string().optional(),
    security: z.enum(['WPA', 'WEP', 'nopass']).default('WPA'),
    hidden: z.boolean().default(false),
    name: z.string().optional().describe('vcard: full name.'),
    phone: z.string().optional(),
    email: z.string().optional(),
    org: z.string().optional(),
    job_title: z.string().optional(),
    website: z.string().optional(),
    address: z.string().optional(),
    subject: z.string().optional(),
    message: z.string().optional().describe('email body or sms text.'),
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    format: z.enum(['png', 'svg', 'terminal']).default('svg').describe('png and svg are written to output_file; svg without output_file is returned as text.'),
    output_file: z.string().optional().describe('Where to save the image, e.g. ~/Desktop/wifi.png.'),
    overwrite: z.boolean().default(false),
    size: z.number().int().min(64).max(4096).default(512).describe('Image width in pixels (png).'),
    margin: z.number().int().min(0).max(20).default(2),
    error_correction: z.enum(['L', 'M', 'Q', 'H']).default('M').describe('Higher survives more damage (and a logo overlay) but is denser.'),
    dark: z.string().default('#000000'),
    light: z.string().default('#ffffff'),
  },
  example: { type: 'url', content: 'https://getmcp.sh', security: 'WPA', hidden: false, format: 'terminal', overwrite: false, size: 512, margin: 1, error_correction: 'L', dark: '#000000', light: '#ffffff' },
  async run(a) {
    let payload: string;
    const req = (v: string | undefined, what: string) => {
      if (!v) throw new Error(`A ${a.type} QR code needs ${what}.`);
      return v;
    };
    switch (a.type) {
      case 'text': payload = req(a.content, 'content'); break;
      case 'url': {
        const u = req(a.content, 'content (the URL)');
        payload = /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`;
        break;
      }
      case 'wifi':
        payload = `WIFI:T:${a.security};S:${escWifi(req(a.ssid, 'ssid'))};${a.security !== 'nopass' ? `P:${escWifi(req(a.password, 'password'))};` : ''}${a.hidden ? 'H:true;' : ''};`;
        break;
      case 'vcard': {
        const n = req(a.name, 'name');
        const parts = n.trim().split(/\s+/);
        const last = parts.length > 1 ? parts.pop()! : '';
        payload = ['BEGIN:VCARD', 'VERSION:3.0', `N:${last};${parts.join(' ')};;;`, `FN:${n}`,
          a.org && `ORG:${a.org}`, a.job_title && `TITLE:${a.job_title}`, a.phone && `TEL;TYPE=CELL:${a.phone}`,
          a.email && `EMAIL:${a.email}`, a.website && `URL:${a.website}`, a.address && `ADR:;;${a.address};;;;`, 'END:VCARD'].filter(Boolean).join('\n');
        break;
      }
      case 'email': {
        const q = new URLSearchParams();
        if (a.subject) q.set('subject', a.subject);
        if (a.message) q.set('body', a.message);
        payload = `mailto:${req(a.content ?? a.email, 'content (the address)')}${q.size ? `?${q.toString().replace(/\+/g, '%20')}` : ''}`;
        break;
      }
      case 'sms': payload = `SMSTO:${req(a.content ?? a.phone, 'content (the number)')}:${a.message ?? ''}`; break;
      case 'phone': payload = `tel:${req(a.content ?? a.phone, 'content (the number)').replace(/[^\d+]/g, '')}`; break;
      case 'geo':
        if (a.latitude === undefined || a.longitude === undefined) throw new Error('A geo QR code needs latitude and longitude.');
        payload = `geo:${a.latitude},${a.longitude}`;
        break;
    }
    const QR = (await import('qrcode')).default;
    const opts = { errorCorrectionLevel: a.error_correction, margin: a.margin, color: { dark: a.dark, light: a.light } };
    const qr = QR.create(payload, { errorCorrectionLevel: a.error_correction });
    const info = `QR code: version ${qr.version} (${qr.modules.size}×${qr.modules.size} modules), error correction ${a.error_correction}, ${payload.length} characters.`;
    if (a.format === 'terminal') {
      return { text: `${info}\n\n${qrToBlocks(qr.modules, a.margin)}`, data: { payload } };
    }
    if (a.format === 'png') {
      if (!a.output_file) throw new Error('PNG output needs output_file, e.g. "~/Desktop/qr.png". Use format "svg" to get the image as text.');
      const buf = await QR.toBuffer(payload, { ...opts, type: 'png', width: a.size });
      const path = writeOutputFile(a.output_file, buf, a.overwrite);
      return { text: `${info}\nSaved ${a.size}×${a.size} PNG to ${path}`, data: { output_file: path, payload } };
    }
    const svg = await QR.toString(payload, { ...opts, type: 'svg', width: a.size });
    if (a.output_file) {
      const path = writeOutputFile(a.output_file, svg, a.overwrite);
      return { text: `${info}\nSaved SVG to ${path}`, data: { output_file: path, payload } };
    }
    return { text: `${info}\n\n${svg}`, data: { svg, payload } };
  },
});

const BARCODES: Record<string, { bcid: string; hint: string }> = {
  code128: { bcid: 'code128', hint: 'any ASCII text' },
  code39: { bcid: 'code39', hint: 'A–Z, 0–9 and - . $ / + % space' },
  ean13: { bcid: 'ean13', hint: '12 digits (check digit added) or 13' },
  ean8: { bcid: 'ean8', hint: '7 digits or 8' },
  upca: { bcid: 'upca', hint: '11 digits or 12' },
  upce: { bcid: 'upce', hint: '7 or 8 digits starting with 0 or 1' },
  itf14: { bcid: 'itf14', hint: '13 digits or 14' },
  isbn: { bcid: 'isbn', hint: 'ISBN-13 like 978-1-56581-231-4' },
  datamatrix: { bcid: 'datamatrix', hint: 'any text' },
  pdf417: { bcid: 'pdf417', hint: 'any text' },
  aztec: { bcid: 'azteccode', hint: 'any text' },
};

export const barcode = defineTool({
  name: 'barcode',
  title: 'Barcode generator',
  category: 'utilities',
  description: `Make a barcode as a PNG or SVG file (SVG can also come back as text). Types: ${Object.entries(BARCODES).map(([k, v]) => `${k} (${v.hint})`).join(', ')}. EAN/UPC check digits are added when missing.`,
  input: {
    type: z.enum(Object.keys(BARCODES) as [string, ...string[]]).default('code128'),
    data: z.string().min(1).describe('What to encode.'),
    format: z.enum(['png', 'svg']).default('svg'),
    output_file: z.string().optional().describe('Where to save the image. Required for png.'),
    overwrite: z.boolean().default(false),
    scale: z.number().int().min(1).max(10).default(3),
    height: z.number().min(5).max(100).default(15).describe('Bar height in millimetres (linear codes).'),
    show_text: z.boolean().default(true).describe('Print the human-readable text under the bars.'),
  },
  example: { type: 'ean13', data: '590123412345', format: 'svg', overwrite: false, scale: 2, height: 10, show_text: true },
  async run(a) {
    const bwip = (await import('bwip-js')).default;
    const spec = BARCODES[a.type]!;
    const twoD = ['datamatrix', 'pdf417', 'aztec'].includes(a.type);
    // White background and a quiet zone: scanners need both, and transparent PNGs turn black on dark backgrounds.
    const opts = { bcid: spec.bcid, text: a.data, scale: a.scale, backgroundcolor: 'FFFFFF', paddingwidth: twoD ? 4 : 10, paddingheight: 4, ...(twoD ? {} : { height: a.height, includetext: a.show_text, textxalign: 'center' as const }) };
    const wrap = (e: unknown) => new Error(`Cannot make a ${a.type} barcode from "${a.data}": ${String((e as Error).message ?? e).replace(/^bwipp\.\w+#\d+:\s*/, '')}. Expected: ${spec.hint}.`);
    if (a.format === 'png') {
      if (!a.output_file) throw new Error('PNG output needs output_file. Use format "svg" to get the image as text.');
      let buf: Buffer;
      try {
        buf = await bwip.toBuffer(opts);
      } catch (e) {
        throw wrap(e);
      }
      const path = writeOutputFile(a.output_file, buf, a.overwrite);
      return { text: `Saved ${a.type} barcode (PNG, ${buf.length.toLocaleString('en-US')} bytes) to ${path}`, data: { output_file: path } };
    }
    let svg: string;
    try {
      svg = bwip.toSVG(opts);
    } catch (e) {
      throw wrap(e);
    }
    if (a.output_file) {
      const path = writeOutputFile(a.output_file, svg, a.overwrite);
      return { text: `Saved ${a.type} barcode (SVG) to ${path}`, data: { output_file: path } };
    }
    return { text: svg, data: { svg } };
  },
});

// ---------------------------------------------------------------- random

const rnd = (min: number, max: number) => randomInt(min, max + 1);
function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export const random = defineTool({
  name: 'random',
  title: 'Random generator',
  category: 'utilities',
  description:
    'Fair, cryptographically random picks (models cannot be random on their own). number (min, max, count, unique, decimals) · pick (items, count — winners without repeats) · shuffle (items) · teams (items, groups) · dice (notation like "2d6+3", "4d6kh3", "d20") · coin (count) · color (count) · yes_no.',
  input: {
    op: z.enum(['number', 'pick', 'shuffle', 'teams', 'dice', 'coin', 'color', 'yes_no']),
    min: z.number().default(1),
    max: z.number().default(100),
    count: z.number().int().min(1).max(10_000).default(1),
    unique: z.boolean().default(false),
    decimals: z.number().int().min(0).max(10).default(0),
    items: z.array(z.string()).default([]),
    groups: z.number().int().min(2).default(2),
    notation: z.string().default('1d6'),
  },
  example: { op: 'dice', min: 1, max: 100, count: 1, unique: false, decimals: 0, items: [], groups: 2, notation: '2d6+3' },
  run(a) {
    const needItems = () => {
      if (!a.items.length) throw new Error(`${a.op} needs items.`);
    };
    switch (a.op) {
      case 'number': {
        if (a.min > a.max) throw new Error('min is greater than max.');
        if (a.decimals > 0) {
          const f = 10 ** a.decimals;
          const vals = Array.from({ length: a.count }, () => (a.min * f + randomInt(Math.round((a.max - a.min) * f) + 1)) / f);
          return { text: vals.map((v) => v.toFixed(a.decimals)).join(', '), data: { values: vals } };
        }
        const lo = Math.ceil(a.min), hi = Math.floor(a.max);
        if (hi - lo >= 2 ** 48 - 1) throw new Error('The range is too large (limit 2^48).');
        if (a.unique && a.count > hi - lo + 1) throw new Error(`Cannot pick ${a.count} unique numbers from ${hi - lo + 1}.`);
        const vals: number[] = [];
        const seen = new Set<number>();
        while (vals.length < a.count) {
          const v = rnd(lo, hi);
          if (a.unique && seen.has(v)) continue;
          seen.add(v);
          vals.push(v);
        }
        return { text: vals.join(', '), data: { values: vals } };
      }
      case 'pick': {
        needItems();
        if (a.count > a.items.length) throw new Error(`Cannot pick ${a.count} from ${a.items.length} items.`);
        const picked = shuffle(a.items).slice(0, a.count);
        return { text: picked.length === 1 ? picked[0]! : picked.map((p, i) => `${i + 1}. ${p}`).join('\n'), data: { picked } };
      }
      case 'shuffle': {
        needItems();
        const s = shuffle(a.items);
        return { text: s.map((p, i) => `${i + 1}. ${p}`).join('\n'), data: { items: s } };
      }
      case 'teams': {
        needItems();
        const s = shuffle(a.items);
        const teams: string[][] = Array.from({ length: Math.min(a.groups, s.length) }, () => []);
        s.forEach((p, i) => teams[i % teams.length]!.push(p));
        return { text: teams.map((t, i) => `Team ${i + 1}: ${t.join(', ')}`).join('\n'), data: { teams } };
      }
      case 'dice': {
        const terms = a.notation.replace(/\s/g, '').toLowerCase().match(/[+-]?[^+-]+/g);
        if (!terms) throw new Error('Give dice notation like "2d6+3".');
        let total = 0;
        const shown: string[] = [];
        for (const raw of terms) {
          const sign = raw.startsWith('-') ? -1 : 1;
          const t = raw.replace(/^[+-]/, '');
          const m = /^(\d*)d(\d+|%)(?:(kh|kl|dh|dl)(\d+))?$/.exec(t);
          if (!m) {
            if (!/^\d+$/.test(t)) throw new Error(`Cannot read "${raw}". Use NdS, like 3d6, d20, 4d6kh3, 2d20kl1, +5.`);
            total += sign * Number(t);
            shown.push(`${sign < 0 ? '-' : '+'}${t}`);
            continue;
          }
          const n = Number(m[1] || 1), sides = m[2] === '%' ? 100 : Number(m[2]);
          if (n < 1 || n > 1000 || sides < 2 || sides > 1_000_000) throw new Error(`"${t}": up to 1000 dice with 2 to 1,000,000 sides.`);
          const rolls = Array.from({ length: n }, () => rnd(1, sides));
          let kept = rolls;
          if (m[3]) {
            const k = Number(m[4]);
            const sorted = [...rolls].sort((x, y) => y - x);
            kept = m[3] === 'kh' ? sorted.slice(0, k) : m[3] === 'kl' ? sorted.slice(-k) : m[3] === 'dh' ? sorted.slice(k) : sorted.slice(0, Math.max(0, n - k));
          }
          const sum = kept.reduce((x, y) => x + y, 0);
          total += sign * sum;
          shown.push(`${sign < 0 ? '-' : '+'}${t} [${rolls.join(', ')}]${m[3] ? ` keep ${kept.join(', ')}` : ''} = ${sum}`);
        }
        return { text: `${shown.join('  ').replace(/^\+/, '')}\nTotal: ${total}`, data: { total } };
      }
      case 'coin': {
        const flips = Array.from({ length: a.count }, () => (randomInt(2) ? 'Heads' : 'Tails'));
        const h = flips.filter((f) => f === 'Heads').length;
        return { text: a.count === 1 ? flips[0]! : `${flips.join(', ')}\nHeads ${h} · Tails ${a.count - h}`, data: { flips } };
      }
      case 'color': {
        const cols = Array.from({ length: a.count }, () => {
          const n = randomInt(0x1000000);
          const hex = `#${n.toString(16).padStart(6, '0')}`;
          return `${hex}  rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
        });
        return { text: cols.join('\n'), data: { colors: cols.map((c) => c.slice(0, 7)) } };
      }
      case 'yes_no': {
        const v = randomInt(2) ? 'Yes' : 'No';
        return { text: v, data: { answer: v } };
      }
    }
  },
});

// ---------------------------------------------------------------- numbers to words

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion', 'septillion', 'octillion', 'nonillion', 'decillion'];

function below1000(n: number): string {
  const h = Math.floor(n / 100), r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} hundred`);
  if (r) parts.push(r < 20 ? ONES[r]! : `${TENS[Math.floor(r / 10)]}${r % 10 ? `-${ONES[r % 10]}` : ''}`);
  return parts.join(' and ');
}

/** Words for a non-negative integer given as a digit string. */
export function intToWords(digits: string, system: 'international' | 'indian' = 'international'): string {
  const s = digits.replace(/^0+(?=\d)/, '');
  if (s === '0') return 'zero';
  if (system === 'indian') {
    // last 3 digits, then pairs: thousand, lakh, crore; above that, repeat with "crore".
    const words: string[] = [];
    let rest = s;
    const take = (n: number) => {
      const p = rest.slice(-n);
      rest = rest.slice(0, -n);
      return Number(p || 0);
    };
    const hundreds = take(3), thousand = take(2), lakh = take(2);
    const crore = rest;
    if (crore) words.push(`${intToWords(crore, 'indian')} crore`);
    if (lakh) words.push(`${below1000(lakh)} lakh`);
    if (thousand) words.push(`${below1000(thousand)} thousand`);
    if (hundreds) words.push(below1000(hundreds));
    return words.join(' ');
  }
  const groups: number[] = [];
  for (let i = s.length; i > 0; i -= 3) groups.unshift(Number(s.slice(Math.max(0, i - 3), i)));
  if (groups.length > SCALES.length) throw new Error('The number is too large to write in words (limit: 10^36).');
  const words: string[] = [];
  groups.forEach((g, i) => {
    if (!g) return;
    const scale = SCALES[groups.length - 1 - i];
    words.push(`${below1000(g)}${scale ? ` ${scale}` : ''}`);
  });
  // British-style "and" before a final number below 100 when larger groups exist: "one thousand and five".
  const last = groups[groups.length - 1]!;
  if (groups.length > 1 && last > 0 && last < 100) words[words.length - 1] = `and ${words[words.length - 1]}`;
  return words.join(' ');
}

const ROMAN: [number, string][] = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

function toRoman(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 3999) throw new Error('Roman numerals cover whole numbers 1 to 3999.');
  let out = '';
  for (const [v, s] of ROMAN) while (n >= v) { out += s; n -= v; }
  return out;
}

function fromRoman(s: string): number {
  const t = s.trim().toUpperCase();
  if (!/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(t) || !t) throw new Error(`"${s}" is not a valid Roman numeral.`);
  let n = 0, i = 0;
  for (const [v, sym] of ROMAN) while (t.startsWith(sym, i)) { n += v; i += sym.length; }
  return n;
}

function ordinalSuffix(n: bigint): string {
  const m100 = n % 100n, m10 = n % 10n;
  if (m100 >= 11n && m100 <= 13n) return 'th';
  return m10 === 1n ? 'st' : m10 === 2n ? 'nd' : m10 === 3n ? 'rd' : 'th';
}

function ordinalWords(words: string): string {
  const irregular: Record<string, string> = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
  return words.replace(/([a-z]+)$/, (w) => irregular[w] ?? (w.endsWith('y') ? `${w.slice(0, -1)}ieth` : `${w}th`));
}

const CURRENCIES: Record<string, [string, string, string, string]> = {
  USD: ['dollar', 'dollars', 'cent', 'cents'],
  EUR: ['euro', 'euros', 'cent', 'cents'],
  GBP: ['pound', 'pounds', 'penny', 'pence'],
  INR: ['rupee', 'rupees', 'paisa', 'paise'],
  JPY: ['yen', 'yen', '', ''],
  CNY: ['yuan', 'yuan', 'fen', 'fen'],
  AUD: ['Australian dollar', 'Australian dollars', 'cent', 'cents'],
  CAD: ['Canadian dollar', 'Canadian dollars', 'cent', 'cents'],
  AED: ['dirham', 'dirhams', 'fil', 'fils'],
  NGN: ['naira', 'naira', 'kobo', 'kobo'],
  PKR: ['rupee', 'rupees', 'paisa', 'paise'],
  BRL: ['real', 'reais', 'centavo', 'centavos'],
  MXN: ['peso', 'pesos', 'centavo', 'centavos'],
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const numberWords = defineTool({
  name: 'number_words',
  title: 'Numbers to words, Roman numerals, bases',
  category: 'utilities',
  description: `words — 1234.5 → "one thousand two hundred and thirty-four point five" (international or Indian lakh/crore) · amount — cheque wording, e.g. "One thousand rupees and fifty paise only" (currency: ${Object.keys(CURRENCIES).join(', ')}) · ordinal — 21 → 21st, twenty-first · roman — both directions · base — any base 2–36 with arbitrary precision (value, from_base, to_base) · format — digit grouping and scientific notation.`,
  input: {
    op: z.enum(['words', 'amount', 'ordinal', 'roman', 'base', 'format']),
    value: z.union([z.string(), z.number()]).describe('The number (or Roman numeral, or digits in from_base). Pass long numbers as strings.'),
    system: z.enum(['international', 'indian']).default('international').describe('Digit grouping: 1,000,000 (million) or 10,00,000 (lakh).'),
    currency: z.string().default('USD'),
    from_base: z.number().int().min(2).max(36).default(10),
    to_base: z.number().int().min(2).max(36).optional().describe('base: target base. Omit to see 2, 8, 10 and 16.'),
  },
  example: { op: 'words', value: '1234.5', system: 'international', currency: 'USD', from_base: 10 },
  run(a) {
    const raw = String(a.value).trim().replace(/[,_\s]/g, '');
    const asDecimal = () => {
      const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(raw.replace(/^\+/, ''));
      if (!m) throw new Error(`"${a.value}" is not a plain number.`);
      return { neg: !!m[1], int: m[2]!, frac: m[3] ?? '' };
    };
    switch (a.op) {
      case 'words': {
        const { neg, int, frac } = asDecimal();
        let w = intToWords(int, a.system);
        if (frac) w += ` point ${[...frac].map((d) => ONES[Number(d)]).join(' ')}`;
        if (neg) w = `minus ${w}`;
        return { text: w, data: { words: w } };
      }
      case 'amount': {
        const { neg, int, frac } = asDecimal();
        const code = a.currency.toUpperCase();
        const cur = CURRENCIES[code];
        if (!cur) throw new Error(`Unknown currency "${a.currency}". Known: ${Object.keys(CURRENCIES).join(', ')}.`);
        let whole = BigInt(int);
        let cents = cur[2] ? Math.round(Number(`0.${frac || '0'}`) * 100) : 0;
        if (cents === 100) { whole += 1n; cents = 0; }
        const main = `${intToWords(whole.toString(), a.system)} ${whole === 1n ? cur[0] : cur[1]}`;
        const sub = cents ? ` and ${intToWords(String(cents))} ${cents === 1 ? cur[2] : cur[3]}` : '';
        const text = `${neg ? 'Minus ' : ''}${cap(`${main}${sub} only`)}`;
        return { text: neg ? text : cap(text), data: { words: text } };
      }
      case 'ordinal': {
        if (!/^\d+$/.test(raw)) throw new Error('ordinal needs a whole number.');
        const n = BigInt(raw);
        const w = ordinalWords(intToWords(raw, a.system));
        return { text: `${n.toLocaleString('en-US')}${ordinalSuffix(n)} · ${w}`, data: { short: `${n}${ordinalSuffix(n)}`, words: w } };
      }
      case 'roman': {
        if (/^\d+$/.test(raw)) {
          const r = toRoman(Number(raw));
          return { text: `${raw} = ${r}`, data: { roman: r } };
        }
        const n = fromRoman(raw);
        return { text: `${raw.toUpperCase()} = ${n}`, data: { number: n } };
      }
      case 'base': {
        const digits = raw.toLowerCase().replace(/^-/, '').replace(/^(0x|0b|0o)/, '');
        const neg = raw.startsWith('-');
        const valid = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, a.from_base);
        if (!digits || [...digits].some((ch) => !valid.includes(ch))) throw new Error(`"${a.value}" is not a valid base-${a.from_base} integer.`);
        let n = 0n;
        for (const ch of digits) n = n * BigInt(a.from_base) + BigInt(valid.indexOf(ch));
        const show = (b: number) => `${neg ? '-' : ''}${n.toString(b)}`;
        if (a.to_base) return { text: show(a.to_base), data: { result: show(a.to_base) } };
        const out = { binary: show(2), octal: show(8), decimal: show(10), hex: show(16) };
        return { text: Object.entries(out).map(([k, v]) => `${k.padEnd(8)} ${v}`).join('\n'), data: out };
      }
      case 'format': {
        const { neg, int, frac } = asDecimal();
        const groupIntl = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        const groupIndian = int.length > 3 ? `${int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${int.slice(-3)}` : int;
        const sign = neg ? '-' : '';
        const f = frac ? `.${frac}` : '';
        const num = Number(raw);
        const lines = [
          `International: ${sign}${groupIntl}${f}`,
          `Indian:        ${sign}${groupIndian}${f}`,
          `Scientific:    ${num.toExponential()}`,
          `Compact:       ${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(num)}`,
        ];
        return { text: lines.join('\n'), data: { international: `${sign}${groupIntl}${f}`, indian: `${sign}${groupIndian}${f}` } };
      }
    }
  },
});

// ---------------------------------------------------------------- health

const ACTIVITY = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9 } as const;

function parseClock(s: string): number {
  const p = s.trim().split(':').map(Number);
  if (p.some((x) => Number.isNaN(x)) || p.length > 3) throw new Error(`Cannot read the time "${s}". Use h:mm:ss or mm:ss.`);
  return p.reduce((acc, x) => acc * 60 + x, 0);
}
function clock(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

export const healthCalc = defineTool({
  name: 'health_calc',
  title: 'Health and fitness calculators',
  category: 'utilities',
  description:
    'bmi (weight_kg, height_cm) · calories — BMR (Mifflin-St Jeor) and daily needs by activity, with cut/bulk targets (sex, age, weight_kg, height_cm, activity) · pace — running/cycling pace, speed or finish time from any two of distance_km, time, pace (per km) · heart_rate — training zones (age, resting_hr optional) · water — daily intake estimate (weight_kg, activity). Give imperial values in weight_lb / height_in instead if you prefer. General information, not medical advice.',
  input: {
    op: z.enum(['bmi', 'calories', 'pace', 'heart_rate', 'water']),
    weight_kg: z.number().positive().optional(),
    weight_lb: z.number().positive().optional(),
    height_cm: z.number().positive().optional(),
    height_in: z.number().positive().optional(),
    age: z.number().int().positive().max(120).optional(),
    sex: z.enum(['male', 'female']).optional(),
    activity: z.enum(['sedentary', 'light', 'moderate', 'active', 'very_active']).default('moderate'),
    distance_km: z.number().positive().optional(),
    time: z.string().optional().describe('pace: total time as h:mm:ss or mm:ss.'),
    pace: z.string().optional().describe('pace: minutes per km as mm:ss.'),
    resting_hr: z.number().int().positive().optional(),
  },
  example: { op: 'bmi', weight_kg: 70, height_cm: 175, activity: 'moderate' },
  run(a) {
    const kg = a.weight_kg ?? (a.weight_lb ? a.weight_lb * 0.45359237 : undefined);
    const cm = a.height_cm ?? (a.height_in ? a.height_in * 2.54 : undefined);
    const need = (cond: unknown, what: string) => {
      if (cond === undefined) throw new Error(`${a.op} needs ${what}.`);
    };
    switch (a.op) {
      case 'bmi': {
        need(kg, 'weight_kg (or weight_lb)');
        need(cm, 'height_cm (or height_in)');
        const m = cm! / 100;
        const bmi = kg! / (m * m);
        const cat = bmi < 18.5 ? 'Underweight' : bmi < 25 ? 'Healthy weight' : bmi < 30 ? 'Overweight' : 'Obese';
        return {
          text: [`BMI: ${fmt(bmi, 1)} — ${cat}`, `Healthy weight range for ${fmt(cm!, 0)} cm: ${fmt(18.5 * m * m, 1)}–${fmt(24.9 * m * m, 1)} kg`, 'BMI ignores muscle mass and body shape; it is a rough screen, not a diagnosis.'].join('\n'),
          data: { bmi, category: cat },
        };
      }
      case 'calories': {
        need(kg, 'weight_kg');
        need(cm, 'height_cm');
        need(a.age, 'age');
        need(a.sex, 'sex');
        const bmr = 10 * kg! + 6.25 * cm! - 5 * a.age! + (a.sex === 'male' ? 5 : -161);
        const tdee = bmr * ACTIVITY[a.activity];
        return {
          text: [
            `BMR (at rest): ${fmt(bmr, 0)} kcal/day`,
            `Maintenance (${a.activity.replace('_', ' ')}): ${fmt(tdee, 0)} kcal/day`,
            `Lose ~0.5 kg/week: ${fmt(tdee - 500, 0)} kcal/day · Gain ~0.25 kg/week: ${fmt(tdee + 250, 0)} kcal/day`,
            `Protein guide (1.6 g/kg): ${fmt(kg! * 1.6, 0)} g/day`,
          ].join('\n'),
          data: { bmr, tdee },
        };
      }
      case 'pace': {
        const given = [a.distance_km !== undefined, !!a.time, !!a.pace].filter(Boolean).length;
        if (given < 2) throw new Error('pace needs two of: distance_km, time, pace.');
        let dist = a.distance_km, total = a.time ? parseClock(a.time) : undefined, perKm = a.pace ? parseClock(a.pace) : undefined;
        if (total === undefined) total = perKm! * dist!;
        else if (perKm === undefined) perKm = total / dist!;
        else if (dist === undefined) dist = total / perKm;
        const kmh = dist! / (total / 3600);
        const lines = [
          `Distance ${fmt(dist!, 2)} km · Time ${clock(total)} · Pace ${clock(perKm!)}/km (${clock(perKm! * 1.609344)}/mile) · ${fmt(kmh, 2)} km/h`,
          '',
          'Same pace over common distances:',
          ...([['5K', 5], ['10K', 10], ['Half marathon', 21.0975], ['Marathon', 42.195]] as const).map(([n, d]) => `  ${n}: ${clock(perKm! * d)}`),
        ];
        return { text: lines.join('\n'), data: { distance_km: dist, seconds: total, pace_sec_per_km: perKm, kmh } };
      }
      case 'heart_rate': {
        need(a.age, 'age');
        const max = 208 - 0.7 * a.age!; // Tanaka formula
        const zones: [string, number, number][] = [['Zone 1 · recovery', 0.5, 0.6], ['Zone 2 · endurance', 0.6, 0.7], ['Zone 3 · tempo', 0.7, 0.8], ['Zone 4 · threshold', 0.8, 0.9], ['Zone 5 · max effort', 0.9, 1]];
        const hr = (p: number) => Math.round(a.resting_hr ? a.resting_hr + (max - a.resting_hr) * p : max * p);
        return {
          text: [`Estimated max heart rate: ${Math.round(max)} bpm (Tanaka)${a.resting_hr ? ` · Karvonen zones from resting ${a.resting_hr} bpm` : ''}`, ...zones.map(([n, lo, hi]) => `${n}: ${hr(lo)}–${hr(hi)} bpm`)].join('\n'),
          data: { max_hr: max },
        };
      }
      case 'water': {
        need(kg, 'weight_kg');
        const base = kg! * 0.033;
        const extra = { sedentary: 0, light: 0.35, moderate: 0.5, active: 0.75, very_active: 1 }[a.activity];
        const L = base + extra;
        return { text: `About ${fmt(L, 1)} L per day (${fmt(L / 0.25, 0)} glasses of 250 ml), including water from food and other drinks. Drink more in heat.`, data: { litres: L } };
      }
    }
  },
});

export const UTILITY_TOOLS = [unitConvert, calculate, financeCalc, dateCalc, qrCode, barcode, random, numberWords, healthCalc];
