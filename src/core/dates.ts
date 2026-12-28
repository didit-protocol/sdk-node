// Date-time strings in responses become `Date` objects (docs/DESIGN.md section
// 5.1). The generator records where a response has date-times as a small plan,
// so nothing else in the response is touched.

/**
 * `1` this value is a date-time; a string, the plan of that named type; `s` this
 * value is one when it is a string; `p` object properties; `i` array items; `a`
 * the values of a map.
 */
export type DatePlan =
  1 | string | { s?: 1; p?: Record<string, DatePlan>; i?: DatePlan; a?: DatePlan };

// RFC 3339 / ISO 8601 date-time, as the API writes them: mostly with a time
// zone, but some fields (AML hit dates, NFC certificate dates) come without one.
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

function toDate(value: string): Date | string {
  // Fast reject non-ISO strings before running regex (YYYY-MM-DDTHH:MM is at least 16 chars).
  if (value.length < 16 || value.charCodeAt(4) !== 0x2d || value.charCodeAt(7) !== 0x2d) {
    return value;
  }
  const match = DATE_TIME.exec(value);
  if (!match) return value;
  if (
    !isValidCalendarDate(
      Number(value.slice(0, 4)),
      Number(value.slice(5, 7)),
      Number(value.slice(8, 10)),
    )
  ) {
    return value;
  }
  // A date-time without a zone is read as UTC, the zone the API works in
  // (JavaScript would otherwise read it in the host's local time zone).
  const normalized =
    value.charCodeAt(10) === 0x20 ? `${value.slice(0, 10)}T${value.slice(11)}` : value;
  const date = new Date(match[1] ? normalized : `${normalized}Z`);
  return Number.isNaN(date.getTime()) ? value : date;
}

/**
 * A copy-free conversion: date-time strings named by `plan` are replaced in
 * place by `Date` objects. A value that is not a valid date-time is left as it is.
 */
export function decodeDates(
  value: unknown,
  plan: DatePlan | undefined,
  named: Readonly<Record<string, DatePlan>>,
  depth = 0,
): unknown {
  if (plan === undefined || value === null || value === undefined || depth > 64) return value;
  let node = plan;
  // A chain of names resolves to its plan; an unknown name means nothing to decode.
  for (let hops = 0; typeof node === "string"; hops++) {
    const next: DatePlan | undefined = named[node];
    if (next === undefined || hops > 16) return value;
    node = next;
  }
  if (typeof value === "string") {
    return node === 1 || node.s === 1 ? toDate(value) : value;
  }
  if (node === 1) return value;
  if (Array.isArray(value)) {
    if (node.i !== undefined) {
      for (let i = 0; i < value.length; i++)
        value[i] = decodeDates(value[i], node.i, named, depth + 1);
    }
    return value;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const props = node.p;
    if (props) {
      for (const key in props) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
          record[key] = decodeDates(record[key], props[key], named, depth + 1);
        }
      }
    }
    if (node.a !== undefined) {
      for (const key in record) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
          record[key] = decodeDates(record[key], node.a, named, depth + 1);
        }
      }
    }
  }
  return value;
}
