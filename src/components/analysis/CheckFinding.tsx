import type { AnalysisCheck } from "../../types";
import { statusLabel } from "../../appHelpers";
import "./CheckFinding.css";

const expected: Record<string,string> = {
  "ccu-connection": "Die Zentrale antwortet und liefert die Geräteliste.",
  "xml-api": "Der Analyzer kann die Gerätedaten über die XML-API lesen.",
  "remote-exposure": "Die Zentrale ist nur im Heimnetz oder über VPN erreichbar.",
  "alarm-messages": "Keine aktiven Alarmmeldungen.",
  "service-messages": "Die CCU meldet keine offenen Störungen.",
  "duty-cycle": "Unter 50 % ist unauffällig. Ab 50 % erhöht, ab 70 % Warnung, ab 90 % kritisch.",
  batteries: "Nach dem nächsten Gerätekontakt meldet die CCU keinen niedrigen Batteriestand mehr.",
  reachability: "Die CCU erreicht das Gerät wieder und die Kommunikationsstörung verschwindet.",
  "config-pending": "Das Gerät hat die neuen Einstellungen übernommen. Die CCU meldet keine ausstehende Übertragung mehr.",
  "firmware-overview": "Die Firmware passt zum jeweiligen Gerätemodell. Unterschiedliche Versionen können beabsichtigt sein.",
  logs: "Im aktuellen Logauszug treten keine weiteren Meldungen desselben Fehlers auf.",
  "external-access": "Nur bekannte, autorisierte Systeme greifen auf die Zentrale zu."
};

export function needsAction(check: AnalysisCheck) {
  return ["critical","warning","improvement"].includes(check.status);
}

function goal(check: AnalysisCheck) {
  if (check.id.endsWith("-release") || check.id.startsWith("addon-release-")) {
    return check.status === "improvement"
      ? "Die Versionsprüfung erreicht die Update-Quelle. Ob ein Update vorliegt, ist noch offen."
      : "Installierte und verfügbare Version stimmen nach dem Update überein.";
  }
  if (check.id === "signal-strength") {
    return check.evidence.some(item => item.source === "RSSI-Vergleich")
      ? "Für diese Prüfung gilt ein Empfang stärker als −85 dBm als unauffällig. Ab −95 dBm oder schwächer erscheint eine Warnung."
      : "Die Messwerte lassen sich einem CCU-Gerät zuordnen. Für den Sniffer sind mindestens drei Telegramme nötig.";
  }
  return expected[check.id];
}

export function CheckFinding({check}: {check:AnalysisCheck}) {
  const target = goal(check);
  const action = check.status === "critical" ? "Jetzt prüfen" : check.status === "warning" ? "Nächster Schritt" : "So kannst du es verbessern";
  return <dl className={"finding status-" + check.status} aria-label={statusLabel[check.status]}>
    <div><dt>{check.status === "improvement" ? "Hinweis" : "Befund"}</dt><dd>{check.summary}</dd></div>
    {target && <div><dt>Ziel</dt><dd>{target}</dd></div>}
    <div><dt>{action}</dt><dd>{check.recommendation}</dd></div>
  </dl>;
}
