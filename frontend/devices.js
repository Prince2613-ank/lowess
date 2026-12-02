/* ==========================================================================
 * Store devices and stock movements (the "Devices" tab), and scan-to-pick on
 * the Picking tab.
 *
 * Every change to rack stock is recorded against the device that made it:
 *   handheld scanners  - online picks (one per picking cart), receiving
 *                        put-away, returns, cycle counts
 *   checkout lanes     - store sales
 *   RFID portals       - deliveries in at the dock door, orders out at the
 *                        driver hand-off door
 *   cart beacon tags   - cart positions (the Tracking tab)
 *   back-office PC     - manual edits on the Inventory tab
 *
 * The movement log is built by watching the Rack Inventory model: each stock
 * change is compared with the last known stock and logged with the device
 * that caused it (recordDeviceMovement() names it, else it is a manual edit).
 * Checkout, receiving, returns and cycle-count devices are simulated: they
 * move stock on their own while a store is open. Scan-to-pick is real: it
 * takes codes from a USB / Bluetooth barcode scanner (keyboard input), typed
 * codes or the device camera, and the labels it prints are real Code 128
 * barcodes.
 *
 * Hooks used by the existing app:
 *   onDevicesStoreReady()                 - inventory.js, once a store's inventory is ready
 *   recordDeviceMovement(kind, info, run) - picking-workflow.js, around picks and undo
 *   onDeviceDispatch(orderIds)            - picking-workflow.js, orders handed to the driver
 *   deviceRackHistoryNode(rackId)         - inventory.js, rack details
 *   onDevicesTabChanged(tab)              - picking-workflow.js
 * ========================================================================== */

const DEVICE_LOG_PREFIX = "lowes-device-log:v1:";
const DEVICE_LOG_MAX = 400;
const DEVICE_LOG_SHOWN = 120;
const DEVICE_ONLINE_MINUTES = 15;      // a device that reported within this is "Online"
const DEVICE_LOW_BATTERY = 20;
// Simulated store activity, seconds between events: [min, max].
const DEVICE_FEED = {
    sale: [20, 60],
    receive: [180, 360],
    return: [300, 600],
    count: [240, 480],
};
const CHECKOUT_LANES = 8;              // lanes 7-8 are self-checkouts
const SCAN_REPEAT_MS = 2000;           // the camera ignores the same code for this long

const MOVEMENT_TYPES = {
    sale: { label: "Sale", group: "sale" },
    pick: { label: "Online pick", group: "pick" },
    undo: { label: "Pick undone", group: "pick" },
    receive: { label: "Received", group: "receive" },
    return: { label: "Return", group: "return" },
    count: { label: "Cycle count", group: "count" },
    adjust: { label: "Manual edit", group: "adjust" },
    dispatch: { label: "Out to driver", group: "pick" },
};

const DEVICE_TYPES = {
    handheld: "Handheld scanners",
    pos: "Checkouts",
    rfid: "RFID readers",
    tag: "Cart beacon tags",
    pc: "Back office",
};

const devices = {
    storeId: null,
    log: [],                 // newest first
    snapshot: new Map(),     // "rack|sku" -> units, the last stock seen
    pending: null,           // movement details for the stock change in progress
    unsubscribe: null,
    model: null,
    timers: {},
    feedStopped: false,
    battery: new Map(),      // device id -> battery % at page load
    loadedAt: Date.now(),
    filter: "all",
    typeFilter: "all",
    deviceFilter: null,
    storageAvailable: true,
    scan: { rackId: null, source: null, last: { code: "", at: 0 }, camera: null, status: { text: "", kind: "" } },
};

const dv$ = (id) => document.getElementById(id);
const devicesActive = () => typeof picking !== "undefined" && picking.tab === "devices";
const dvTime = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const dvNumber = new Intl.NumberFormat("en-US");

/* Seeded randomness so a store's devices look the same on every visit ------- */

