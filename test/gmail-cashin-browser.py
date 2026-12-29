"""Synthetic, disposable Chrome integration test for the shared Payments screen."""
from pathlib import Path
import json
import subprocess
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
script = """
(async()=>{
 const {srv,staff,password}=await require('./test/cashin-fixture').setup();
 await staff('demo.staff');
 console.log(JSON.stringify([srv.base,srv.adminUsername,srv.adminPassword,password]));
 process.stdin.once('data',async()=>{await srv.close();process.exit(0)});
})()
"""
proc = subprocess.Popen(['node','-e',script],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,cwd=root)
try:
    url,user,secret,password = json.loads(proc.stdout.readline())
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking'])
        errors = []
        def login(name,key):
            page = browser.new_page(viewport={'width':1280,'height':900})
            page.set_default_timeout(8000)
            page.on('pageerror',lambda e:errors.append(e))
            page.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url+'/') else r.abort())
            page.goto(url+'/login')
            page.fill('#username',name)
            page.fill('#password',key)
            page.click('#login-submit')
            page.get_by_text('Incoming Payments',exact=True).wait_for()
            return page
        staff = login('demo.staff',password)
        admin = login(user,secret)
        admin.click('[data-page="gmail"]')
        admin.click('#gm-log summary')
        dialogs = []
        def confirm(d):
            dialogs.append(d.message)
            d.accept()
        admin.on('dialog',confirm)
        staff.on('dialog',confirm)
        admin.click('.gm-select-payment')
        row = staff.locator('.item').filter(has_text='Taylor Demo')
        row.wait_for()
        assert 'North Desk' not in row.inner_text() and 'Gmail' not in row.inner_text()
        assert 'undefined' not in dialogs[0] and 'Taylor Demo' in dialogs[0]
        assert 'Not Ours' in row.inner_text()
        for state in ('pending','accepted'):
            if state == 'accepted':
                row.locator('[data-do="accept"]').click()
                row.get_by_text('Accepted by demo.staff',exact=False).wait_for()
            staff.evaluate("window.scrollTo(0,0)")
            staff.screenshot(path=root/'docs/gmail'/('cashin-'+state+'.png'),animations='disabled')
        assert not errors, errors
        browser.close()
        print('PASS admin selection, staff SSE, source privacy and acceptance')
finally:
    proc.communicate('stop',timeout=10)
