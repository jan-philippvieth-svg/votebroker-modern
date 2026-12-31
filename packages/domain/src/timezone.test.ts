import assert from "node:assert/strict";
import test from "node:test";
import { addDaysToDateString, localDateString, startOfLocalDate, startOfLocalDay, utcOffsetMinutes } from "./index.js";

const HOUR_MS = 3_600_000;

function startOf(tz: string, at: string): string {
  return startOfLocalDay(new Date(at), tz).toISOString();
}

test("startOfLocalDay: Europe/Berlin across both DST transitions and normal days", () => {
  assert.equal(startOf("Europe/Berlin", "2026-03-29T12:00:00Z"), "2026-03-28T23:00:00.000Z");
  assert.equal(startOf("Europe/Berlin", "2026-10-25T12:00:00Z"), "2026-10-24T22:00:00.000Z");
  assert.equal(startOf("Europe/Berlin", "2026-10-25T00:30:00Z"), "2026-10-24T22:00:00.000Z");
  assert.equal(startOf("Europe/Berlin", "2026-06-13T12:00:00Z"), "2026-06-12T22:00:00.000Z");
  assert.equal(startOf("Europe/Berlin", "2026-01-15T12:00:00Z"), "2026-01-14T23:00:00.000Z");
});

test("startOfLocalDay: Australia/Sydney (southern hemisphere) transitions", () => {
  assert.equal(startOf("Australia/Sydney", "2026-04-05T06:00:00Z"), "2026-04-04T13:00:00.000Z");
  assert.equal(startOf("Australia/Sydney", "2026-10-04T06:00:00Z"), "2026-10-03T14:00:00.000Z");
});

test("startOfLocalDay: America/Santiago switches at midnight", () => {
  // Spring forward skips 00:00 → the day starts at 01:00 (-03).
  assert.equal(startOf("America/Santiago", "2026-09-06T18:00:00Z"), "2026-09-06T04:00:00.000Z");
  // Fall back repeats 23:00–24:00 on the previous day; midnight exists once.
  assert.equal(startOf("America/Santiago", "2026-04-05T18:00:00Z"), "2026-04-05T04:00:00.000Z");
  assert.equal(startOf("America/Santiago", "2026-04-04T18:00:00Z"), "2026-04-04T03:00:00.000Z");
});

test("startOfLocalDate: DST days are 23 and 25 hours long in Europe/Berlin", () => {
  const length = (d: string) =>
    (startOfLocalDate(addDaysToDateString(d, 1), "Europe/Berlin").getTime() -
      startOfLocalDate(d, "Europe/Berlin").getTime()) / HOUR_MS;
  assert.equal(length("2026-03-29"), 23);
  assert.equal(length("2026-10-25"), 25);
  assert.equal(length("2026-06-13"), 24);
});

test("startOfLocalDate: every day of 2026 starts on its own date", () => {
  for (const tz of ["Europe/Berlin", "Australia/Sydney", "America/Santiago"]) {
    for (let d = "2026-01-01"; d < "2027-01-01"; d = addDaysToDateString(d, 1)) {
      const start = startOfLocalDate(d, tz);
      assert.equal(localDateString(start, tz), d, `${tz} ${d}`);
      assert.equal(localDateString(new Date(start.getTime() - 1), tz), addDaysToDateString(d, -1), `${tz} ${d}`);
    }
  }
});

test("utcOffsetMinutes: offset in force at the given instant", () => {
  assert.equal(utcOffsetMinutes("Europe/Berlin", new Date("2026-03-29T00:59:59Z")), 60);
  assert.equal(utcOffsetMinutes("Europe/Berlin", new Date("2026-03-29T01:00:00Z")), 120);
  assert.equal(utcOffsetMinutes("America/Santiago", new Date("2026-06-15T12:00:00Z")), -240);
});

test("addDaysToDateString: calendar arithmetic across month and year ends", () => {
  assert.equal(addDaysToDateString("2026-03-01", -1), "2026-02-28");
  assert.equal(addDaysToDateString("2026-12-31", 1), "2027-01-01");
  assert.equal(addDaysToDateString("2026-03-30", -1), "2026-03-29");
});