function deviceRandom(seedText) {
    let seed = 2166136261;
    for (const char of seedText) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const between = ([low, high]) => (low + Math.random() * (high - low)) * 1000;
const pickOne = (items, random = Math.random) => items[Math.floor(random() * items.length)];

/* Device registry -------------------------------------------------------------- */

function deviceCarts() {
    const carts = typeof picking !== "undefined" && picking.store ? picking.store.carts : [];
    return carts.length ? carts : [
        { cart_id: "CART-01", name: "Cart 01", picker: "Picker 1" },
        { cart_id: "CART-02", name: "Cart 02", picker: "Picker 2" },
        { cart_id: "CART-03", name: "Cart 03", picker: "Picker 3" },
    ];
}

function handheldId(index) {
    return `HH-${String(index + 1).padStart(2, "0")}`;
}

// Handheld assigned to the cart an order is on (falls back to the first).
function cartHandheld(cartId) {
    const index = Math.max(0, deviceCarts().findIndex((cart) => cart.cart_id === cartId));
    return handheldId(index);
}

function deviceList() {
    const carts = deviceCarts();
    const list = carts.map((cart, i) => ({
        id: handheldId(i), type: "handheld", name: "Handheld scanner", where: cart.name, user: cart.picker,
        role: "Online order picking", cartId: cart.cart_id,
    }));
    const next = carts.length;
    list.push(
        { id: handheldId(next), type: "handheld", name: "Handheld scanner", where: "Receiving Area", user: "Receiving team", role: "Deliveries checked in and put away" },
        { id: handheldId(next + 1), type: "handheld", name: "Handheld scanner", where: "Returns Area", user: "Returns desk", role: "Returns back to stock" },
        { id: handheldId(next + 2), type: "handheld", name: "Handheld scanner", where: "Sales floor", user: "Floor team", role: "Cycle counts" },
    );
    for (let lane = 1; lane <= CHECKOUT_LANES; lane += 1) {
        const self = lane > CHECKOUT_LANES - 2;
        list.push({
            id: `POS-${String(lane).padStart(2, "0")}`, type: "pos",
            name: self ? `Self-checkout ${lane - (CHECKOUT_LANES - 2)}` : `Checkout lane ${lane}`,
            where: "Front end", user: self ? "Customers" : "Cashier", role: "Store sales",
        });
    }
    list.push(
        { id: "RFID-01", type: "rfid", name: "RFID portal", where: "Dock door", user: "Fixed reader", role: "Deliveries in" },
        { id: "RFID-02", type: "rfid", name: "RFID portal", where: "Driver hand-off door", user: "Fixed reader", role: "Online orders out" },
    );
    carts.forEach((cart, i) => list.push({
        id: `TAG-${String(i + 1).padStart(2, "0")}`, type: "tag", name: "Cart beacon tag", where: cart.name, user: cart.picker,
        role: "Cart position (Tracking tab)", cartId: cart.cart_id,
    }));
    list.push({ id: "PC-01", type: "pc", name: "Back-office computer", where: "Store office", user: "Store manager", role: "Manual stock edits" });
    return list;
}

function deviceById(id) {
    return deviceList().find((device) => device.id === id) || null;
}

function deviceBattery(device) {
    if (device.type === "pos" || device.type === "rfid" || device.type === "pc") return null;  // mains powered
    if (!devices.battery.has(device.id)) {
        const random = deviceRandom(`${devices.storeId}-${device.id}`);
        // One floor handheld is due a charge, as there always is.
        const start = device.role === "Cycle counts" ? 16 + Math.round(random() * 3) : 42 + Math.round(random() * 56);
        devices.battery.set(device.id, start);
    }
    const drained = (Date.now() - devices.loadedAt) / 60000 * (device.type === "tag" ? 0.002 : 0.05);
    return Math.max(1, Math.round(devices.battery.get(device.id) - drained));
}

function deviceLastSeen(device) {
    if (device.type === "tag") return Date.now();  // tags report every second
    const entry = devices.log.find((item) => item.device === device.id);
    return entry ? Date.parse(entry.at) : null;
}

function deviceStatus(device) {
    const battery = deviceBattery(device);
    if (battery != null && battery < DEVICE_LOW_BATTERY) return { key: "low", label: "Low battery" };
    if (device.type === "pos" || device.type === "rfid" || device.type === "tag" || device.type === "pc") return { key: "online", label: "Online" };
    const seen = deviceLastSeen(device);
    return seen && Date.now() - seen < DEVICE_ONLINE_MINUTES * 60000 ? { key: "online", label: "Online" } : { key: "idle", label: "Idle" };
}

/* Movement log ----------------------------------------------------------------- */

function deviceStorageKey() {
    return DEVICE_LOG_PREFIX + devices.storeId;
}

function readDeviceLog() {
    try {
        const saved = JSON.parse(localStorage.getItem(deviceStorageKey()) || "null");
        devices.storageAvailable = true;
        return Array.isArray(saved) ? saved : null;
    } catch (error) {
        devices.storageAvailable = false;
        return null;
    }
}

function saveDeviceLog() {
    try {
        localStorage.setItem(deviceStorageKey(), JSON.stringify(devices.log.slice(0, DEVICE_LOG_MAX)));
        devices.storageAvailable = true;
    } catch (error) {
        devices.storageAvailable = false;
    }
}

function addMovement(entry) {
    const full = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, at: new Date().toISOString(), ...entry };
    devices.log.unshift(full);
    if (devices.log.length > DEVICE_LOG_MAX) devices.log.length = DEVICE_LOG_MAX;
    saveDeviceLog();
    return full;
}

function takeSnapshot() {
    devices.snapshot.clear();
    for (const rack of inventory.model?.list() || []) {
        for (const product of rack.products) devices.snapshot.set(`${rack.rack_id}|${product.sku}`, product.stock_quantity);
    }
}

// The Rack Inventory model changed: log each product whose stock moved.
function onInventoryEvent(event) {
    if (event.type === "reset") { takeSnapshot(); renderDevicesLater(); return; }
    if (event.type !== "edit") return;
    const rack = inventory.model.get(event.rackId);
    if (!rack) return;
    const meta = devices.pending || { type: "adjust", device: "PC-01", user: "Store manager", detail: "Edited on the Inventory tab" };
    for (const product of rack.products) {
        const key = `${rack.rack_id}|${product.sku}`;
        const before = devices.snapshot.get(key) ?? product.stock_quantity;
        const delta = product.stock_quantity - before;
        devices.snapshot.set(key, product.stock_quantity);
        if (!delta) continue;
        addMovement({ ...meta, rack: rack.rack_id, sku: product.sku, product: product.product_name, delta, after: product.stock_quantity });
    }
    renderDevicesLater();
}

