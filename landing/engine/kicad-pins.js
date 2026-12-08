import { exportKiCadPinCSV } from "./exporter.js";

// Read the fourth CSV column so this shares the exporter's electrical-type rules.
// The leading columns can contain quoted commas and doubled quotes.
const electricalTypeColumn = /^(?:(?:"(?:[^"]|"")*"|[^,"]*),){3}([a-z_]+),/;

export function listKiCadPins(index) {
  const rows = exportKiCadPinCSV(index).split("\n").slice(1);
  return index.pins.map((pin, i) => {
    const match = electricalTypeColumn.exec(rows[i]);
    if (!match) throw new Error(`Invalid KiCad CSV pin row ${i + 2}`);
    return { ...pin, electricalType: match[1] };
  });
}
