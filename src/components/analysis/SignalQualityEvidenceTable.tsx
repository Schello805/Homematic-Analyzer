import { DataGrid, usePreference } from "../../DataGrid";
import { parseCentralRssi, parseRssiComparison, RssiAssessment, rssiClass } from "../radio/RssiAssessment";

type Evidence = { source: string; detail: string };
type Filter = "all" | "attention" | "sniffer" | "without-sniffer";
type SignalRow = { name: string; ccu?: number; sniffer?: number };

function needsAttention(row: SignalRow) {
  return [row.ccu, row.sniffer].some((value) => ["medium", "weak"].includes(rssiClass(value)));
}

function worstValue(row: SignalRow) {
  const values = [row.ccu, row.sniffer].filter((value): value is number => value !== undefined);
  return values.length > 0 ? Math.min(...values) : undefined;
}


export function isSignalQualityEvidence(item: Evidence) {
  return item.source === "RSSI-Vergleich" && Boolean(parseRssiComparison(item.detail) ?? parseCentralRssi(item.detail));
}

export function SignalQualityEvidenceTable({ evidence, onImprove }: { evidence: Evidence[]; onImprove: (name: string) => void }) {
  const [filter,setFilter] = usePreference<Filter>("signal-filter","all");
  const rows:SignalRow[] = evidence.flatMap(item=>{
    const row=parseRssiComparison(item.detail) ?? parseCentralRssi(item.detail);
    return row?[row]:[];
  });
  const selected = rows.filter(row=>filter==="attention"?needsAttention(row):filter==="sniffer"?row.sniffer!=null:filter==="without-sniffer"?row.sniffer==null:true);
  return <DataGrid id="signal" rows={selected} initial="Schwächster Wert" identify={(d,i)=>d.name+i} highlight={needsAttention} columns={[
    {label:"Gerät",value:d=>d.name},
    {label:"Zentrale",value:d=>d.ccu,render:d=><RssiAssessment value={d.ccu}/>},
    {label:"Sniffer",value:d=>d.sniffer,render:d=><RssiAssessment value={d.sniffer}/>},
    {label:"Schwächster Wert",value:worstValue,render:d=><RssiAssessment value={worstValue(d)}/>},
    {label:"Aktion",value:()=>"",render:d=><button type="button" className="evidence-action" onClick={()=>onImprove(d.name)}>Empfang verbessern</button>}
  ]}>
    <select aria-label="Messwerte" value={filter} onChange={e=>setFilter(e.target.value as Filter)}>
      <option value="all">Alle Geräte</option><option value="attention">Nur auffällige</option><option value="sniffer">Mit Snifferwert</option><option value="without-sniffer">Ohne Snifferwert</option>
    </select>
  </DataGrid>;
}