// Runs a stock change with the device that made it (picks, undo, resets).
function recordDeviceMovement(kind, info, run) {
    devices.pending = movementMeta(kind, info);
    try {
        return run();
    } finally {
        devices.pending = null;
    }
}

function movementMeta(kind, info = {}) {
    const store = typeof picking !== "undefined" ? picking.store : null;
    if (kind === "pick" || kind === "undo") {
        const cart = store?.cartOf(info.orderId);
        const device = cartHandheld(cart?.cart_id);
        const how = kind === "undo" ? "Undone on the handheld"
            : devices.scan.source === "camera" ? "Camera scan: rack label + product barcode"
            : devices.scan.source === "scanner" ? "Barcode scan: rack label + product barcode"
            : typeof tracking !== "undefined" && tracking.confirming ? "Scanned by the simulated picker"
            : "Confirmed on screen";
        return { type: kind, device, user: cart?.picker || "Picker", ref: info.orderId, detail: how };
    }
    if (kind === "reset") return { type: "adjust", device: "PC-01", user: "Store manager", detail: "Orders reset: picked stock returned" };
    return { type: "adjust", device: "PC-01", user: "Store manager", detail: "" };
}

function onDeviceDispatch(orderIds) {
    for (const id of orderIds) {
        addMovement({ type: "dispatch", device: "RFID-02", user: "Delivery driver", ref: id, detail: "Tagged tote read at the driver hand-off door", delta: 0 });
    }
    renderDevicesLater();
}

/* Simulated store activity: checkouts, receiving, returns, cycle counts ------- */

function stockedProducts(filter = () => true) {
    const items = [];
    for (const rack of inventory.model?.list() || []) {
        for (const product of rack.products) if (filter(product, rack)) items.push({ rack, product });
    }
    return items;
}

function applyDeviceChange(meta, rackId, sku, delta) {
    devices.pending = meta;
    let result;
    try {
        result = inventory.model.changeStock(rackId, sku, delta);
    } finally {
        devices.pending = null;
    }
    if (result.ok) refreshInventoryQuietly();
    return result;
}

// Map colours always; the panel only when nobody is typing in it.
function refreshInventoryQuietly() {
    if (typeof renderInventoryMap === "function") renderInventoryMap();
    const typing = document.activeElement?.closest?.("#inventory-details, #inventory-search, .inventory-filters");
    if (!typing && typeof renderInventoryPanel === "function") renderInventoryPanel();
}

const DEVICE_EVENTS = {
    sale() {
        const item = pickOne(stockedProducts((product) => product.stock_quantity > 0));
        if (!item) return;
        const lane = Math.ceil(Math.random() * CHECKOUT_LANES);
        const quantity = Math.min(item.product.stock_quantity, Math.random() < 0.8 ? 1 : 2);
        applyDeviceChange({
            type: "sale", device: `POS-${String(lane).padStart(2, "0")}`, user: lane > CHECKOUT_LANES - 2 ? "Customer" : "Cashier",
            ref: `Receipt ${Math.floor(100000 + Math.random() * 900000)}`, detail: "Scanned at checkout",
        }, item.rack.rack_id, item.product.sku, -quantity);
    },
    receive() {
        const low = stockedProducts((product, rack) => product.stock_quantity <= product.reorder_point && rack.available_capacity > 0);
        const item = pickOne(low.length ? low : stockedProducts((product, rack) => rack.available_capacity > 0));
        if (!item) return;
        const cases = 1 + Math.floor(Math.random() * 3);
        const slots = Math.min(cases, item.rack.available_capacity);
        const quantity = Math.max(1, slots * item.product.units_per_slot - (item.product.stock_quantity % item.product.units_per_slot));
        const po = `PO-${Math.floor(40000 + Math.random() * 9999)}`;
        addMovement({ type: "receive", device: "RFID-01", user: "Fixed reader", ref: po, detail: `Delivery pallet read at the dock door · ${item.product.product_name}`, delta: 0, rack: item.rack.rack_id, sku: item.product.sku, product: item.product.product_name, after: item.product.stock_quantity, info: true });
        applyDeviceChange({ type: "receive", device: handheldId(deviceCarts().length), user: "Receiving team", ref: po, detail: "Put away: rack label + case barcode scanned" },
            item.rack.rack_id, item.product.sku, quantity);
    },
    return() {
        const item = pickOne(stockedProducts((product, rack) => rack.available_capacity > 0 || product.stock_quantity % product.units_per_slot !== 0));
        if (!item) return;
        applyDeviceChange({ type: "return", device: handheldId(deviceCarts().length + 1), user: "Returns desk", ref: `RMA-${Math.floor(1000 + Math.random() * 8999)}`, detail: "Inspected and back to stock" },
            item.rack.rack_id, item.product.sku, 1);
    },
    count() {
        const item = pickOne(stockedProducts((product) => product.stock_quantity > 0));
        if (!item) return;
        const device = handheldId(deviceCarts().length + 2);
        const expected = item.product.stock_quantity;
        if (Math.random() < 0.7) {
            addMovement({ type: "count", device, user: "Floor team", detail: `Counted ${expected}, matches the system`, delta: 0,
                rack: item.rack.rack_id, sku: item.product.sku, product: item.product.product_name, after: expected });
            renderDevicesLater();
            return;
        }
        applyDeviceChange({ type: "count", device, user: "Floor team", detail: `Counted ${expected - 1}, system said ${expected}: 1 missing` },
            item.rack.rack_id, item.product.sku, -1);
    },
};

