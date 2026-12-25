"""Run directly with Python Playwright and Chromium. Only the disposable test server is used."""
from pathlib import Path
import json
import subprocess
import sys
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve() if len(sys.argv)>1 else None
source = """
require('./test/recovery-fixture').fixture().then(({app,admin})=>{
 console.log(JSON.stringify([app.base,admin.cookieHeader()]));
 process.stdin.on('data',()=>app.events.publish(['payments']));
 process.stdin.on('end',()=>app.close());
});
"""
server = subprocess.Popen(['node','-e',source], cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,text=True)
try:
    base,cookie=json.loads(server.stdout.readline())
    with sync_playwright() as p:
        browser=p.chromium.launch()
        page=browser.new_page(viewport={'width':1440,'height':1000},timezone_id='Asia/Kathmandu')
        page.context.add_cookies([dict(zip(['name','value'],cookie.split('=',1)),url=base)])
        page.set_default_timeout(15000)
        page.on('pageerror',lambda error: print('browser error',error))
        requests=[]
        page.on('request',lambda req: requests.append(req) if '/api/trash' in req.url else None)
        page.goto(base)
        page.locator('[data-page="trash"]').click()
        def count(n):
            page.locator('#recovery-status strong').filter(has_text=f'{n} matching payment').wait_for()
            assert page.locator('#recovery-status strong').inner_text().split()[0]==str(n)
        count(919)
        print('Main Payments HTML and forced layout, ms',page.evaluate("""async()=>{
            const data=await api('/api/payments');
            const el=document.createElement('div');
            document.body.appendChild(el);
            const t=performance.now();
            el.innerHTML=data.payments.map(paymentRow).join('');
            void el.offsetHeight;
            const elapsed=performance.now()-t;
            el.remove();
            return [data.payments.length,elapsed]
        }"""))
        query=page.locator('#recovery-query')
        page.locator('[data-recovery=next]').click()
        page.get_by_text('Page 2',exact=False).last.wait_for()
        page.locator('[data-not-ours-filter=method]').select_option('Venmo')
        count(460)
        assert 'Page 1' in page.locator('.recovery-nav').inner_text()
        page.locator('[data-not-ours-filter=method]').select_option('')
        count(919)
        # Deliberately deliver an obsolete response after the current query.
        page.evaluate("""() => {
          const original=window.fetch;
          window.fetch=async (...args)=>{
            const response=await original(...args);
            if(args[1]?.headers?.['X-Picasso-Recovery']?.includes('q=absent&')) {
              const json=await response.json();
              await new Promise(resolve=>window.releaseOld=resolve);
              return new Response(JSON.stringify(json));
            }
            return response;
          };
        }""")
        query.fill('absent')
        query.press('Enter')
        page.evaluate("()=>new Promise(resolve=>{const check=()=>window.releaseOld?resolve():setTimeout(check,10);check()})")
        query.fill('cod')
        count(5)
        page.evaluate('releaseOld()')
        page.wait_for_timeout(120)
        count(5)
        query.evaluate("e=>e.setSelectionRange(1,2)")
        import time
        started=time.monotonic()
        with page.expect_response(lambda res:'/api/trash?' in res.url):
            server.stdin.write('refresh\n')
            server.stdin.flush()
        count(5)
        print('Live refresh including debounce ms',round(1000*(time.monotonic()-started)))
        assert query.evaluate("e=>document.activeElement===e && e.selectionStart===1 && e.selectionEnd===2 && e.value==='cod'")
        query.evaluate("e=>e.blur()")
        if out:
            page.screenshot(path=out/'not-ours-desktop.png')
        page.set_viewport_size({'width':390,'height':844})
        assert page.evaluate('document.documentElement.scrollWidth<=390')
        if out:
            page.screenshot(path=out/'not-ours-mobile.png',full_page=True)
        page.route('**/api/payments/*/restore',lambda route:route.fulfill(status=409,json={'error':'Already restored'}),times=1)
        with page.expect_response(lambda res:'/api/trash?' in res.url):
            page.locator('[data-do=restore]').first.click()
        count(5)
        page.locator('[data-do=restore]').first.click()
        count(4)
        query.fill('<img')
        count(1)
        assert page.locator('#recovery-rows img').count()==0
        page.route('**/api/trash?*',lambda route:route.fulfill(status=500,json={'error':'Test outage'}),times=1)
        query.fill('absent2')
        page.locator('[data-recovery=retry]').click()
        count(0)
        page.locator('[data-recovery=clear]').click()
        count(918)
        assert query.input_value()==''
        assert requests and all(req.url == base+'/api/trash?filters=header' for req in requests)
        filters=[req.headers['x-picasso-recovery'] for req in requests]
        assert any('q=cod&' in f for f in filters) and any('cursor=' in f for f in filters)
        print('PASS pagination, filters, stale response, live SSE selection, mobile, restore, escaping, clear')
        print('50-row HTML and layout ms',page.evaluate("""()=>Array.from({length:5},()=>{
            const t=performance.now();const rows=document.getElementById('recovery-rows');
            rows.innerHTML=recoveryRows(view.payments);void rows.offsetHeight;return performance.now()-t
        })"""))
        browser.close()
finally:
    server.stdin.close()
    server.wait(timeout=10)
