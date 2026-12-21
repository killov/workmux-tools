import { test } from "node:test";
import assert from "node:assert/strict";

import { isEntityId, isWakeEntityId, normalizeBaseUrl, normalizeMac } from "../lib.mjs";

test("normalizeMac takes the usual notations", () => {
  for (const v of ["AA:BB:CC:DD:EE:0f", "aa-bb-cc-dd-ee-0f", "aabb.ccdd.ee0f", "AABBCCDDEE0F", " aa:bb:cc:dd:ee:0f "]) assert.equal(normalizeMac(v), "aa:bb:cc:dd:ee:0f", v);
  for (const v of ["", "aa:bb:cc:dd:ee", "aa:bb:cc:dd:ee:gg", "aa:bb-cc:dd:ee:0f", "aa:bb:cc:dd:ee:0f:11", "aabbccddee0"]) assert.equal(normalizeMac(v), null, v);
});

test("normalizeBaseUrl drops the trailing slash and /api and refuses anything but http(s)", () => {
  assert.equal(normalizeBaseUrl("http://192.168.1.10:8123"), "http://192.168.1.10:8123");
  assert.equal(normalizeBaseUrl("http://192.168.1.10:8123//"), "http://192.168.1.10:8123");
  assert.equal(normalizeBaseUrl("https://ha.example.com/api/"), "https://ha.example.com");
  for (const v of ["homeassistant.local:8123", "192.168.1.10", "ftp://ha", "http://user:pass@ha:8123"]) assert.equal(normalizeBaseUrl(v), null, v);
});

test("entity ids", () => {
  assert.ok(isEntityId("binary_sensor.my_pc"));
  for (const v of ["all", "switch.", "switch.a,switch.b", "switch.a/../b", "Switch.A"]) assert.ok(!isEntityId(v), v);
  assert.ok(isWakeEntityId("button.pc") && isWakeEntityId("switch.pc"));
  assert.ok(!isWakeEntityId("lock.door") && !isWakeEntityId("input_button.pc"));
});