function stopDeviceFeed() {
    for (const timer of Object.values(devices.timers)) window.clearTimeout(timer);
    devices.timers = {};
}

function startDeviceFeed() {
    stopDeviceFeed();
    if (devices.feedStopped || !inventory.model) return;
    for (const [kind, range] of Object.entries(DEVICE_FEED)) {
        const schedule = (first) => {
            devices.timers[kind] = window.setTimeout(() => {
                if (!inventory.model || devices.storeId !== state.currentStoreId) return;
                DEVICE_EVENTS[kind]();
                schedule(false);
            }, first ? between([range[0] / 4, range[0]]) : between(range));
        };
        schedule(true);
    }
}

// A store opened for the first time on this browser gets the last two hours
// of device activity, as the devices would have reported it.
function seedDeviceHistory() {
    const random = deviceRandom(`history-${devices.storeId}`);
    const items = stockedProducts((product) => product.stock_quantity > 0);
    if (!items.length) return;
    const now = Date.now();
    const used = new Set();
    const entries = [];
    const take = () => {
        for (let tries = 0; tries < 20; tries += 1) {
            const item = items[Math.floor(random() * items.length)];
            if (!used.has(item.product.sku)) { used.add(item.product.sku); return item; }
        }
        return items[Math.floor(random() * items.length)];
    };
    for (let i = 0; i < 28; i += 1) {
        const at = new Date(now - (i + 1) * (3 + random() * 4) * 60000).toISOString();
        const item = take();
        const base = { at, rack: item.rack.rack_id, sku: item.product.sku, product: item.product.product_name, after: item.product.stock_quantity };
        const roll = random();
        if (roll < 0.62) {
            const lane = 1 + Math.floor(random() * CHECKOUT_LANES);
            entries.push({ ...base, type: "sale", device: `POS-${String(lane).padStart(2, "0")}`, user: lane > CHECKOUT_LANES - 2 ? "Customer" : "Cashier",
                ref: `Receipt ${Math.floor(100000 + random() * 900000)}`, detail: "Scanned at checkout", delta: -(random() < 0.8 ? 1 : 2) });
        } else if (roll < 0.76) {
            entries.push({ ...base, type: "receive", device: handheldId(deviceCarts().length), user: "Receiving team", ref: `PO-${Math.floor(40000 + random() * 9999)}`,
                detail: "Put away: rack label + case barcode scanned", delta: item.product.units_per_slot * (1 + Math.floor(random() * 2)) });
        } else if (roll < 0.86) {
            entries.push({ ...base, type: "return", device: handheldId(deviceCarts().length + 1), user: "Returns desk", ref: `RMA-${Math.floor(1000 + random() * 8999)}`, detail: "Inspected and back to stock", delta: 1 });
        } else {
            entries.push({ ...base, type: "count", device: handheldId(deviceCarts().length + 2), user: "Floor team", detail: `Counted ${item.product.stock_quantity}, matches the system`, delta: 0 });
        }
    }
    devices.log = entries.map((entry, i) => ({ id: `seed-${i}`, ...entry }));
    saveDeviceLog();
}

/* Scan to pick (Picking tab) --------------------------------------------------- */

let deviceAudio = null;
function deviceBeep(ok) {
    try {
        deviceAudio ||= new (window.AudioContext || window.webkitAudioContext)();
        const osc = deviceAudio.createOscillator(), gain = deviceAudio.createGain();
        osc.frequency.value = ok ? 1760 : 220;
        osc.type = ok ? "sine" : "square";
        gain.gain.value = 0.06;
        osc.connect(gain).connect(deviceAudio.destination);
        osc.start();
        osc.stop(deviceAudio.currentTime + (ok ? 0.09 : 0.25));
    } catch (error) { /* sound is optional */ }
}

function setScanStatus(text, kind = "") {
    devices.scan.status = { text, kind };
    renderScanBox();
}

function scanCart() {
    return typeof selectedCart === "function" ? selectedCart() : null;
}

function scanStops(cart) {
    const plan = cart && typeof planFor === "function" ? planFor(cart.cart_id) : null;
    return { plan, stops: plan?.stops || [] };
}

function nextStopId(plan) {
    return plan?.order?.[0] || null;
}

function describeLines(lines) {
    return lines.map((entry) => `${entry.line.quantity} × ${entry.line.product_name} (${entry.line.sku})`).join(", ");
}

