import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEVICE_PAIRING_MINUTES,
  devicePairingState,
  normalizeUserCode,
  pairingSummary,
  userCode,
  verifyUrl,
  type DevicePairingRow,
} from "./device-pairing.ts";

const base: DevicePairingRow = {
  id: "p1",
  name: "Muse 01",
  host: "muse",
  version: "0.42.0",
  ip: "203.0.113.7",
  created_at: new Date("2026-12-17T09:00:00Z"),
  expires_at: new Date("2026-12-17T09:15:00Z"),
  approved_at: null,
  denied_at: null,
  claimed_at: null,
  worker_id: null,
};
const at = (iso: string) => new Date(iso);

test("the code an owner reads off a screen has no characters they can misread", () => {
  for (let i = 0; i < 200; i++) {
    const code = userCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, `${code} must be typable: no 0/O/1/I`);
    assert.equal(normalizeUserCode(code), code);
    assert.equal(normalizeUserCode(code.toLowerCase()), code, "case is not the owner's problem");
    assert.equal(normalizeUserCode(code.replace("-", " ")), code);
    assert.equal(normalizeUserCode(code.replace("-", "")), code);
  }
  // 200 draws of 8 characters from 32 symbols colliding would mean the alphabet is not wired to entropy.
  assert.equal(new Set(Array.from({ length: 200 }, userCode)).size, 200);
});

test("a code that is not eight characters is not a code, and lookup must not be attempted for it", () => {
  assert.equal(normalizeUserCode("WDJB"), "WDJB");
  assert.equal(normalizeUserCode(""), "");
  assert.doesNotMatch(normalizeUserCode("WDJB-MJHT-X"), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
});

test("the link carries the code as a convenience, and a portal url with a slash still works", () => {
  assert.equal(verifyUrl("https://studio.example.com", "WDJB-MJHT"), "https://studio.example.com/pair?c=WDJB-MJHT");
  assert.equal(verifyUrl("https://studio.example.com/", "WDJB-MJHT"), "https://studio.example.com/pair?c=WDJB-MJHT");
});

test("a pairing is pending until it is not, and finishing beats every date", () => {
  assert.equal(devicePairingState(base, at("2026-12-17T09:05:00Z")), "pending");
  assert.equal(devicePairingState(base, at("2026-12-17T09:15:00Z")), "expired", "the deadline is not a grace period");
  assert.equal(devicePairingState({ ...base, approved_at: at("2026-12-17T09:06:00Z") }, at("2026-12-17T09:07:00Z")), "approved");
  assert.equal(
    devicePairingState({ ...base, approved_at: at("2026-12-17T09:06:00Z") }, at("2026-12-17T10:00:00Z")),
    "approved",
    "an approval that is collected late is still the approval it was",
  );
  assert.equal(devicePairingState({ ...base, denied_at: at("2026-12-17T09:02:00Z") }, at("2026-12-17T11:00:00Z")), "denied");
  assert.equal(
    devicePairingState({ ...base, denied_at: at("2026-12-17T09:02:00Z"), claimed_at: at("2026-12-17T09:03:00Z") }, at("2026-12-17T09:04:00Z")),
    "claimed",
    "a claimed pairing is finished, whatever else is on the row",
  );
});

test("fifteen minutes is the whole window, so a code left overnight cannot pair", () => {
  assert.equal(DEVICE_PAIRING_MINUTES, 15);
  assert.equal(
    devicePairingState({ ...base, expires_at: new Date(Date.now() + DEVICE_PAIRING_MINUTES * 60_000) }, new Date()),
    "pending",
  );
  assert.equal(
    devicePairingState({ ...base, expires_at: new Date(Date.now() - 60_000) }, new Date()),
    "expired",
  );
});

test("the approval page says what is asking, and where it came from", () => {
  assert.match(pairingSummary(base), /muse worker asking from 203\.0\.113\.7/);
  assert.match(pairingSummary({ ...base, ip: null }), /unknown address/);
});