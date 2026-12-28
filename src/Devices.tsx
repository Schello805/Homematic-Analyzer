import { useEffect, useState } from "react";
import type { AnalysisCheck } from "./types";
import { RssiAssessment } from "./components/radio/RssiAssessment";
import "./devices.css";

type Device = {
  id: string; name: string; type?: string; firmware?: string;
  lowBattery: boolean; unreachable: boolean; configPending: boolean;
  points: { at: number; rssi?: number; source: string }[];
  events: { at: number; message: string }[];
  issues: string[]; delta?: number;
  radio?: { telegrams: number; lastSeen: string; dutyCycle: number; avgRssi?: number };
};
type Report = { devices: Device[]; at?: string; logsAt?: string; error?: string };
const date = (value: string | number) => new Date(value).toLocaleString("de-DE", {dateStyle:"short", timeStyle:"short"});
const day = 86400000;
function flags(d: Device) {
  return [d.unreachable && "Nicht erreichbar", d.lowBattery && "Batterie schwach", d.configPending && "Konfiguration offen",
    (d.points.at(-1)?.rssi ?? 0) < -85 && "Schwacher Empfang"].filter(Boolean).join(" · ");
}

import { DataGrid, usePreference } from "./DataGrid";

export function Devices({ start, focusId, preset }: { start: () => void; focusId:string; preset:string }) {
  const [report, setReport] = useState<Report>();
  const [query, search] = usePreference("device-query","");
  const [filter, filterBy] = usePreference("device-filter","Alle");
  const [pins,pin] = usePreference<string[]>("pins",[]);
  const [selected, select] = useState(focusId);
  useEffect(()=>{ if(focusId || preset){search("");filterBy(preset || "Alle");} },[focusId,preset]);
  const [error, fail] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch("/api/devices?id=" + encodeURIComponent(selected), {signal: controller.signal});
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!controller.signal.aborted) { setReport(data); fail(""); }
      } catch { if (!controller.signal.aborted) fail("Gerätedaten konnten nicht geladen werden."); }
    }
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [selected]);
  const all = report?.devices ?? [];
  const changed = (d: Device) => d.events.some(e => e.at >= Date.now() - day);
  const filters: Record<string, (d: Device) => boolean> = {
    Alle: () => true, Auffällig: d => !!flags(d), "Geändert · 24 h": changed,
    "Logtreffer": d => !!d.issues.length, Favoriten:d=>pins.includes(d.id),
    "Nicht erreichbar": d=>d.unreachable, Batterie:d=>d.lowBattery, "Konfiguration offen":d=>d.configPending
  };
  const rows = all.filter(filters[filter]).filter(d => [d.name,d.id,d.type].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a,b) => Number(!!flags(b))-Number(!!flags(a)) || (b.events[0]?.at ?? 0)-(a.events[0]?.at ?? 0) || a.name.localeCompare(b.name,"de"));
  const active = rows.find(d => d.id && d.id === selected);
  return <section className="panel records">
    <div className="record-tools">
      <h2>Geräte</h2>
      <input type="search" aria-label="Geräte suchen" placeholder="Name, Seriennummer, Typ" value={query} onChange={e => search(e.target.value)} />
      {Object.entries(filters).map(([label, matches]) => <button key={label} aria-pressed={filter === label} onClick={() => filterBy(label)}>{label} · {all.filter(matches).length}</button>)}
      <small>{report?.at && "CCU " + date(report.at)}</small>
      <button onClick={start}>Neu analysieren</button>
    </div>
    {(error || report?.error) && <p role="alert">{error || report?.error}</p>}
    {!report ? !error && "Lade Geräte …" : !all.length ? "Noch keine CCU-Geräte. Bitte Analyse starten." : !rows.length ? "Keine Treffer." :
      <div className={active ? "record-layout split" : "record-layout"}>
        <DataGrid id="geraete" rows={rows} search={false} identify={(d,i)=>d.id||String(i)} selected={d=>d===active} highlight={d=>!!flags(d)} columns={[
          {label:"Gerät",value:d=>d.name,render:d=><><button aria-label="Favorit" aria-pressed={pins.includes(d.id)} disabled={!d.id} onClick={()=>pin(pins.includes(d.id)?pins.filter(x=>x!==d.id):[...pins,d.id])}>{pins.includes(d.id)?"★":"☆"}</button><button disabled={!d.id} onClick={()=>select(d.id)}>{d.name}</button><small>{d.type}</small></>},
          {label:"Seriennummer",value:d=>d.id},
          {label:"Status",value:d=>flags(d)||"Unauffällig"},
          {label:"CCU",value:d=>d.points.at(-1)?.rssi,render:d=><RssiAssessment value={d.points.at(-1)?.rssi}/>},
          {label:"24 h (dB)",value:d=>d.delta},
          {label:"Letzte Änderung",value:d=>d.events[0]?.at,render:d=>d.events[0]?<>{d.events[0].message}<small>{date(d.events[0].at)}</small></>:"–"},
          {label:"Logs",value:d=>d.issues.length}
        ]}/>
        {active && <RecordDetail key={active.id} device={active} logsAt={report.logsAt} close={() => select("")}/>}
      </div>}
  </section>;
}