// One code from the scanner, the camera or the keyboard.
function handleScan(code, source = "scanner") {
    const text = String(code || "").trim().toUpperCase();
    if (!text) return;
    const cart = scanCart();
    if (!picking.store || !cart) { deviceBeep(false); setScanStatus("Select a cart first.", "error"); return; }
    if (!cart.orders.length) { deviceBeep(false); setScanStatus(`${cart.name} has no orders. Assign orders to it first.`, "error"); return; }
    const { plan, stops } = scanStops(cart);
    const open = stops.filter((stop) => !stop.done);

    // A rack label.
    if (inventory.model?.get(text)) {
        const stop = open.find((s) => s.rack_id === text);
        if (!stop) {
            devices.scan.rackId = null;
            deviceBeep(false);
            const done = stops.some((s) => s.rack_id === text);
            setScanStatus(done ? `${text} is already picked for ${cart.name}.` : `Wrong rack: ${text} is not on ${cart.name}'s route.${nextStopId(plan) ? ` Next stop is ${nextStopId(plan)}.` : ""}`, "error");
            return;
        }
        devices.scan.rackId = text;
        deviceBeep(true);
        const next = nextStopId(plan);
        const lines = stop.lines.filter((entry) => !entry.picked);
        setScanStatus(`At ${text}${next && next !== text ? ` (not the planned next stop, ${next})` : ""}. Now scan: ${describeLines(lines)}.`, "ok");
        if (typeof selectRack === "function") selectRack(text, { zoom: true });
        return;
    }

    // A product barcode: needs the rack scanned first.
    if (!devices.scan.rackId) {
        deviceBeep(false);
        setScanStatus(`Scan the rack label first${nextStopId(plan) ? ` (next stop: ${nextStopId(plan)})` : ""}.`, "error");
        return;
    }
    const stop = open.find((s) => s.rack_id === devices.scan.rackId);
    const entry = stop?.lines.find((item) => !item.picked && item.line.sku === text);
    if (!entry) {
        const elsewhere = open.find((s) => s.lines.some((item) => !item.picked && item.line.sku === text));
        const known = inventory.model?.list().some((rack) => rack.products.some((product) => product.sku === text));
        deviceBeep(false);
        setScanStatus(elsewhere ? `Wrong product for this rack: ${text} is picked at ${elsewhere.rack_id}.`
            : known ? `${text} is not on ${cart.name}'s orders at ${devices.scan.rackId}.`
            : `Unknown barcode: ${text}.`, "error");
        return;
    }
    const before = picking.message;
    const rackId = devices.scan.rackId;
    devices.scan.source = source;
    try {
        pickLine(entry.order_id, entry.line.line_no);
    } finally {
        devices.scan.source = null;
    }
    const picked = picking.store.pick(entry.order_id, entry.line.line_no);
    if (!picked) {
        deviceBeep(false);
        setScanStatus(picking.message?.text && picking.message !== before ? picking.message.text : "The pick was not recorded.", "error");
        return;
    }
    deviceBeep(true);
    const left = picking.store.available(inventory.model, entry.line);
    const { plan: after } = scanStops(cart);
    const rackDone = !after?.stops.find((s) => s.rack_id === rackId)?.lines.some((item) => !item.picked);
    devices.scan.rackId = rackDone ? null : rackId;
    const next = nextStopId(after);
    setScanStatus(`Picked ${entry.line.quantity} × ${entry.line.product_name} for ${entry.order_id} at ${rackId} · ${left} left on the shelf.`
        + (rackDone ? (next ? ` ${rackId} done. Next stop: ${next}.` : " All stops done: take the cart to Pack & Dispatch.") : ""), "ok");
}

function renderScanBox() {
    const box = dv$("picking-scan");
    if (!box) return;
    const cart = scanCart();
    const device = cart ? deviceById(cartHandheld(cart.cart_id)) : null;
    dv$("picking-scan-device").textContent = device ? `${device.id} · ${device.user}` : "";
    const status = dv$("picking-scan-status");
    const { plan } = scanStops(cart);
    const prompt = !cart?.orders.length ? "Assign orders to a cart, then scan its rack labels and products here."
        : devices.scan.rackId ? `At ${devices.scan.rackId}: scan a product.`
        : nextStopId(plan) ? `Scan the rack label at ${nextStopId(plan)} to start.` : "All stops done: take the cart to Pack & Dispatch.";
    status.textContent = devices.scan.status.text || prompt;
    status.className = `picking-scan-status${devices.scan.status.kind ? ` ${devices.scan.status.kind}` : ""}`;
    dv$("picking-scan-camera").textContent = devices.scan.camera ? "Stop camera" : "Camera";
}

/* Camera scanning: the browser's barcode reader, else ZXing (vendored) -------- */

function loadDeviceScript(src, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.onload = () => (window[globalName] ? resolve(window[globalName]) : reject(new Error(`${globalName} did not load`)));
        script.onerror = () => reject(new Error(`Could not load ${src}`));
        document.head.append(script);
    });
}

