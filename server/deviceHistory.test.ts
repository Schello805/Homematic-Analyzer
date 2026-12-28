import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceHistory, hour } from "./deviceHistory.js";

test("Gerätehistorie behält Wechsel und Tagesvergleich über Neustarts und bereinigt alte Tage", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ccu-history-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const history = new DeviceHistory(dir);
  await history.load();
  const now = Date.now();
  const d = { name:"Sensor", address:"HmIP-RF.ABC123:0", rssiPeer:-70, lowBattery:false, configPending:false, unreachable:false, evidence:[] };
  await history.record([d], now - 32*24*hour);
  await history.record([d], now - 24*hour);
  await history.record([d], now - 24*hour + 1000);
  await history.record([{ ...d, unreachable:true, rssiPeer:-90 }], now - hour);
  await history.record([d], now);
  const loaded = new DeviceHistory(dir);
  await loaded.load();
  const result = loaded.read({...d, address:"ABC123"}, now);
  assert.equal(result.points.length, 3);
  assert.equal(result.delta, 0);
  assert.ok(result.events.some(e => e.message === "Wieder erreichbar"));
  assert.ok(result.events.some(e => e.message.includes("-70 → -90")));
  assert.ok((await readdir(dir)).length <= 2);
  assert.equal(loaded.read({...d, address:"OTHER"}, now).events.length, 0);
});
