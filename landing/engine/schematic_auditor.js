const forms = (node, tag) => node.filter(item => Array.isArray(item) && item[0] === tag);
const form = (node, tag) => node.find(item => Array.isArray(item) && item[0] === tag) ?? [];
const field = (node, tag) => form(node, tag)[1] ?? "";
const property = (node, name) => forms(node, "property").find(item => item[1] === name)?.[2] ?? "";
const normalized = value => String(value ?? "").trim().toUpperCase();
const groundName = name => /^(?:[ADP]?GND(?:A|D)?|GNDAREF|VSS|VSSA|0V)$/.test(normalized(name));
const supplyName = name => /^(?:V(?:DD|CC|DDA|CCA|DDIO|DDIO2|DDUSB|CCIO|IO|CORE|BAT|IN|S|DDSMPS|REG)(?:[_-][A-Z0-9]+)?|AVDD|DVDD|IOVDD|VDD[0-9]+)$/.test(normalized(name));
const powerSymbol = component => component.libId.startsWith("power:") || component.ref.startsWith("#PWR");
const railToken = name => name.split("/").at(-1);

function readSExpression(rawText) {
  if (typeof rawText !== "string") throw new TypeError("KiCad input must be S-expression text.");
  const pattern = /\s+|[()]|"(?:[^"\\]|\\[\s\S])*"|[^\s()"]+/gy;
  const roots = [];
  const stack = [roots];
  while (pattern.lastIndex < rawText.length) {
    const offset = pattern.lastIndex;
    const match = pattern.exec(rawText);
    if (!match) throw new SyntaxError(`Invalid KiCad S-expression at offset ${offset}.`);
    const token = match[0];
    if (token === "(") {
      const list = [];
      stack.at(-1).push(list);
      stack.push(list);
    } else if (token === ")") {
      if (stack.length === 1) throw new SyntaxError(`Unexpected ')' in KiCad S-expression at offset ${offset}.`);
      stack.pop();
    } else if (!/^\s/.test(token)) {
      stack.at(-1).push(token.startsWith('"')
        ? token.slice(1, -1).replace(/\\(["\\nrt])/g, (_, char) => ({ n: "\n", r: "\r", t: "\t" }[char] ?? char))
        : token);
    }
  }
  if (stack.length !== 1 || roots.length !== 1 || !Array.isArray(roots[0])) {
    throw new SyntaxError("Expected one complete KiCad S-expression.");
  }
  return roots[0];
}

function railVoltage(name) {
  const token = normalized(railToken(name));
  if (groundName(token)) return 0;
  if (/^(?:VBUS|USB_VBUS)$/.test(token)) return 5;
  const decimal = /^([+-]?\d+(?:\.\d+)?)V$/.exec(token);
  if (decimal) return Number(decimal[1]);
  const split = /^([+-]?)(\d+)V(\d+)$/.exec(token);
  return split ? Number(`${split[1]}${split[2]}.${split[3]}`) : null;
}

function netDetails(name, aliases) {
  const voltages = [...new Set(aliases.map(railVoltage).filter(voltage => voltage !== null))];
  const isGround = voltages.includes(0);
  const positive = voltages.some(voltage => voltage > 0) || aliases.some(alias => supplyName(railToken(alias)));
  const rail = { aliases, positive, conflict: voltages.length > 1 || (isGround && positive) };
  return {
    net: { name, voltageV: voltages.length === 1 && !rail.conflict ? voltages[0] : null, isGround, connections: [] },
    rail,
  };
}

function connectPin(net, component, pin) {
  pin.net = net.name;
  net.connections.push({
    ref: component.ref, value: component.value, pinNumber: pin.number, pinName: pin.name, electricalType: pin.electricalType,
  });
}

function position(node, tag = "at") {
  const [, x, y, angle = "0"] = form(node, tag);
  return { x: Number(x), y: Number(y), angle: Number(angle) };
}

function symbolPins(definition, definitions, unit, convert, visited = new Set()) {
  if (visited.has(definition)) throw new SyntaxError("Circular KiCad symbol inheritance.");
  visited.add(definition);
  const parent = field(definition, "extends");
  const inherited = parent && (definitions.get(parent) ?? definitions.get(definition[1].replace(/[^:]+$/, parent)));
  const pins = new Map(inherited ? symbolPins(inherited, definitions, unit, convert, visited) : []);
  const sections = forms(definition, "symbol").filter(section => {
    const match = /_(\d+)_(\d+)$/.exec(section[1]);
    return match && [0, unit].includes(Number(match[1])) && [0, convert].includes(Number(match[2]));
  });
  for (const section of [definition, ...sections]) {
    for (const pin of forms(section, "pin")) pins.set(field(pin, "number"), pin);
  }
  return pins;
}

const precision = 1_000_000;
const toGrid = value => Math.round(value * precision);
const coordinate = value => toGrid(value) / precision || 0;

function worldPin(pin, at, mirror) {
  const { x, y } = position(pin);
  const angle = at.angle * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const dx = x * cos - y * sin;
  const dy = -x * sin - y * cos;
  return { x: coordinate(at.x + (mirror === "y" ? -dx : dx)), y: coordinate(at.y + (mirror === "x" ? -dy : dy)) };
}

function parseDrawing(root) {
  const definitions = new Map(forms(form(root, "lib_symbols"), "symbol").map(symbol => [symbol[1], symbol]));
  const components = new Map(), points = new Map(), placements = [], pointsByName = new Map();
  const noConnects = new Set();
  const pointsAtX = new Map(), pointsAtY = new Map();
  function point({ x, y }) {
    const gx = toGrid(x), gy = toGrid(y);
    if (!Number.isFinite(gx) || !Number.isFinite(gy)) throw new SyntaxError("Invalid KiCad schematic coordinates.");
    const key = `${gx},${gy}`;
    if (!points.has(key)) {
      const node = { x: gx, y: gy, parent: null, names: [], pins: 0, wired: false, port: false };
      node.parent = node;
      points.set(key, node);
      for (const [axis, map] of [[gx, pointsAtX], [gy, pointsAtY]]) {
        if (!map.has(axis)) map.set(axis, []);
        map.get(axis).push(node);
      }
    }
    return points.get(key);
  }

  function getRoot(node) {
    while (node.parent !== node) {
      node.parent = node.parent.parent;
      node = node.parent;
    }
    return node;
  }

  function join(a, b) {
    getRoot(b).parent = getRoot(a);
  }

  function label(node, name, priority) {
    if (!name) return;
    node.names.push({ name, priority });
    if (pointsByName.has(name)) join(pointsByName.get(name), node);
    else pointsByName.set(name, node);
  }

  for (const symbol of forms(root, "symbol")) {
    const ref = property(symbol, "Reference");
    const libId = field(symbol, "lib_id");
    if (!ref || !libId) continue;
    const value = property(symbol, "Value");
    const at = position(symbol);
    if (!components.has(ref)) components.set(ref, { ref, value, libId, at, pins: [] });
    const component = components.get(ref);
    const pins = symbolPins(definitions.get(libId) ?? [], definitions, Number(field(symbol, "unit") || 1), Number(field(symbol, "convert") || 1));
    const alternateNames = new Map(forms(symbol, "pin").map(pin => [pin[1], field(pin, "alternate")]));
    for (const [number, definition] of pins) {
      const alternate = forms(definition, "alternate").find(item => item[1] === alternateNames.get(number));
      const name = alternate ? alternate[1] : field(definition, "name");
      const electricalType = alternate ? alternate[2] : definition[1];
      const coords = worldPin(definition, at, field(symbol, "mirror"));
      const node = point(coords);
      node.pins++;
      const existing = component.pins.find(pin => pin.number === number);
      if (existing) {
        join(placements.find(item => item.pin === existing).node, node);
      } else {
        const pin = { number, name, electricalType, ...coords, net: null };
        component.pins.push(pin);
        placements.push({ component, pin, node });
      }
      if (powerSymbol(component) && !/^PWR_FLAG$/i.test(value || libId.split(":").at(-1))) {
        label(node, value || libId.split(":").at(-1), 4);
      }
    }
  }

  for (const [tag, priority] of [["label", 1], ["hierarchical_label", 2], ["global_label", 3]]) {
    for (const item of forms(root, tag)) label(point(position(item)), item[1], priority);
  }
  for (const sheet of forms(root, "sheet")) {
    for (const pin of forms(sheet, "pin")) point(position(pin)).port = true;
  }
  for (const junction of forms(root, "junction")) point(position(junction));
  for (const marker of forms(root, "no_connect")) noConnects.add(point(position(marker)));
  const segments = [];
  for (const wire of forms(root, "wire")) {
    const vertices = forms(form(wire, "pts"), "xy").map(([, x, y]) => point({ x: Number(x), y: Number(y) }));
    for (let i = 1; i < vertices.length; i++) segments.push([vertices[i - 1], vertices[i]]);
  }
  for (const [a, b] of segments) {
    // Use existing connection points only. An unmarked crossing has no point to join.
    const candidates = a.x === b.x ? pointsAtX.get(a.x) : a.y === b.y ? pointsAtY.get(a.y) : points.values();
    const dx = b.x - a.x, dy = b.y - a.y;
    for (const node of candidates) {
      if (node.x < Math.min(a.x, b.x) || node.x > Math.max(a.x, b.x)
        || node.y < Math.min(a.y, b.y) || node.y > Math.max(a.y, b.y)) continue;
      if (Math.abs(dx * (node.y - a.y) - dy * (node.x - a.x)) > Math.max(Math.abs(dx), Math.abs(dy))) continue;
      node.wired = true;
      join(a, node);
    }
  }

  const groups = new Map();
  for (const node of points.values()) {
    const key = getRoot(node);
    if (!groups.has(key)) groups.set(key, { names: [], pinCount: 0, attached: false });
    const group = groups.get(key);
    group.names.push(...node.names);
    group.pinCount += node.pins;
    group.attached ||= node.wired || node.port;
  }
  const usedNames = new Set(pointsByName.keys());
  const nets = [], rails = new Map(), netByGroup = new Map(), markedPins = new Set();
  let unnamed = 0;
  for (const [key, group] of groups) {
    if (!group.names.length && !group.attached && group.pinCount < 2) continue;
    if (!group.names.length && !group.pinCount) continue;
    group.names.sort((a, b) => b.priority - a.priority);
    let name = group.names[0]?.name;
    if (!name) {
      do { name = `Net-(${++unnamed})`; } while (usedNames.has(name));
      usedNames.add(name);
    }
    const { net, rail } = netDetails(name, [...new Set(group.names.map(item => item.name))]);
    nets.push(net);
    rails.set(name, rail);
    netByGroup.set(key, net);
  }
  for (const { component, pin, node } of placements) {
    if (noConnects.has(node)) markedPins.add(pin);
    const net = netByGroup.get(getRoot(node));
    if (net && !(markedPins.has(pin) && !node.wired && !node.names.length && node.pins === 1)) {
      connectPin(net, component, pin);
    }
  }
  return { components: [...components.values()], nets, rails, markedPins };
}

function parseNetlist(root) {
  const libIdOf = node => [field(node, "lib"), field(node, "part")].filter(Boolean).join(":");
  const libparts = new Map(forms(form(root, "libparts"), "libpart").map(part => [libIdOf(part), part]));
  const components = new Map(), pinsByRef = new Map();
  const nets = [], rails = new Map(), markedPins = new Set();
  for (const entry of forms(form(root, "components"), "comp")) {
    const ref = field(entry, "ref");
    const libId = libIdOf(form(entry, "libsource"));
    const pins = new Map(forms(form(libparts.get(libId) ?? [], "pins"), "pin").map(item => {
      const number = field(item, "num");
      return [number, { number, name: field(item, "name"), electricalType: field(item, "type"), x: null, y: null, net: null }];
    }));
    pinsByRef.set(ref, pins);
    components.set(ref, { ref, value: field(entry, "value"), libId, at: { x: null, y: null, angle: null }, pins: [] });
  }
  for (const entry of forms(form(root, "nets"), "net")) {
    const name = field(entry, "name") || `Net-(${field(entry, "code")})`;
    const isUnconnected = /(?:^|\/)unconnected-\(/i.test(name);
    const { net, rail } = netDetails(name, [name]);
    for (const node of forms(entry, "node")) {
      const component = components.get(field(node, "ref"));
      if (!component) continue;
      const pins = pinsByRef.get(component.ref);
      const number = field(node, "pin");
      const pin = pins.get(number) ?? { number, name: "", electricalType: "", x: null, y: null, net: null };
      const [type, ...flags] = field(node, "pintype").split("+");
      pin.name = field(node, "pinfunction") || pin.name;
      pin.electricalType = type || pin.electricalType;
      pins.set(number, pin);
      if (flags.includes("no_connect")) markedPins.add(pin);
      if (!isUnconnected) connectPin(net, component, pin);
    }
    if (!isUnconnected) {
      nets.push(net);
      rails.set(name, rail);
    }
  }
  for (const component of components.values()) component.pins = [...pinsByRef.get(component.ref).values()];
  return { components: [...components.values()], nets, rails, markedPins };
}

function parseBoard(rawText) {
  const root = readSExpression(rawText);
  if (root[0] === "kicad_sch") return parseDrawing(root);
  if (root[0] === "export" && form(root, "nets").length) return parseNetlist(root);
  throw new SyntaxError("Expected a KiCad kicad_sch schematic or export netlist.");
}

/** Parse the supplied sheet or an exported board netlist. Netlists do not carry pin coordinates. */
export function parseKicadSchematic(rawText) {
  const { components, nets } = parseBoard(rawText);
  return { components, nets };
}
const nameTokens = name => normalized(name).match(/[A-Z][A-Z0-9_]*[+-]?/g) ?? [];
const i2cToken = name => /^(?:I2C\d*_?)?(SDA|SCL)\d*$/.exec(name)?.[1] ?? name;
const busTokens = new Set(["SDA", "SCL", "SDI", "SDO", "SCK", "SCLK", "MOSI", "MISO", "MOSI0", "MISO0", "COPI", "CIPO", "SPI_CLK"]);
const spiTokens = new Set([...busTokens].filter(name => name !== "SDA" && name !== "SCL"));
const essential = new Set(["SDA", "SCL", "RESET", "RST", "NRESET", "NRST", "RST_N", "RESET_N", "A0", "A1", "AD0"]);
const chipSelect = new Set(["CS", "CSB", "CSN", "NCS", "CS_N", "SS"]);

function matchTarget(components, index, ref) {
  if (ref) {
    const component = components.find(item => normalized(item.ref) === normalized(ref));
    if (!component) throw new Error(`Schematic reference ${ref} was not found.`);
    return component;
  }
  const candidates = components.filter(item => !powerSymbol(item) && !item.ref.startsWith("#") && item.pins.length);
  const identity = [index.meta?.title, index.meta?.fileName?.replace(/\.pdf$/i, "")]
    .flatMap(text => normalized(text).match(/[A-Z0-9]+/g) ?? []);
  const parts = identity.filter(word => /[A-Z]/.test(word) && /\d/.test(word) && word.length >= 4);
  const pdfNames = new Set(index.pins.map(pin => normalized(pin.name)));
  const score = component => {
    const device = normalized(component.libId.split(":").at(-1));
    const value = normalized(component.value);
    const exact = [device, value].some(text => text.length >= 3
      && (identity.includes(text) || text === normalized(index.meta?.title)));
    const part = parts.some(word => [device, value].some(text => text.includes(word)));
    const pinMatches = new Set(component.pins.filter(pin => pdfNames.has(normalized(pin.name))).map(pin => normalized(pin.name)));
    const evidence = (exact ? 1000 : part ? 500 : 0) + pinMatches.size * 5;
    return evidence && evidence + (/^U\d/i.test(component.ref) ? 2 : 0);
  };
  const ranked = candidates.map(component => ({ component, score: score(component) })).sort((a, b) => b.score - a.score);
  if (!ranked.length || ranked[0].score === 0) throw new Error("No schematic symbol matches the PDF. Select a component reference.");
  if (ranked[1]?.score === ranked[0].score) {
    throw new Error(`Multiple schematic symbols match the PDF (${ranked.filter(item => item.score === ranked[0].score).map(item => item.component.ref).join(", ")}). Select a component reference.`);
  }
  return ranked[0].component;
}

function datasheetPin(pin, pdfPins) {
  const name = normalized(pin.name);
  const byNumber = pdfPins.find(item => item.pinNo !== null && String(item.pinNo) === pin.number);
  // Some PDFs describe pin muxes using GPIO numbers as names.
  return byNumber ?? pdfPins.find(item => normalized(item.name) === name);
}

function maxVoltage(value) {
  const text = value.replace(/[−–]/g, "-");
  const cells = text.split("|").map(cell => cell.trim());
  const unit = cells.at(-1).toLowerCase();
  if (cells.length > 1 && /^(?:m?v)$/.test(unit)) {
    const last = cells.at(-2);
    if (/^-?\d+(?:\.\d+)?$/.test(last)) return Number(last) / (unit === "mv" ? 1000 : 1);
    const range = /^-?\d+(?:\.\d+)?\s*(?:to|-)\s*(-?\d+(?:\.\d+)?)$/i.exec(last);
    if (range) return Number(range[1]) / (unit === "mv" ? 1000 : 1);
    return null;
  }
  const range = /\b\d+(?:\.\d+)?\s*(?:V\s*)?(?:to|…|-)\s*(\d+(?:\.\d+)?)\s*(m?V)\b/i.exec(text);
  if (range) return Number(range[1]) / (range[2].toLowerCase() === "mv" ? 1000 : 1);
  const single = /^(?:max(?:imum)?\.?\s*[:=]?\s*)?(-?\d+(?:\.\d+)?)\s*(m?V)$/i.exec(cells.at(-1));
  return single ? Number(single[1]) / (single[2].toLowerCase() === "mv" ? 1000 : 1) : null;
}

function extractLimits(index) {
  const supply = [], io = [];
  for (const spec of index.specs) {
    const description = spec.parameter;
    if (/\b(?:dropout|slew|threshold|hysteresis|ripple|offset|gain|typical|nominal)\b/i.test(description)
      || /\boutput (?:high|low|supply)\b/i.test(description)) continue;
    const names = [...new Set(nameTokens(`${description} ${spec.value.split("|")[0]}`))];
    const supplies = names.filter(supplyName);
    const signals = names.map(i2cToken).filter(name => busTokens.has(name) || /^(?:GPIO|IO)\d+$/.test(name));
    const mentionsVoltage = /\b(?:voltage|supply|operating range|max(?:imum)?)\b/i.test(description);
    const supplySpec = /\bsupply\b/i.test(description) || (supplies.length && (mentionsVoltage || supplies.includes(normalized(description))));
    const ioSpec = /\b(?:interface|digital|logic|GPIO|I\/O|IO)\b.*\bvoltage\b|\bvoltage\b.*\b(?:interface|digital|logic|GPIO|I\/O|IO)\b/i.test(description)
      || (signals.length && mentionsVoltage);
    const maxV = maxVoltage(spec.value);
    if (!Number.isFinite(maxV) || maxV <= 0) continue;
    const limit = { maxV, page: spec.page ?? null, parameter: description };
    if (supplySpec && /\bsupply\b/i.test(description)) supply.push({ ...limit, pins: supplies });
    else if (ioSpec) io.push({ ...limit, pins: signals });
    else if (supplySpec) supply.push({ ...limit, pins: supplies });
  }
  for (const pin of index.pins) {
    if (!supplyName(pin.name) || !/\b(?:voltage|supply)\b/i.test(pin.functions ?? "")) continue;
    const maxV = maxVoltage(pin.functions);
    if (maxV !== null && maxV > 0) supply.push({ maxV, page: pin.page ?? null, parameter: pin.functions, pins: [normalized(pin.name)] });
  }
  return { supply, io };
}

const lowest = limits => limits.reduce((best, limit) => !best || limit.maxV < best.maxV ? limit : best, null);

function pinLimit(limits, names, isSupply, isDigitalIo) {
  if (isSupply) {
    const named = limits.supply.filter(limit => limit.pins.some(name => names.includes(name)));
    const common = limits.supply.filter(limit => !limit.pins.length);
    return lowest([...common, ...named]);
  }
  if (isDigitalIo) {
    return lowest(limits.io.filter(limit => !limit.pins.length || limit.pins.some(name => names.includes(name))));
  }
  return null;
}

function getBranches(components, refPattern) {
  const branches = new Map();
  for (const component of components) {
    if (!refPattern.test(component.ref) || component.pins.length !== 2) continue;
    const [a, b] = component.pins.map(pin => pin.net);
    if (!a || !b || a === b) continue;
    for (const [from, to] of [[a, b], [b, a]]) {
      if (!branches.has(from)) branches.set(from, []);
      branches.get(from).push(to);
    }
  }
  return branches;
}

/** Compare one schematic component and its connected nets with the local PDF index. */
export function auditSchematicAgainstDatasheet(index, rawSchText, options = {}) {
  const { components, nets, rails, markedPins } = parseBoard(rawSchText);
  const targetComponent = matchTarget(components, index, options.ref);
  const { ref, value, pins } = targetComponent;
  if (!pins.length) throw new Error(`Schematic symbol ${ref} has no pin definitions. Export a KiCad netlist or embed its symbol library.`);
  const byNet = new Map(nets.map(net => [net.name, net]));
  const resistors = getBranches(components, /^R.*\d$/i);
  const capacitors = getBranches(components, /^C.*\d$/i);
  const datasheetLimits = extractLimits(index);
  const findings = [], pinAudit = [], checkedNets = new Set(), decouplingChecked = new Set();
  const roles = pins.map(pin => {
    const pdfPin = datasheetPin(pin, index.pins);
    const names = [...new Set([...nameTokens(pin.name), ...nameTokens(pdfPin?.name)].map(i2cToken))];
    return { pin, pdfPin, names, net: byNet.get(pin.net) };
  });
  const select = roles.find(role => role.names.some(name => chipSelect.has(name)));
  const i2cMode = Boolean(select?.net && rails.get(select.net.name).positive && !rails.get(select.net.name).conflict)
    || roles.some(role => role.names.some(name => name === "SDA" || name === "SCL") && !role.names.some(name => spiTokens.has(name)));
  const isPositive = name => rails.get(name).positive && !rails.get(name).conflict && !byNet.get(name).isGround;
  const i2cByNet = new Map();

  for (const { pin, pdfPin, names, net } of roles) {
    const isGround = names.some(groundName);
    const isSupply = !isGround && (names.some(supplyName) || pin.electricalType === "power_in");
    const aliases = net ? rails.get(net.name).aliases.map(alias => i2cToken(normalized(railToken(alias)))) : [];
    const alternate = names.some(name => busTokens.has(name) || /^GPIO\d+$/.test(name))
      ? nameTokens(pdfPin?.functions).map(i2cToken) : [];
    const i2c = ["SDA", "SCL"].find(name => {
      if (names.includes(name)) return !names.some(other => spiTokens.has(other)) || i2cMode || aliases.includes(name) || !select?.net;
      return alternate.includes(name) && (i2cMode || aliases.includes(name));
    });
    const addressStrap = i2cMode && select && names.includes("SDO") && /\b(?:address|GND for)\b/i.test(pdfPin?.functions ?? "");
    const spi = !i2c && !addressStrap && names.some(name => spiTokens.has(name));
    const isSignal = Boolean(i2c || spi);
    const isDigitalIo = isSignal || /\b(?:digital|logic|GPIO)\b/i.test(pdfPin?.type ?? "")
      || names.some(name => /^(?:GPIO|IO)\d+$/.test(name) || essential.has(name))
      || /^(?:bidirectional|tri_state|open_collector|open_emitter)$/.test(pin.electricalType);
    const isCritical = isGround || isSupply || i2c || names.some(name => essential.has(name) && name !== "SDA" && name !== "SCL");
    const pinPage = pdfPin?.page ?? null;
    const limit = pinLimit(datasheetLimits, [...names, i2c].filter(Boolean), isSupply, !isGround && isDigitalIo);
    const intentional = markedPins.has(pin) || pin.electricalType === "no_connect";
    const report = (severity, code, message, datasheetPage = pinPage) => {
      findings.push({ severity, code, ref, pin: pin.number, net: pin.net, datasheetPage, message });
    };
    pinAudit.push({ number: pin.number, name: pin.name, electricalType: pin.electricalType, net: pin.net,
      voltageV: net?.voltageV ?? null, datasheetPage: pinPage, maxVoltageV: limit?.maxV ?? null, noConnect: !net && intentional });
    if (!net) {
      if (isCritical && !intentional) report("error", "FLOATING_CRITICAL_PIN", `${pin.name} has no wire, label, or no-connect marker.`);
      continue;
    }

    const rail = rails.get(net.name);
    if (!checkedNets.has(net.name)) {
      checkedNets.add(net.name);
      if (rail.conflict) {
        report("error", "PIN_CONFLICT_OR_SHORT", `Power rails ${rail.aliases.join(", ")} are electrically joined.`);
      }
      const outputs = net.connections.filter(connection => connection.electricalType === "output");
      if (outputs.length > 1) {
        report("error", "PIN_CONFLICT_OR_SHORT", `Push-pull outputs ${outputs.map(output => `${output.ref}.${output.pinNumber}`).join(" and ")} drive the same net.`);
      }
    }
    if (!rail.conflict && ((isGround && rail.positive) || (isSupply && net.isGround)
      || (isSignal && (net.isGround || rail.positive || net.voltageV !== null)))) {
      report("error", "PIN_CONFLICT_OR_SHORT", `${pin.name} is tied directly to ${net.name}.`);
    }

    const pullups = (resistors.get(net.name) ?? []).filter(isPositive);
    const voltages = [{ name: net.name, voltageV: net.voltageV }];
    if (i2c) voltages.push(...pullups.map(name => byNet.get(name)));
    const excessive = limit && voltages.filter(source => source.voltageV !== null && source.voltageV > limit.maxV)
      .sort((a, b) => b.voltageV - a.voltageV)[0];
    if (excessive) {
      report("error", "OVER_VOLTAGE_SUPPLY", `${pin.name} sees ${excessive.voltageV} V from ${excessive.name}, above the datasheet limit of ${limit.maxV} V.`, limit.page);
    }
    if (i2c && !net.isGround && !rail.positive && !pullups.length) {
      report("warning", "MISSING_I2C_PULLUP", `${i2c} has no resistor to a positive supply rail.`);
    }
    if (i2c) {
      const previous = i2cByNet.get(net.name);
      if (previous && previous.signal !== i2c) {
        findings.push({ severity: "error", code: "PIN_CONFLICT_OR_SHORT", ref, pin: previous.pin,
          net: net.name, datasheetPage: previous.page, message: "SDA and SCL share the same electrical net." });
      }
      if (!previous) i2cByNet.set(net.name, { signal: i2c, pin: pin.number, page: pinPage });
    }
    if (isSupply && (!net.isGround && (isPositive(net.name) || net.voltageV === null)) && !rail.conflict
      && !decouplingChecked.has(net.name)) {
      decouplingChecked.add(net.name);
      if (!(capacitors.get(net.name) ?? []).some(name => byNet.get(name).isGround && !rails.get(name).conflict)) {
        report("warning", "MISSING_DECOUPLING_CAP", `${net.name} has no decoupling capacitor to ground.`);
      }
    }
  }
  const errors = findings.filter(finding => finding.severity === "error").length;
  const warnings = findings.length - errors;
  return {
    summary: { targetRef: ref, targetValue: value, netCount: nets.length, checkedPins: pins.length,
      errors, warnings, status: errors ? "FAIL" : warnings ? "WARN" : "PASS" },
    targetComponent, pinAudit, findings, datasheetLimits,
  };
}

const markdown = value => String(value ?? "—").replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>|]/g, "\\$&");
const citation = page => page ? `p. ${page}` : "—";

/** Render an audit as a board-review Markdown report. */
export function formatSchematicAuditMarkdown({ summary, pinAudit, findings }) {
  const lines = [
    "# Schematic Audit (KiCad)", "",
    "| Component | Status | Nets | Checked pins | Errors | Warnings |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    `| ${markdown(summary.targetRef)} ${markdown(summary.targetValue)} | **${summary.status}** | ${summary.netCount} | ${summary.checkedPins} | ${summary.errors} | ${summary.warnings} |`,
    "", "## Pin-by-pin audit", "",
    "| Pin | Name | Net | Rail | PDF limit | Datasheet |",
    "| --- | --- | --- | ---: | ---: | --- |",
  ];
  for (const pin of pinAudit) {
    const net = pin.net ?? (pin.noConnect ? "No-connect marker" : "Unconnected");
    const volts = value => value === null ? "—" : `${value} V`;
    lines.push(`| ${markdown(pin.number)} | ${markdown(pin.name)} | ${markdown(net)} | ${volts(pin.voltageV)} | ${volts(pin.maxVoltageV)} | ${citation(pin.datasheetPage)} |`);
  }
  lines.push("", "## Findings", "");
  if (!findings.length) lines.push("No findings.");
  for (const finding of findings) {
    lines.push(`- **${finding.severity.toUpperCase()}** ${finding.code} · ${markdown(finding.ref)} pin ${markdown(finding.pin)} · ${markdown(finding.net)} · ${citation(finding.datasheetPage)}. ${markdown(finding.message)}`);
  }
  return lines.join("\n") + "\n";
}