function onCameraCode(code) {
    const now = Date.now();
    if (code === devices.scan.last.code && now - devices.scan.last.at < SCAN_REPEAT_MS) return;
    devices.scan.last = { code, at: now };
    handleScan(code, "camera");
}

async function startCamera() {
    const video = dv$("picking-scan-video");
    if (!navigator.mediaDevices?.getUserMedia) {
        setScanStatus("This browser cannot use the camera here (it needs HTTPS or localhost).", "error");
        return;
    }
    dv$("picking-scan-video-wrap").hidden = false;
    const camera = { stream: null, timer: null, reader: null };
    devices.scan.camera = camera;
    renderScanBox();
    try {
        const formats = "BarcodeDetector" in window ? await window.BarcodeDetector.getSupportedFormats() : [];
        if (formats.includes("code_128")) {
            camera.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
            video.srcObject = camera.stream;
            await video.play();
            const detector = new window.BarcodeDetector({ formats: formats.filter((f) => ["code_128", "code_39", "qr_code", "ean_13", "upc_a"].includes(f)) });
            camera.timer = window.setInterval(async () => {
                if (video.readyState < 2) return;
                try {
                    const found = await detector.detect(video);
                    if (found[0]?.rawValue) onCameraCode(found[0].rawValue);
                } catch (error) { /* next frame */ }
            }, 250);
        } else {
            const ZXing = await loadDeviceScript("vendor/zxing/zxing-library.min.js", "ZXing");
            if (devices.scan.camera !== camera) return;
            camera.reader = new ZXing.BrowserMultiFormatReader();
            await camera.reader.decodeFromVideoDevice(undefined, video, (result) => { if (result) onCameraCode(result.getText()); });
        }
        setScanStatus("Camera on: hold a rack label or product barcode in front of it.", "");
    } catch (error) {
        stopCamera();
        setScanStatus(`Camera not available: ${error.message || error.name}.`, "error");
    }
}

function stopCamera() {
    const camera = devices.scan.camera;
    devices.scan.camera = null;
    if (camera) {
        window.clearInterval(camera.timer);
        camera.stream?.getTracks().forEach((track) => track.stop());
        try { camera.reader?.reset(); } catch (error) { /* already stopped */ }
    }
    const video = dv$("picking-scan-video");
    if (video) video.srcObject = null;
    if (dv$("picking-scan-video-wrap")) dv$("picking-scan-video-wrap").hidden = true;
    renderScanBox();
}

/* Printable barcode labels (Code 128) ----------------------------------------- */

