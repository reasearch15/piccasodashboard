from playwright.sync_api import sync_playwright
import subprocess,json,pathlib,sys
root=pathlib.Path(__file__).resolve().parents[1]
script="""
(async()=>{
 const {fixture,inbox,message,password}=require('./test/mock-gmail');
 const {add,boxes,worker,srv,admin}=await fixture();
 await add('North');await add('West');
 boxes.set(inbox().email,{items:[message(1),message(2),message(3)]});
 boxes.set(inbox('West').email,{error:'auth'});
 await worker.tick();
 // Synthetic pending verification for the dashboard, with no live worker running.
 const db=srv.accounts.db;
 const a=db.prepare("SELECT * FROM gmail_accounts WHERE nickname='North'").get();
 db.prepare("UPDATE gmail_messages SET outcome='quarantine' WHERE account_id=? AND message_id='1'").run(a.id);
 require('./server/gmail/quarantine').recovery(db,srv.config.gmail).retain(a,'1',message(1).source,'dns_timeout');
 db.exec('UPDATE gmail_key_health SET failures=1,discoveries=2');
 const put=db.prepare("INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate) VALUES(?,?,'INBOX','1',?,?,?,?,?)");
 for(let i=4;i<=36;i++){
   const at=Date.now()-i*60000;
   const direction=i%2?'cashin':'cashout';
   const candidate=i===6?null:JSON.stringify({provider:'Chime',direction,amountCents:1250,
     [direction==='cashin'?'sender':'recipient']:i%2?'Example X.':'Sample Y.', notificationAt:new Date(at).toISOString()});
   put.run(a.id,'fake-'+i,i,at,at,candidate?'shadow':'request',candidate);
 }
 console.log(JSON.stringify([srv.base,srv.adminUsername,srv.adminPassword,password]));
 process.stdin.once('data',async()=>{await srv.close();process.exit(0)});
})()
"""
proc=subprocess.Popen(['node','-e',script],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,cwd=root)
out=pathlib.Path(sys.argv[1]) if len(sys.argv)>1 else None
if out: out.mkdir(parents=True,exist_ok=True)
try:
 url,user,secret,fake=json.loads(proc.stdout.readline())
 with sync_playwright() as p:
  b=p.chromium.launch(channel="chrome",headless=True,args=['--disable-background-networking'])
  page=b.new_page(viewport={'width':1280,'height':940})
  page.set_default_timeout(5000)
  errors=[]
  page.on('pageerror',lambda e:errors.append(e))
  page.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url+'/') else r.abort())
  activity=[]
  page.on('request',lambda r:activity.append(r) if r.url.endswith('/api/gmail/activity') else None)
  page.goto(url+'/login')
  page.fill('#username',user)
  page.fill('#password',secret)
  page.click('#login-submit')
  page.click('[data-page="gmail"]')
  page.get_by_text('Signing keys',exact=True).wait_for()
  page.get_by_text('Needs attention',exact=True).wait_for()
  page.click('[data-do="gmretry"]')
  page.get_by_text('1 message queued for verification.',exact=True).wait_for()
  assert not activity
  page.click('#gm-log summary')
  page.get_by_text('Page 1 · 25 shown',exact=False).wait_for()
  assert len(activity)==1
  assert not page.is_visible('#gm-log [name=start]')
  if out: page.locator('#gm-log').screenshot(path=str(out/'activity.png'))
  page.click('[name=next]')
  page.get_by_text('Page 2 · 8 shown',exact=False).wait_for()
  page.click('[name=prev]')
  page.get_by_text('Page 1 · 25 shown',exact=False).wait_for()
  page.select_option('#gm-log [name=category]','request')
  page.click('#gm-log button:text("Apply")')
  page.get_by_text('Page 1 · 1 shown',exact=False).wait_for()
  assert '$' not in page.locator('#gm-log tbody').inner_text()
  page.select_option('#gm-log [name=category]','cashin')
  page.fill('#gm-log [name=search]','Example')
  page.click('#gm-log button:text("Apply")')
  page.get_by_text('Page 1 · 16 shown',exact=False).wait_for()
  page.set_viewport_size({'width':390,'height':844})
  assert page.evaluate('document.documentElement.scrollWidth')==390
  if out: page.locator('#gm-log').screenshot(path=str(out/'activity-mobile.png'))
  page.set_viewport_size({'width':1280,'height':940})
  with page.expect_response('**/api/gmail/activity') as update:
   page.click('#gm-log [name=refresh]')
  assert update.value.json()['changes']==[]
  page.select_option('#gm-log [name=period]','custom')
  assert page.is_visible('#gm-log [name=start]')
  for period in ['today','7','30']:
   page.select_option('#gm-log [name=period]',period)
   assert not page.is_visible('#gm-log [name=start]')
   with page.expect_response('**/api/gmail/activity') as response:
    page.click('#gm-log button:text("Apply")')
   assert response.value.ok
  page.click('#gm-log summary')
  page.click('[data-do="gmopen"][data-id=""]')
  page.fill('#gm-name','Central')
  page.fill('#gm-email','central@example.invalid')
  page.uncheck('#gm-cashout')
  def shot(name):
   if out: page.screenshot(path=str(out/(name+'.png')),full_page=True)
  shot('add')
  page.fill('#gm-secret',fake)
  page.click('[data-do="gmvalidate"]')
  page.get_by_text('Connected to the read-only inbox.').wait_for()
  page.click('[data-do="gmsave"]')
  page.get_by_role('heading',name='Central',exact=True).wait_for()
  assert fake not in page.content()
  item=page.locator('.gm-account').filter(has_text='Central')
  item.get_by_text('Disable',exact=True).click()
  item.get_by_text('Enable',exact=True).wait_for()
  page.locator('#notice').wait_for(state='hidden',timeout=7000)
  shot('accounts')
  page.set_viewport_size({'width':390,'height':844})
  shot('mobile')
  assert page.evaluate('document.documentElement.scrollWidth')==390
  item.get_by_text('Edit',exact=True).click()
  assert page.input_value('#gm-secret')==''
  page.fill('#gm-name','South')
  page.click('[data-do="gmsave"]')
  item=page.locator('.gm-account').filter(has_text='South')
  item.get_by_text('Enable',exact=True).click()
  item.get_by_text('Sync now',exact=True).click()
  page.get_by_text('queued',exact=True).wait_for()
  page.on('dialog',lambda d:d.accept())
  item.get_by_text('Remove',exact=True).click()
  item.wait_for(state='detached')
  assert not errors
  print('Passed synthetic Gmail UI workflow')
  b.close()
finally:
 proc.communicate('stop',timeout=5)
