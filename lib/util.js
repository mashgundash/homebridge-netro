'use strict';

// HomeKit accepts letters, digits and a little punctuation. \p{L} covers every script, so an
// accented French name and a Japanese one both survive, while symbols such as "×" — which sit
// inside the Latin-1 block but are not letters — are removed.
const NAME_DISALLOWED = /[^\p{L}\p{N} '.,-]/gu;
const NAME_EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const FIRMWARE_PATTERN = /^\d+(\.\d+){0,2}$/;

function sanitizeName(raw, fallback) {
  const cleaned = String(raw == null ? '' : raw)
    .replace(NAME_DISALLOWED, ' ')
    .replace(/\s+/g, ' ')
    .replace(NAME_EDGES, '')
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

// The Netro device serial doubles as the account's API key: on its own it is enough to start
// and stop watering. Logs end up pasted into bug reports, so only the last four characters are
// ever printed — enough to tell two controllers apart, useless to whoever reads the report.
function maskSerial(serial) {
  const s = String(serial == null ? '' : serial).trim();
  return s.length > 4 ? `****${s.slice(-4)}` : '****';
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toInt(value) {
  const n = parseInt(String(value), 10);
  return Number.isInteger(n) ? n : null;
}

// Number(null), Number('') and Number(false) are all 0, so a missing Whisperer reading would
// otherwise be published as a real measurement of zero — 0 % battery raises a low-battery alert.
function toFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Netro stamps UTC without a zone designator ("2026-08-24T12:24:17"); Date.parse would
// read those as local time and shift the result by the machine's offset.
function parseNetroTime(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  const iso = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// The offset is applied to the calendar day, not to a number of milliseconds: the day a daylight
// saving change happens is 23 or 25 hours long, and subtracting 86 400 000 ms lands on the wrong
// date.
function localDateString(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function firmwareRevision(value, fallback = '1.0.0') {
  const s = String(value == null ? '' : value).trim();
  return FIRMWARE_PATTERN.test(s) ? s : fallback;
}

module.exports = {
  sanitizeName,
  maskSerial,
  clamp,
  toInt,
  toFiniteNumber,
  parseNetroTime,
  localDateString,
  firmwareRevision,
};