function barcodeSvg(text, height = 56) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    window.JsBarcode(svg, text, { format: "CODE128", width: 2, height, fontSize: 14, margin: 6, textMargin: 2 });
    return svg.outerHTML;
}

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function printScanLabels() {
    const cart = scanCart();
    const { plan, stops } = scanStops(cart);
    const open = stops.filter((stop) => !stop.done);
    if (!cart || !open.length) { setScanStatus("No stops left to print labels for. Assign orders to the cart first.", "error"); return; }
    const win = window.open("", "_blank");
    if (!win) { setScanStatus("The label window was blocked: allow pop-ups for this site.", "error"); return; }
    try {
        await loadDeviceScript("vendor/jsbarcode/JsBarcode.code128.min.js", "JsBarcode");
    } catch (error) {
        win.close();
        setScanStatus(error.message, "error");
        return;
    }
    const order = (plan?.order || []).concat(open.map((s) => s.rack_id).filter((id) => !(plan?.order || []).includes(id)));
    const cards = order.map((rackId) => open.find((s) => s.rack_id === rackId)).filter(Boolean).map((stop, i) => {
        const rack = inventory.model.get(stop.rack_id);
        const products = [...new Map(stop.lines.filter((e) => !e.picked).map((e) => [e.line.sku, e.line])).values()];
        return `<section class="stop"><h2>Stop ${i + 1}</h2>
            <div class="label rack"><div class="kind">RACK</div>${barcodeSvg(stop.rack_id, 70)}<div class="meta">Aisle ${escapeHtml(rack?.aisle_id ?? "—")} · ${escapeHtml(rack?.department || "")}</div></div>
            ${products.map((line) => `<div class="label"><div class="kind">PRODUCT</div>${barcodeSvg(line.sku)}<div class="meta">${escapeHtml(line.product_name)}</div></div>`).join("")}
        </section>`;
    }).join("");
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(cart.name)} labels</title><style>
        body { font: 13px system-ui, sans-serif; margin: 20px; color: #111; }
        header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
        h1 { font-size: 18px; margin: 0; } h2 { font-size: 13px; margin: 0 0 6px; color: #475569; }
        .stop { break-inside: avoid; margin-bottom: 16px; display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; }
        .stop h2 { flex-basis: 100%; }
        .label { border: 1px dashed #94a3b8; border-radius: 6px; padding: 6px 10px; text-align: center; }
        .label.rack { border: 2px solid #111; }
        .kind { font-size: 10px; letter-spacing: .08em; color: #64748b; }
        .meta { font-size: 11px; max-width: 260px; }
        button { padding: 6px 14px; font: inherit; }
        @media print { button, .hint { display: none; } body { margin: 8mm; } }
    </style></head><body><header><div><h1>${escapeHtml(cart.name)} · ${escapeHtml(cart.picker)} · scan labels</h1>
        <div class="hint">Print and stick each rack label on its rack. Scan the rack label, then the product label, on the Picking tab.</div></div>
        <button onclick="print()">Print</button></header>${cards}</body></html>`);
    win.document.close();
}

/* Devices tab ------------------------------------------------------------------- */

let devicesRenderQueued = false;
function renderDevicesLater() {
    if (devicesRenderQueued) return;
    devicesRenderQueued = true;
    window.requestAnimationFrame(() => {
        devicesRenderQueued = false;
        if (devicesActive()) renderDevicesPanel();
        if (typeof inventory !== "undefined" && inventory.selectedId) refreshRackHistory();
    });
}

function relativeTime(ms) {
    if (ms == null) return "No activity yet";
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 1) return "Just now";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    return `${hours} h ${minutes % 60} min ago`;
}

function isToday(iso) {
    const date = new Date(iso), now = new Date();
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}

function renderDeviceStats() {
    const list = deviceList();
    const online = list.filter((device) => deviceStatus(device).key === "online").length;
    const today = devices.log.filter((entry) => isToday(entry.at));
    const sum = (type, sign) => today.filter((e) => e.type === type).reduce((total, e) => total + Math.max(0, sign * (e.delta || 0)), 0);
    const tile = (value, label, note) => h("div", { className: "activity-stat" }, h("strong", {}, value), h("span", {}, label), h("small", {}, note));
    dv$("devices-stats").replaceChildren(
        tile(`${online} / ${list.length}`, "Devices online", `${list.filter((d) => deviceStatus(d).key === "low").length} need charging`),
        tile(dvNumber.format(today.length), "Scans today", "every stock movement is a scan"),
        tile(dvNumber.format(sum("sale", -1)), "Units sold today", "checkout scans"),
        tile(dvNumber.format(sum("receive", 1) + sum("return", 1)), "Units in today", "deliveries and returns"),
    );
}

function renderDeviceTable() {
    const list = deviceList().filter((device) => devices.typeFilter === "all" || device.type === devices.typeFilter);
    for (const button of document.querySelectorAll("#devices-type-filter button")) button.setAttribute("aria-pressed", String(button.dataset.type === devices.typeFilter));
    dv$("devices-body").replaceChildren(...list.map((device) => {
        const status = deviceStatus(device);
        const battery = deviceBattery(device);
        const selected = devices.deviceFilter === device.id;
        return h("tr", { className: selected ? "selected" : "", dataset: { deviceId: device.id } },
            h("td", {}, h("button", {
                type: "button", className: "inventory-link-button", title: "Show this device's stock movements",
                onClick: () => { devices.deviceFilter = selected ? null : device.id; renderDevicesPanel(); },
            }, device.id), h("div", { className: "sku" }, device.name)),
            h("td", {}, device.where, h("div", { className: "sku" }, device.user)),
            h("td", {}, h("span", { className: `device-status ${status.key}` }, status.label), h("div", { className: "sku" }, relativeTime(deviceLastSeen(device)))),
            h("td", { className: "num" }, battery == null ? "Mains" : `${battery}%`));
    }));
}

function movementNode(entry) {
    const type = MOVEMENT_TYPES[entry.type] || MOVEMENT_TYPES.adjust;
    const device = deviceById(entry.device);
    const amount = entry.delta ? `${entry.delta > 0 ? "+" : "−"}${Math.abs(entry.delta)} ` : "";
    const title = entry.type === "dispatch" ? `${entry.ref} out to the delivery driver`
        : entry.type === "count" && !entry.delta ? `Count OK · ${entry.product}`
        : entry.info ? `Delivery ${entry.ref} arrived`
        : `${amount}${entry.product}`;
    const parts = [
        entry.rack, `${entry.device}${device ? ` ${device.name}` : ""}`, entry.user, entry.ref && !entry.info && entry.type !== "dispatch" ? entry.ref : null,
        entry.detail, entry.after != null && entry.delta ? `${dvNumber.format(entry.after)} left` : null,
    ].filter(Boolean);
    return h("li", { className: `tracking-event device-move ${type.group}${entry.type === "count" && entry.delta ? " warn" : ""}` },
        h("button", {
            type: "button", title: entry.rack ? "Show the rack on the map" : "",
            onClick: () => { if (entry.rack && typeof selectRack === "function") selectRack(entry.rack, { zoom: true }); },
        },
        h("span", { className: "tracking-event-time" }, dvTime.format(new Date(entry.at))),
        h("span", { className: "tracking-event-body" },
            h("strong", {}, h("em", { className: `device-move-type ${type.group}` }, type.label), " ", title),
            h("span", {}, parts.join(" · ")))));
}

function filteredMovements() {
    return devices.log.filter((entry) => {
        if (devices.deviceFilter && entry.device !== devices.deviceFilter) return false;
        if (devices.filter === "all") return true;
        return (MOVEMENT_TYPES[entry.type] || MOVEMENT_TYPES.adjust).group === devices.filter;
    });
}

function renderMovementLog() {
    for (const button of document.querySelectorAll("#devices-log-filter button")) button.setAttribute("aria-pressed", String(button.dataset.filter === devices.filter));
    const rows = filteredMovements();
    const device = devices.deviceFilter ? deviceById(devices.deviceFilter) : null;
    dv$("devices-log-count").textContent = `${rows.length} movement${rows.length === 1 ? "" : "s"}`;
    dv$("devices-log-device").hidden = !device;
    dv$("devices-log-device").replaceChildren(...(device ? [
        `Only ${device.id} ${device.name} (${device.where}). `,
        h("button", { type: "button", className: "inventory-link-button", onClick: () => { devices.deviceFilter = null; renderDevicesPanel(); } }, "Show all devices"),
    ] : []));
    dv$("devices-log").replaceChildren(...(rows.length ? rows.slice(0, DEVICE_LOG_SHOWN).map(movementNode)
        : [h("li", { className: "empty" }, "No stock movements yet.")]));
}

function renderDevicesPanel() {
    const ready = Boolean(inventory.model && devices.storeId === state.currentStoreId);
    dv$("devices-content").hidden = !ready;
    const message = dv$("devices-message");
    message.hidden = ready;
    message.textContent = !state.currentStoreId ? "Select a store with an indoor map to see its devices." : "Loading devices…";
    if (!ready) return;
    renderDeviceStats();
    renderDeviceTable();
    renderMovementLog();
    dv$("devices-storage-note").hidden = devices.storageAvailable;
}

/* Rack details (Inventory tab): the rack's latest movements -------------------- */

function deviceRackHistoryNode(rackId) {
    const rows = devices.log.filter((entry) => entry.rack === rackId && (entry.delta || entry.type === "count")).slice(0, 5);
    return h("div", { className: "device-rack-history", id: "device-rack-history", dataset: { rackId } },
        h("div", { className: "inventory-edit-title" }, "Recent stock movements"),
        rows.length ? h("ol", { className: "tracking-events" }, rows.map(movementNode))
            : h("p", { className: "picking-muted" }, "No movements recorded on this rack yet."));
}

function refreshRackHistory() {
    const node = dv$("device-rack-history");
    if (node && node.dataset.rackId === inventory.selectedId) node.replaceWith(deviceRackHistoryNode(inventory.selectedId));
}

/* Hooks ------------------------------------------------------------------------- */

// Called by the store map once a store's inventory is ready (inventory.js).
function onDevicesStoreReady() {
    const storeId = state.currentStoreId;
    if (devices.storeId !== storeId) {
        stopDeviceFeed();
        stopCamera();
        Object.assign(devices, { storeId, log: [], deviceFilter: null, loadedAt: Date.now() });
        devices.battery.clear();
        devices.scan.rackId = null;
        devices.scan.status = { text: "", kind: "" };
        const saved = readDeviceLog();
        if (saved) devices.log = saved;
    }
    if (devices.model !== inventory.model) {
        devices.unsubscribe?.();
        devices.model = inventory.model;
        devices.unsubscribe = inventory.model?.subscribe?.(onInventoryEvent) || null;
        takeSnapshot();
        if (!devices.log.length && inventory.model) seedDeviceHistory();
    }
    startDeviceFeed();
    renderScanBox();
    if (devicesActive()) renderDevicesPanel();
}

// Called when the panel's tab changes (picking-workflow.js).
function onDevicesTabChanged(tab) {
    if (tab === "devices") renderDevicesPanel();
    if (tab !== "picking" && devices.scan.camera) stopCamera();
    if (tab === "picking") renderScanBox();
}

// The picking panel redrew (cart chosen, pick made): keep the scan box in step.
function onPickingRendered() {
    const cart = scanCart();
    if (devices.scan.rackId && cart) {
        const stop = scanStops(cart).stops.find((s) => s.rack_id === devices.scan.rackId);
        if (!stop || stop.done) devices.scan.rackId = null;
    }
    renderScanBox();
}

function wireDevicesPanel() {
    dv$("picking-scan-form")?.addEventListener("submit", (event) => {
        event.preventDefault();
        const input = dv$("picking-scan-input");
        handleScan(input.value, "scanner");
        input.value = "";
        input.focus();
    });
    dv$("picking-scan-camera")?.addEventListener("click", () => (devices.scan.camera ? stopCamera() : startCamera()));
    dv$("picking-scan-labels")?.addEventListener("click", printScanLabels);
    for (const button of document.querySelectorAll("#devices-type-filter button")) {
        button.addEventListener("click", () => { devices.typeFilter = button.dataset.type; renderDeviceTable(); });
    }
    for (const button of document.querySelectorAll("#devices-log-filter button")) {
        button.addEventListener("click", () => { devices.filter = button.dataset.filter; renderMovementLog(); });
    }
    // Device "last seen" and battery tick over while the tab is open.
    window.setInterval(() => { if (devicesActive()) { renderDeviceStats(); renderDeviceTable(); } }, 30000);
}

document.addEventListener("DOMContentLoaded", wireDevicesPanel);