function RecordDetail({device:d, logsAt, close}: {device:Device; logsAt?:string; close:()=>void}) {
  const [days, period] = useState(7);
  const [busy, loading] = useState(false);
  const [answer, result] = useState<AnalysisCheck>();
  const [error, fail] = useState("");
  async function diagnose() {
    loading(true); fail(""); result(undefined);
    try {
      const response = await fetch("/api/devices/diagnose", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({id:d.id})});
      const data = await response.json();
      if (!response.ok) throw Error(data.error);
      result(data);
    } catch (e) { fail(e instanceof Error ? e.message : "Diagnose fehlgeschlagen"); }
    finally { loading(false); }
  }
  const cutoff = Date.now() - days * day;
  const samples = d.points.filter(p => p.at >= cutoff && p.rssi != null);
  const events = d.events.filter(e => e.at >= cutoff);
  return <aside>
    <button style={{float:"right"}} onClick={close}>Schließen</button>
    <h3>{d.name}</h3>
    <small>{d.id} · {d.type} · Firmware {d.firmware || "–"}</small>
    <p>{flags(d) || "Keine aktiven Warnungen"}</p>
    {d.unreachable && <p>Stromversorgung und letzte Funkmeldung prüfen.</p>}
    {d.lowBattery && <p>Batterie wechseln und Meldung erneut prüfen.</p>}
    {d.radio && <p>Sniffer · {d.radio.telegrams} Telegramme · {d.radio.dutyCycle.toFixed(2)} % DC · zuletzt {date(d.radio.lastSeen)}</p>}
    <div className="record-tools"><strong>Verlauf</strong>{[1,7,30].map(n => <button key={n} aria-pressed={days===n} onClick={() => period(n)}>{n===1?"24 h":n+" Tage"}</button>)}</div>
    {samples.length > 0 && <details><summary>CCU-Empfang · {samples.length} Messwerte · {Math.min(...samples.map(p=>p.rssi!))} bis {Math.max(...samples.map(p=>p.rssi!))} dBm</summary>
      <div className="record-samples">{samples.reverse().map(p => <div key={p.at}>{date(p.at)} · {p.source} <RssiAssessment value={p.rssi}/></div>)}</div>
    </details>}
    <div className="record-samples">{events.length ? events.map((e,i) => <div key={i}>{date(e.at)} · {e.message}</div>) : "Keine Änderungen erfasst."}</div>
    <details><summary>Logtreffer · {d.issues.length} {logsAt && " · " + date(logsAt)}</summary>{d.issues.map((line,i) => <p key={i}><code>{line}</code></p>)}</details>
    <button disabled={busy} onClick={diagnose}>{busy ? "KI prüft …" : "Gerät mit KI prüfen"}</button>
    <small>Sendet Gerätekennung, aktuelle Messwerte, Tagesvergleich und bis zu je 12 letzte Änderungen und Logtreffer an deinen KI-Anbieter.</small>
    {error && <p role="alert">{error}</p>}
    {answer && <><h4>{answer.summary}</h4><p>{answer.recommendation}</p>{answer.evidence.map((e,i) => <p key={i}>{e.detail}</p>)}</>}
  </aside>;
}
