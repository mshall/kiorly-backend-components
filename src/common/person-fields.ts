import { badRequest } from './errors';

/** Whole-value placeholders people type to get past a required field. A real name that merely contains one of these is accepted. */
const PLACEHOLDERS = new Set(['unknown', 'unnamed', 'anonymous', 'no name', 'noname', 'none', 'null', 'n a', 'na', 'test', 'test test', 'patient', 'name', 'xx', 'xxx', 'asdf', 'مجهول', 'غير معروف', 'بدون اسم', 'مريض', 'تجربة']);
const MAX_AGE_YEARS = 130;

/** A person's name as written on a patient record: at least two letters in any script, and not a placeholder. */
export function personName(value: string): string {
  const name = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  const key = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if ((name.match(/\p{L}/gu) ?? []).length < 2 || PLACEHOLDERS.has(key)) throw badRequest('PERSON_NAME_INVALID', 'Enter the person\u2019s real name');
  return name;
}

/** A calendar date of birth that exists, is not in the future and is within a human lifetime. */
export function birthDate(value: string, now = new Date()): Date {
  const date = new Date(value);
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const real = ymd && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(`${ymd[1]}-${ymd[2]}-${ymd[3]}`);
  if (!real || date > now || date.getUTCFullYear() < now.getUTCFullYear() - MAX_AGE_YEARS) throw badRequest('INVALID_DOB', 'Invalid date of birth');
  return date;
}
