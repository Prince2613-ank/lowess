"""Browser checks for the Devices tab (stock movements by device) and scan-to-pick."""
import asyncio
import json
import mimetypes
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
STORE_ID = '1665'


def _store_entry():
    store = json.loads((ROOT / 'stores' / STORE_ID / 'store.json').read_text(encoding='utf-8'))
    return {**store, 'store_id': STORE_ID, 'state': 'Connecticut', 'state_code': 'CT', 'map_file': 'saved', 'indoor_map_status': 'success'}


def _store_map():
    files = {'Lowes_aisle': 'aisle', 'Lowes_depertment': 'department', 'Lowes_rack': 'rack'}
    return {key: json.loads((ROOT / 'stores' / STORE_ID / f'{name}.geojson').read_text(encoding='utf-8')) for key, name in files.items()}


def test_devices_log_stock_movements_and_scan_to_pick():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass

        def send(self, status, payload, content_type='application/json'):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            path = self.path.split('?')[0]
            if path.endswith('/debug-georeference'):
                return self.send(200, b'{}')
            if path == '/api/catalog/stores':
                return self.send(200, json.dumps({'stores': [_store_entry()]}).encode())
            if path == '/api/catalog/report':
                return self.send(200, b'{}')
            if path == f'/api/catalog/stores/{STORE_ID}/map':
                return self.send(200, json.dumps(_store_map()).encode())
            if path == f'/api/catalog/stores/{STORE_ID}/details':
                return self.send(200, json.dumps(_store_entry()).encode())
            file = (ROOT / 'frontend' / path.lstrip('/')).resolve() if path != '/' else ROOT / 'frontend/index.html'
            if ROOT / 'frontend' in file.parents and file.is_file():
                return self.send(200, file.read_bytes(), mimetypes.guess_type(str(file))[0] or 'application/octet-stream')
            self.send(404, b'{"error":"not found"}')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f'http://127.0.0.1:{server.server_port}/'
    ready = "inventory.model && picking.store && picking.network && devices.storeId === '1665'"

    async def scan(page, code):
        await page.fill('#picking-scan-input', code)
        await page.press('#picking-scan-input', 'Enter')
        return await page.inner_text('#picking-scan-status')

    async def verify():
        async with async_playwright() as p:
            browser = await p.chromium.launch(channel='chrome', headless=True, args=['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
            page = await browser.new_page(viewport={'width': 1600, 'height': 960})
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            await page.route('https://**/*', lambda route: route.abort())
            await page.goto(url)
            await page.wait_for_function(ready)
            await page.evaluate("devices.feedStopped = true; stopDeviceFeed(); picking.feedStopped = true; stopOrderFeedTimer()")

            # 1. Devices tab: every device in the store, and the last two hours of movements.
            await page.locator('#ops-tab-devices').click()
            assert await page.locator('#devices-tab').is_visible()
            assert await page.locator('#devices-body tr').count() == 20  # 6 handhelds, 8 checkouts, 2 RFID, 3 cart tags, 1 PC
            assert await page.evaluate("devices.log.length") == 28
            assert await page.locator('#devices-log li').count() == 28
            await page.locator('#devices-type-filter button[data-type="pos"]').click()
            assert await page.locator('#devices-body tr').count() == 8

            # 2. A checkout sale takes stock off its rack and is logged against the lane.
            sale = await page.evaluate("""() => { DEVICE_EVENTS.sale(); const e = devices.log[0];
                const product = inventory.model.get(e.rack).products.find(p => p.sku === e.sku);
                return { type: e.type, device: e.device, delta: e.delta, after: e.after, stock: product.stock_quantity }; }""")
            assert sale['type'] == 'sale' and sale['device'].startswith('POS-') and sale['delta'] < 0
            assert sale['after'] == sale['stock']

            # 3. A cycle count that finds an item missing corrects the stock.
            await page.evaluate("const r = Math.random; Math.random = () => 0.99; DEVICE_EVENTS.count(); Math.random = r;")
            count = await page.evaluate("devices.log[0]")
            assert count['type'] == 'count' and count['delta'] == -1 and count['device'] == 'HH-06'

            # 4. Scan-to-pick: rack label first, the right rack, then the product.
            await page.locator('#ops-tab-picking').click()
            await page.evaluate("selectCart('CART-01')")
            plan = await page.evaluate("""() => { const p = planFor('CART-01'); const s = p.stops.find(x => x.rack_id === p.order[0]);
                return { rack: s.rack_id, lines: s.lines.map(e => ({ sku: e.line.sku, order: e.order_id, line: e.line.line_no, qty: e.line.quantity })) }; }""")
            assert 'rack label first' in await scan(page, plan['lines'][0]['sku'])
            assert 'Wrong rack' in await scan(page, 'R-0001')
            assert (await scan(page, plan['rack'])).startswith(f"At {plan['rack']}")
            assert 'Unknown barcode' in await scan(page, 'NOT-A-CODE')
            line = plan['lines'][0]
            stock = f"inventory.model.get('{plan['rack']}').products.find(p => p.sku === '{line['sku']}').stock_quantity"
            before = await page.evaluate(stock)
            assert (await scan(page, line['sku'])).startswith(f"Picked {line['qty']}")
            assert await page.evaluate(f"Boolean(picking.store.pick('{line['order']}', {line['line']}))")
            assert await page.evaluate(stock) == before - line['qty']
            pick = await page.evaluate("devices.log[0]")
            assert pick['type'] == 'pick' and pick['device'] == 'HH-01' and pick['user'] == 'M. Johnson'
            assert pick['ref'] == line['order'] and pick['delta'] == -line['qty'] and pick['detail'].startswith('Barcode scan')

            # 5. Undo is logged and gives the stock back; a manual edit is the back-office PC's.
            await page.evaluate(f"undoLine('{line['order']}', {line['line']})")
            undo = await page.evaluate("devices.log[0]")
            assert undo['type'] == 'undo' and undo['delta'] == line['qty']
            assert await page.evaluate(stock) == before
            await page.evaluate(f"inventory.model.changeStock('{plan['rack']}', '{line['sku']}', 5)")
            edit = await page.evaluate("devices.log[0]")
            assert edit['type'] == 'adjust' and edit['device'] == 'PC-01' and edit['delta'] == 5

            # 6. The rack's movements show in its details on the Inventory tab.
            await page.locator('#ops-tab-inventory').click()
            await page.evaluate(f"selectRack('{plan['rack']}', {{ zoom: false }})")
            assert await page.locator('#device-rack-history li').count() >= 3

            # 7. The log is kept across a reload.
            logged = await page.evaluate("devices.log.length")
            await page.reload()
            await page.wait_for_function(ready)
            assert await page.evaluate("devices.log.length") == logged

            assert not errors, errors
            await browser.close()

    try:
        asyncio.run(verify())
    finally:
        server.shutdown()
