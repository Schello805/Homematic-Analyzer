import assert from "node:assert/strict";
import test from "node:test";
import { explainAiEvidence, isBenignLogLine, prepareLogLines, withDeviceNames } from "./aiLogAnalyzer.js";

test("ordnet setValue-Adressen einmal zu und lässt Objekt-IDs unverändert", () => {
  const data = { devices: [
    { name: "Lampe", serial: "00151BE98DD901" },
    { name: "Schalter", address: "BidCos-RF.NEQ0115493:0" }
  ] };
  const line = 'Fehler 00151BE98DD901:6: setValue {"00151BE98DD901:6","COLOR",0}';
  assert.equal(withDeviceNames(line, data), "Lampe – " + line);
  assert.equal(withDeviceNames("NEQ0115493:1", data), "Schalter – NEQ0115493:1");
  assert.equal(withDeviceNames("Objekt-ID 65535", data), "Objekt-ID 65535");
});

test("filtert im Einsteiger-Modus nur Fehler und Warnungen", () => {
  const result = prepareLogLines([
    "ReGaHss: Info: Programm gestartet",
    "ReGaHss: Warning: Zeitüberschreitung erkannt",
    "rfd: ERROR communication failed",
    "ReGaHss: Debug: Programm beendet"
  ], "issues");

  assert.equal(result.totalLines, 4);
  assert.equal(result.matchedLines, 2);
  assert.deepEqual(result.lines, [
    "ReGaHss: Warning: Zeitüberschreitung erkannt",
    "rfd: ERROR communication failed"
  ]);
});

test("meldet keine Treffer bei normalen Logzeilen", () => {
  const result = prepareLogLines([
    "ReGaHss: Info: Programm gestartet",
    "ReGaHss: Verbose: Regel ausgewertet"
  ], "issues");

  assert.equal(result.totalLines, 2);
  assert.equal(result.matchedLines, 0);
  assert.deepEqual(result.lines, []);
});

test("wertet UNREACH=false als Entwarnung und nicht als Fehler", () => {
  const result = prepareLogLines([
    'Jun 16 19:14:02 Homematic-raspi local0.info ReGaHss: Info: Event="0001D569A581EA:0"."UNREACH"=false [execute():iseXmlRpc.cpp:334]'
  ], "issues");

  assert.equal(result.totalLines, 1);
  assert.equal(result.matchedLines, 0);
  assert.deepEqual(result.lines, []);
});

test("blendet harmlose Firmware-Update-Statuszeilen auch im Vollmodus aus", () => {
  const result = prepareLogLines([
    "HmIPServer: Info: Für Gerät Taster Flur ist kein Firmwareupdate verfügbar",
    "ReGaHss: Warning: Script timeout"
  ], "full");

  assert.equal(result.totalLines, 2);
  assert.equal(result.suppressedLines, 1);
  assert.deepEqual(result.lines, ["ReGaHss: Warning: Script timeout"]);
  assert.equal(isBenignLogLine("Device firmware update available=false"), true);
});

test("blendet harmlose ReGa XML-API Lesehinweise aus", () => {
  const unitLine = "Jul 21 14:03:01 Homematic-raspi local0.info ReGaHss: Info: metadata property 'UNIT' does not exist [GetUnitProperty():iseDOMdp.cpp:390]";
  const readFlagLine = "Jul 21 14:03:01 Homematic-raspi local0.info ReGaHss: Info: read flag is not set; operations = 4 [ReadValue():iseDOMdpHSS.cpp:133]";
  const result = prepareLogLines([unitLine, readFlagLine], "full");

  assert.equal(isBenignLogLine(unitLine), true);
  assert.equal(isBenignLogLine(readFlagLine), true);
  assert.equal(result.totalLines, 2);
  assert.equal(result.suppressedLines, 2);
  assert.deepEqual(result.lines, []);
});

test("begrenzt die vollständige Analyse auf die neuesten 500 Zeilen", () => {
  const logs = Array.from({ length: 520 }, (_, index) => `Logzeile ${index + 1}`);
  const result = prepareLogLines(logs, "full");

  assert.equal(result.totalLines, 500);
  assert.equal(result.lines.length, 500);
  assert.equal(result.lines[0], "Logzeile 21");
  assert.equal(result.lines.at(-1), "Logzeile 520");
});

test("übersetzt ENERGY_COUNTER_OVERFLOW in eine verständliche Erklärung", () => {
  const result = explainAiEvidence('Event="0001D569A581EA:6"."ENERGY_COUNTER_OVERFLOW"=true');

  assert.match(result, /Energiezähler/);
  assert.match(result, /beweist allein keinen Gerätedefekt/);
  assert.match(result, /0001D569A581EA:6/);
});

test("kennzeichnet unbekannte technische Events als Beleg statt Diagnose", () => {
  const result = explainAiEvidence('Event="0001D569A581EA:6"."SOME_UNKNOWN_STATE"=42');

  assert.match(result, /noch keine Ursache/);
  assert.match(result, /SOME_UNKNOWN_STATE/);
});

test("erklärt false-Events als Normalzustand", () => {
  const result = explainAiEvidence('Event="0001D569A581EA:0"."UNREACH"=false');

  assert.match(result, /nicht aktiv/);
  assert.match(result, /Normalzustand/);
  assert.match(result, /kein Fehler/);
});

test("setzt vorhandenen Gerätenamen in die Erklärung ein", () => {
  const result = explainAiEvidence(
    'Event="0001D569A581EA:6"."ENERGY_COUNTER_OVERFLOW"=true',
    { devices: [{ name: "Steckdose Wärmepumpe", serial: "0001D569A581EA", type: "HmIP-PSM" }] }
  );

  assert.match(result, /Steckdose Wärmepumpe/);
});
