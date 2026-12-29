"""Staff views with synthetic receipts in an isolated production-mode database."""
from pathlib import Path
import json
import subprocess
import sys
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
output = Path(sys.argv[1]) if len(sys.argv)>1 else root/'docs/gmail/staff-privacy'
output.mkdir(exist_ok=True, parents=True)
script = """
(async()=>{
  const {startServer,randomPassword}=require('./test/helpers');
  const {observe}=require('./test/cashin-fixture');
  const srv=await startServer({PICASSO_ADMIN_USERNAME:'sample.admin',PICASSO_LEDGER_MODE:'production',PICASSO_PAYMENT_START_AT:'2026-01-01T00:00:00Z',PICASSO_GMAIL_PRODUCTION:'true'});
  const password=randomPassword(), admin=srv.client();
  await admin.login(srv.adminUsername,srv.adminPassword);
  await admin.post('/api/staff',{username:'review.staff',password});
  const now=Date.now();
  for(const [i,name] of ['Jordan Example','Taylor Demo','Morgan Sample'].entries()){
    observe(srv.accounts.db,i+1,{time:now-i*60000,patch:{sender:name,amountCents:[3500,2000,6500][i]}});
    observe(srv.accounts.db,i+4,{time:now-i*60000,patch:{direction:'cashout',recipient:name,amountCents:[2000,1500,4000][i]}});
  }
  require('./server/gmail/live').install(srv.accounts.db,srv.ledger,srv.events,[],[],[]).tick();
  const accepted=srv.ledger.listPayments().find(p=>p.name==='Morgan Sample');
  await admin.post('/api/payments/'+accepted.id+'/accept');
  for (const o of srv.ledger.listCashouts()){
    if(o.name==='Morgan Sample')await admin.post('/api/cashouts/'+o.id+'/receipt-accept',{gameId:'juwa'});
    if(o.name==='Taylor Demo')await admin.post('/api/cashouts/'+o.id+'/receipt-reject');
  }
  console.log(JSON.stringify([srv.base,password]));
  process.stdin.once('data',async()=>{
    const {n}=srv.ledger.db.prepare(`
      SELECT count(*) n FROM cashout_announcement_events e JOIN demo_cashouts c ON c.id=e.cashout_id
      WHERE c.completed_by='review.staff' AND c.game_id='juwa' AND e.state='pending'
    `).get();
    await srv.close();
    process.exit(n===1?0:1);
  });
})()
"""
for device,w,h in [('desktop',1280,860),('mobile',390,844)]:
    proc=subprocess.Popen(['node','-e',script],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,cwd=root)
    try:
        url,password=json.loads(proc.stdout.readline())
        with sync_playwright() as p:
            browser=p.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking'])
            page=browser.new_page(viewport={'width':w,'height':h},is_mobile=device=='mobile',has_touch=device=='mobile')
            page.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url+'/') else r.abort())
            page.set_default_timeout(7000)
            page.goto(url+'/login')
            page.fill('#username','review.staff')
            page.fill('#password',password)
            page.click('#login-submit')
            for view in ('payments','cashout'):
                if view=='cashout':
                    page.click('[data-page="cashout"]')
                    page.get_by_text('Cash Out Requests',exact=True).wait_for()
                    assert page.locator('.receipt select').count()==1
                    assert page.locator('[data-do=acceptreceipt]').is_visible()
                    assert page.locator('[data-do=rejectreceipt]').is_visible()
                else:
                    page.get_by_text('Incoming Payments',exact=True).wait_for()
                    assert page.locator('[data-do=accept]').count()==2
                body=page.locator('body').inner_text()
                assert 'Accepted by' in body and 'Not Ours' in body
                assert 'Jordan Example' in body and 'Chime' in body and '$20.00' in body
                assert all(s not in body.lower() for s in ['gmail','north desk','private-id','demo-north','@'])
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                page.screenshot(path=output/(view+'-'+device+'.png'),full_page=True,animations='disabled')
                print('PASS',device,view)
            dialogs, requests = [], []
            def dismiss(dialog):
                dialogs.append(dialog.type)
                dialog.dismiss()
            page.on('dialog',dismiss)
            page.route(url+'/api/cashouts/*/receipt-accept',lambda route:requests.append(route))
            accept=page.locator('[data-do=acceptreceipt]')
            game=page.locator('.receipt select')
            notice=page.locator('#notice')
            accept.click()
            notice.get_by_text('Select a game before accepting.').wait_for()
            assert not requests
            game.select_option('juwa')
            for attempt in (1,2):
                with page.expect_request('**/receipt-accept'):
                    accept.click()
                assert accept.is_disabled() and game.is_disabled()
                assert page.locator('[data-do=rejectreceipt]').is_disabled()
                assert len(requests)==attempt and not dialogs
                request=requests[-1]
                assert request.request.post_data_json=={'gameId':'juwa'}
                if attempt==1:
                    request.fulfill(status=503,json={'error':'Temporary error'})
                    notice.get_by_text('Temporary error').wait_for()
                    assert accept.is_enabled() and game.input_value()=='juwa'
                else:
                    # Rebuild the row while its POST is still outstanding.
                    old=accept.element_handle()
                    page.click('[data-page="cashout"]')
                    old.wait_for_element_state('hidden')
                    assert accept.is_disabled()
                    accept.evaluate('button=>button.click()')
                    request.continue_()
                    notice.get_by_text('Cash-out accepted. Announcement queued.').wait_for()
                    page.get_by_text('Juwa · Accepted by review.staff',exact=False).wait_for()
                    assert not dialogs and len(requests)==2
                    assert accept.count()==0
            print('PASS',device,'required game, error recovery, duplicate clicks, refresh, direct acceptance')
            page.close()
            browser.close()
    finally:
        proc.communicate('stop',timeout=10)
    assert proc.returncode==0, 'Expected exactly one queued announcement for staff acceptance'
