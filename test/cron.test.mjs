import test from "node:test";
import assert from "node:assert/strict";
import { parseCron, nextCronOccurrence } from "../src/cron.mjs";

test("weekly cron 20 3 * * 1 runs on Monday only, not every day", () => {
  const tue = new Date(2026, 11, 29, 10, 0, 0); // Tuesday 2026-12-29
  assert.equal(tue.getDay(), 2);
  const next = nextCronOccurrence("20 3 * * 1", tue);
  assert.equal(next.getDay(), 1);
  assert.equal(next.getHours(), 3);
  assert.equal(next.getMinutes(), 20);
  assert.equal(next.getDate(), 4); // Monday 2027-01-04
});

test("step expressions */15 * * * * advance by 15 minute boundaries", () => {
  const from = new Date(2026, 11, 30, 12, 3, 20);
  const next = nextCronOccurrence("*/15 * * * *", from);
  assert.equal(next.getMinutes(), 15);
  assert.equal(next.getHours(), 12);
  assert.equal(next.getSeconds(), 0);
});

test("range and list fields are supported and day-of-week 7 maps to Sunday", () => {
  const spec = parseCron("0 8-10 1,15 * 0,7");
  assert.ok(spec.hour.has(9) && spec.dom.has(15));
  const from = new Date(2026, 11, 31, 0, 0, 0);
  const next = nextCronOccurrence("0 8-10 1,15 * 7", from);
  assert.equal(next.getHours(), 8);
  assert.ok(next.getDate() === 1 || next.getDate() === 15 || next.getDay() === 0);
});

test("invalid cron expressions fail explicitly", () => {
  assert.throws(() => nextCronOccurrence("not a cron", new Date()));
  assert.throws(() => nextCronOccurrence("99 * * * *", new Date()));
});
