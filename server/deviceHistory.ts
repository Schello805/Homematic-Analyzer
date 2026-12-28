import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CcuDevice } from "./types.js";

export const hour = 3600000;
export const serial = (id = "") => id.trim().toUpperCase().replace(/^(HMIP-RF|BIDCOS-RF|BIDCOS-WIRED)\./, "").replace(/:\d+$/, "");
export function measure(device: CcuDevice, at: number) {
  const { unreachable, lowBattery, configPending, firmware } = device;
  return { at, unreachable, lowBattery, configPending, firmware, rssi: device.rssiPeer ?? device.rssiDevice,
    source: device.rssiPeer != null ? "PEER" : "DEVICE" };
}
type Point = ReturnType<typeof measure>;
type RecordEntry = [string, Point];

export function changes(a: Point, b: Point) {
  const result: string[] = [];
  if (a.unreachable !== b.unreachable) result.push(b.unreachable ? "Nicht erreichbar" : "Wieder erreichbar");
  if (a.lowBattery !== b.lowBattery) result.push(b.lowBattery ? "Batterie schwach" : "Batteriewarnung beendet");
  if (a.configPending !== b.configPending) result.push(b.configPending ? "Konfiguration ausstehend" : "Konfiguration nicht mehr ausstehend");
  if (a.firmware && b.firmware && a.firmware !== b.firmware) result.push("Firmware " + a.firmware + " → " + b.firmware);
  if (a.source === b.source && a.rssi != null && b.rssi != null && Math.abs(b.rssi - a.rssi) >= 10)
    result.push("Empfang " + a.rssi + " → " + b.rssi + " dBm");
  return result;
}

export class DeviceHistory {
  private series = new Map<string, Point[]>();
  private day = "";
  private daily: RecordEntry[] = [];
  private queue = Promise.resolve();
  error = "";
  constructor(private directory: string) {}

  private add([key, point]: RecordEntry) {
    const points = this.series.get(key) ?? [];
    points.push(point);
    this.series.set(key, points);
  }

  async load() {
    await mkdir(this.directory, { recursive: true });
    const files = (await readdir(this.directory)).filter(file => /^\d{4}-\d\d-\d\d\.json$/.test(file)).sort();
    for (const file of files) {
      this.day = file;
      this.daily = JSON.parse(await readFile(join(this.directory, file), "utf8"));
      this.daily.forEach(entry => this.add(entry));
    }
    await this.prune();
  }

  async prune() {
    const cutoff = Date.now() - 720 * hour;
    for (const [key, points] of this.series) {
      const remaining = points.filter(p => p.at >= cutoff);
      if (remaining.length) this.series.set(key, remaining);
      else this.series.delete(key);
    }
    for (const file of await readdir(this.directory)) {
      if (/^\d{4}-\d\d-\d\d\.json$/.test(file) && Date.parse(file.slice(0,10)) + 24 * hour <= cutoff)
        await unlink(join(this.directory, file));
    }
  }

  record(devices: CcuDevice[], at: number) {
    this.queue = this.queue.then(async () => {
      const file = new Date(at).toISOString().slice(0,10) + ".json";
      if (file < this.day) return;
      const entries: RecordEntry[] = [];
      for (const device of devices) {
        const key = serial(device.address);
        if (!key) continue;
        const previous = this.series.get(key)?.at(-1);
        const point = measure(device, at);
        if (previous && (previous.at >= at || (at - previous.at < hour && !changes(previous, point).length))) continue;
        entries.push([key, point]);
      }
      if (!entries.length) return;
      const next = file === this.day ? this.daily.concat(entries) : entries;
      const path = join(this.directory, file);
      await writeFile(path + ".tmp", JSON.stringify(next), { mode: 0o600 });
      await rename(path + ".tmp", path);
      this.day = file;
      this.daily = next;
      entries.forEach(entry => this.add(entry));
      this.error = "";
    }).catch(() => { this.error = "Geräteverlauf konnte nicht gespeichert werden."; });
    return this.queue;
  }

  read(device: CcuDevice, at: number) {
    const points = [...(this.series.get(serial(device.address)) ?? [])];
    if (!points.length || points.at(-1)!.at < at) points.push(measure(device, at));
    const events = points.flatMap((p,i) => i ? changes(points[i-1], p).map(message => ({ at: p.at, message })) : []);
    const baseline = [...points].reverse().find(p => p.at <= at - 24 * hour && p.at >= at - 26 * hour);
    const now = points.at(-1)!;
    return { points, events: events.reverse(), delta: baseline && baseline.source === now.source && baseline.rssi != null && now.rssi != null ? now.rssi - baseline.rssi : undefined };
  }
}
