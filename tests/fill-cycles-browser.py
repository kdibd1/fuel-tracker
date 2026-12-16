"""Isolated mobile/browser checks; the real cloud API is never contacted."""
import base64
import json
from datetime import datetime
import os
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright, expect

BASE = os.getenv('FUEL_TEST_URL', 'http://127.0.0.1:8067')

def run(pw, width, height, mobile):
    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM'),
                                 args=['--no-sandbox'])
    context = browser.new_context(viewport={'width': width, 'height': height},
                                  is_mobile=mobile, has_touch=mobile,
                                  timezone_id='Australia/Brisbane')
    remote = [
        dict(id='opening', vehicle_id='v1', fill_date='2026-11-20', distance_km=430, litres=45,
             price_per_litre=2.29, odometer_km=1000, fill_type='full',
             created_at='2026-11-20T03:00:00Z'),
        dict(id='legacy', vehicle_id='v2', fill_date='2026-11-20', distance_km=500, litres=35,
             price_per_litre=2.00, odometer_km=None, fill_type=None,
             created_at='2026-11-20T03:00:00Z')
    ]
    vehicles = [dict(id='v1', rego='TEST1', nickname='Test diesel'),
                dict(id='v2', rego='LEGACY', nickname='Legacy car')]
    sent = []
    offline = False
    accounts = {email + '@example.invalid': '00000000-0000-4000-8000-00000000000' + str(i)
                for i, email in enumerate(('kobie', 'wifey', 'outsider'), 1)}
    tokens = {}
    anonymous_data_requests = []

    def fake_token(uid):
        segment = lambda obj: base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip('=')
        token = segment({'alg':'HS256','typ':'JWT'}) + '.' + segment({'sub':uid,'role':'authenticated','exp':1797350400}) + '.test'
        tokens[token] = uid
        return token

    def login(page, person):
        page.locator('#fuelEmail').fill(person + '@example.invalid')
        page.locator('#fuelPassword').fill('fixture-password')
        page.locator('#signInButton').click()


    def mock(route):
        request = route.request
        url = urlparse(request.url)
        if request.url == BASE + '/config.js':
            return route.fulfill(content_type='application/javascript', body=(
                "window.FUEL_TRACKER_CONFIG = {supabaseUrl: 'https://fuel-fixture.invalid', "
                "supabasePublishableKey: 'mock-key', workspace: 'test'};"
            ))
        if request.url.startswith(BASE + '/'):
            return route.continue_()
        if url.hostname != 'fuel-fixture.invalid':
            return route.abort()
        if offline:
            return route.abort()
        table = url.path.rsplit('/', 1)[1]
        params = parse_qs(url.query)
        headers = {'Access-Control-Allow-Origin': '*'}
        if request.method == 'OPTIONS':
            return route.fulfill(status=204, headers={
                **headers, 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE'
            })
        uid = tokens.get(request.headers.get('authorization','').removeprefix('Bearer '))
        if url.path == '/auth/v1/token':
            supplied = request.post_data_json
            email = supplied['email']
            uid = accounts[email]
            token = fake_token(uid)
            return route.fulfill(headers=headers, json={
                'access_token':token, 'refresh_token':'fixture-refresh-'+uid,
                'expires_in':3600, 'token_type':'bearer',
                'user':{'id':uid,'email':email,'role':'authenticated','aud':'authenticated',
                        'app_metadata':{},'user_metadata':{},'is_anonymous':False}
            })
        if url.path == '/auth/v1/logout':
            return route.fulfill(headers=headers, status=204)
        if '/rest/v1/' not in url.path:
            return route.abort()
        if not uid:
            anonymous_data_requests.append(table)
            return route.fulfill(headers=headers, status=401)
        if table == 'fuel_tracker_members':
            return route.fulfill(headers=headers, json=[] if uid == accounts['outsider@example.invalid']
                                 else [{'workspace':'test'}])
        assert uid != accounts['outsider@example.invalid'], 'Non-member attempted private API'
        if request.method == 'GET':
            rows = (vehicles if table == 'vehicles' else
                    sorted(remote, key=lambda f: (f['fill_date'], f['created_at']), reverse=True)
                    if table == 'fill_ups' else [])
            return route.fulfill(json=rows, headers=headers)
        assert table == 'fill_ups', table
        sent.append(request.method)
        if request.method == 'POST':
            body = request.post_data_json
            if not any(f['id'] == body['id'] for f in remote):
                remote.append(body)
        elif request.method in ('PATCH', 'DELETE'):
            row = next(f for f in remote if f['id'] == params['id'][0].removeprefix('eq.'))
            if request.method == 'PATCH':
                row.update(request.post_data_json)
            else:
                remote.remove(row)
        else:
            raise AssertionError(request.method)
        return route.fulfill(status=204, headers=headers)

    context.route('**/*', mock)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("""
        if (!localStorage.getItem('fuelTracker.data.v2')) {
          localStorage.setItem('fuelTracker.data.v2', '{"version":2,"vehicles":[{"id":"old-local","rego":"OLDONLY","fills":[]}]}');
          localStorage.setItem('fuelTracker.pending.v1', '[{"method":"DELETE","path":"/fill_ups?id=eq.legacy"}]');
        }
    """)
    page.clock.set_fixed_time(datetime.fromisoformat('2026-12-15T04:00:00+00:00'))
    page.goto(BASE, wait_until='domcontentloaded')
    expect(page.locator('#fuelSignIn')).to_be_visible()
    expect(page.locator('#fuelUpdated')).to_be_visible()
    expect(page.locator('#privateVehicles')).not_to_be_visible()
    login(page, 'kobie')
    expect(page.locator('#sync')).to_have_text('Synced')
    expect(page.locator('#downloadLegacy')).to_be_visible()
    assert sent == [], 'Old anonymous queue must not be replayed'
    assert 'OLDONLY' not in page.locator('#vehicleGrid').inner_text()

    expect(page.locator('.vehicle-tile[data-id="v2"]')).to_contain_text('7.0 L/100 km')
    page.evaluate('''() => {
      const draw = FuelTracker.lineChart;
      FuelTracker.lineChart = (id, points, ...args) => {
        if (id === 'chart') window.cyclePoints = points;
        return draw(id, points, ...args);
      };
    }''')
    page.locator('.vehicle-tile[data-id="v1"]').click()

    def enter(date, kind, distance, litres, price):
        page.locator('#fillType').select_option(kind)
        for field, val in [('date', date), ('distance', distance), ('litres', litres), ('price', price)]:
            page.locator('#' + field).fill(str(val))

    enter('2026-11-30', 'partial', 826, 7.44, 2.690)
    expect(page.locator('#rUse')).to_have_text('—')
    expect(page.locator('#rRate')).to_have_text('—')
    expect(page.locator('#rCost')).to_have_text('$20.01')
    page.locator('#saveFill').click()
    first = page.locator('#history article').first
    expect(first).to_contain_text('Partial Fill · awaiting full tank')
    expect(first).to_contain_text('7.44 L')
    expect(page.locator('#avgUse')).to_have_text('—')
    expect(page.locator('#costKm')).to_have_text('—')
    assert page.evaluate('window.cyclePoints') == []
    expect(page.locator('#history')).not_to_contain_text('0.90 L/100 km')

    offline = True
    enter('2026-12-02', 'partial', 27, 4, 2.5)
    page.locator('#saveFill').click()
    expect(page.locator('#sync')).to_have_text('Saved offline')
    expect(page.locator('#history article').first).to_contain_text('4.00 L')
    # Edit the same top-up before its queued insert reaches the cloud.
    page.locator('#history article').first.get_by_role('button', name='Edit').click()
    expect(page.locator('#fillTitle')).to_have_text('Edit fill')
    page.locator('#price').fill('2.501')  # same purchase cost rounded to cents
    page.locator('#saveFill').click()
    expect(page.locator('#fillTitle')).to_have_text('Add a fill')
    offline = False
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page.locator('#sync')).to_have_text('Synced')
    assert sent[-2:] == ['POST', 'PATCH']
    assert remote[-1]['fill_type'] == 'partial' and remote[-1]['price_per_litre'] == 2.501

    enter('2026-12-03', 'full', 147, 50, 2)
    expect(page.locator('#rUse')).to_have_text('6.14')
    page.locator('#saveFill').click()
    expect(page.locator('#avgUse')).to_have_text('6.14')
    expect(page.locator('#costKm')).to_have_text('$0.13/km')
    expect(page.locator('#periodSpend')).to_have_text('$110.00')
    expect(page.locator('#periodLitres')).to_have_text('54.00 L')
    expect(page.locator('#periodEconomy')).to_have_text('6.1 L/100 km')
    expect(page.locator('#periodFuelRate')).to_have_text('$13.00/100 km')
    assert len(page.evaluate('window.cyclePoints')) == 1
    expect(page.locator('#history article').first).to_contain_text('Full Tank · 6.14 L/100 km')
    page.get_by_role('button', name='All time').click()
    expect(page.locator('#periodSpend')).to_have_text('$233.06')
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert page.locator('#fillType').bounding_box()['height'] >= 44

    page.reload(wait_until='domcontentloaded')
    expect(page.locator('#sync')).to_have_text('Synced')
    expect(page.locator('#fleetSpend')).to_have_text('$303.06')
    expect(page.locator('#fleetComparison')).to_contain_text('$13.00/100 km')
    expect(page.locator('#fleetComparison')).to_contain_text('$14.00/100 km')
    page.locator('.vehicle-tile[data-id="v1"]').click()
    expect(page.locator('#avgUse')).to_have_text('6.14')
    partial = page.locator('#history article').filter(has_text='7.44 L')
    partial.get_by_role('button', name='Edit').click()
    assert page.locator('#fillType').input_value() == 'partial'
    page.locator('#fillType').select_option('full')
    page.locator('#saveFill').click()
    expect(page.locator('#best')).to_have_text('0.90')  # Explicit full changes classification.
    partial.get_by_role('button', name='Edit').click()
    page.locator('#fillType').select_option('partial')
    page.locator('#saveFill').click()
    expect(page.locator('#best')).to_have_text('6.14')
    page.once('dialog', lambda dialog: dialog.accept())
    page.locator('#history article').first.get_by_role('button', name='Delete fill').click()
    expect(page.locator('#avgUse')).to_have_text('—')
    expect(page.locator('#costKm')).to_have_text('—')
    expect(page.locator('#history')).to_contain_text('Partial Fill · awaiting full tank')
    assert len(remote) == 4
    assert not errors, errors

    # A different browser and login see the same server rows, not Kobie's cache.
    second = browser.new_context(viewport={'width':width,'height':height}, timezone_id='Australia/Brisbane')
    second.route('**/*', mock)
    other = second.new_page()
    other.goto(BASE, wait_until='domcontentloaded')
    login(other, 'wifey')
    expect(other.locator('#sync')).to_have_text('Synced')
    other.locator('.vehicle-tile[data-id="v1"]').click()
    expect(other.locator('#history')).to_contain_text('7.44 L')
    other.locator('#history article').filter(has_text='7.44 L').get_by_role('button',name='Edit').click()
    other.locator('#litres').fill('8.44')
    other.locator('#saveFill').click()
    expect(other.locator('#history')).to_contain_text('8.44 L')
    page.reload(wait_until='domcontentloaded')
    expect(page.locator('#sync')).to_have_text('Synced')
    page.locator('.vehicle-tile[data-id="v1"]').click()
    expect(page.locator('#history')).to_contain_text('8.44 L')
    page.locator('#back').click()
    page.locator('#fuelSignOut').click()
    expect(page.locator('#fuelSignIn')).to_be_visible()
    expect(page.locator('#privateVehicles')).not_to_be_visible()
    assert page.locator('#history').text_content() == ''
    login(page, 'outsider')
    expect(page.locator('#authStatus')).to_have_text('This account is not on the Fuel Tracker access list.')
    expect(page.locator('#privateVehicles')).not_to_be_visible()
    assert not anonymous_data_requests, anonymous_data_requests
    browser.close()

with sync_playwright() as pw:
    for size in [(390, 844, True), (1440, 950, False)]:
        run(pw, *size)
        print(f'PASS {size[0]}×{size[1]}: preview, dashboard, period/fleet stats, chart, history edit/delete, two accounts, denied outsider, legacy cache quarantine, offline queue and reload')
