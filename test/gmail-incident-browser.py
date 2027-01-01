"""Exercise the admin warning and read-only review on a disposable mailbox."""
import json
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

script = """
(async()=>{
 const {fixture,inbox,message}=require('./test/mock-gmail');
 const f=await fixture(undefined,{PICASSO_LEDGER_MODE:'production',PICASSO_ADMIN_USERNAME:'test.admin',
    PICASSO_GMAIL_PRODUCTION:'true',PICASSO_PAYMENT_START_AT:'2026-01-01T00:00:00Z'});
 await f.add();
 f.boxes.set(inbox().email,{items:[message(1),message(2)]});
 await f.worker.tick();
 f.db.exec("UPDATE gmail_messages SET outcome='malformed',verification_reason='invalid_notification_date'");
 f.db.prepare('INSERT INTO gmail_worker_health VALUES(1,?)').run(Date.now());
 const srv=f.srv;
 console.log(JSON.stringify([srv.base,srv.adminUsername,srv.adminPassword]));
 process.stdin.once('data',async()=>{await srv.close();process.exit(0)});
})()
"""
proc=subprocess.Popen(['node','-e',script],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                      text=True,cwd=Path(__file__).resolve().parents[1])
try:
    url,user,password=json.loads(proc.stdout.readline())
    with sync_playwright() as p:
        browser=p.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking'])
        for width in (1280,390):
            page=browser.new_page(viewport={'width':width,'height':850})
            page.set_default_timeout(6000)
            page.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url+'/') else r.abort())
            page.goto(url+'/login')
            page.fill('#username',user)
            page.fill('#password',password)
            page.click('#login-submit')
            page.get_by_role('alert').filter(has_text='2 authenticated notifications rejected').wait_for()
            page.click('[data-page="gmail"]')
            page.get_by_text('Mailbox · healthy').wait_for()
            page.get_by_text('Payment ingestion · Needs attention',exact=False).first.wait_for()
            page.click('[data-do=gmpreviewmail]')
            page.get_by_text('0 eligible · 2 excluded',exact=False).wait_for()
            assert not page.locator('[data-do=gmapplymail]').count()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            page.close()
            print('PASS warning, separate health, preview and approval lock',width)
        browser.close()
finally:
    proc.communicate('stop',timeout=10)
