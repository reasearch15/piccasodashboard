'use strict';
const { randomBytes } = require('node:crypto');
const { startServer } = require('./helpers');
const { createWorker } = require('../server/gmail/worker');

const base = '/api/gmail/accounts';
const password = randomBytes(8).toString('hex');
const inbox = (nickname='North') => ({ nickname,email:nickname.toLowerCase()+'@example.invalid',
  password, startAt:'2026-01-01T00:00:00Z' });
const message = (uid, emailId=String(uid)) => ({ uid,emailId,internalDate:new Date('2026-09-01T00:00:00Z'),
  source:Buffer.from('From: demo@example.invalid\r\nSubject: Synthetic\r\n\r\nTest data') });

async function fixture(dns, overrides={}) {
  const boxes = new Map();
  const commands = [];
  const factory = opts => {
    const box = boxes.get(opts.auth.user) || {};
    return {
      capabilities:new Set(['X-GM-EXT-1']),
      on(){},
      async connect(){
        commands.push([opts.host,opts.port,opts.secure,opts.tls.rejectUnauthorized,opts.logger]);
        if (box.error) throw Object.assign(new Error(opts.auth.pass),{authenticationFailed:box.error==='auth'});
      },
      async mailboxOpen(name,options){
        commands.push([name,options]);
        return {readOnly:options.readOnly,uidValidity:box.validity||1n,uidNext:1+Math.max(0,...(box.items||[]).map(x=>x.uid))};
      },
      async search(q,o){
        commands.push(['search',q,o]);
        if (box.wait) await box.wait();
        return box.items.map(m=>m.uid);
      },
      async fetchOne(uid,q,o){
        commands.push(['fetch',q,o]);
        if (+uid === box.fail) throw new Error(opts.auth.pass);
        const item = box.items.find(m=>m.uid===+uid);
        return {...item,size:item.source.length,source:q.source ? item.source : undefined};
      },
      close(){}
    };
  };
  const env = {...overrides,PICASSO_GMAIL_KEY: randomBytes(32).toString('hex')};
  const srv = await startServer(env,null,factory);
  const admin = srv.client();
  await admin.login(srv.adminUsername,srv.adminPassword);
  const db = srv.accounts.db;
  srv.config.gmail.dns=dns;
  const worker = createWorker(db,srv.config.gmail);
  return { srv, admin, db, boxes, commands, worker, factory, env,
    async add(name) {
      const result = await admin.post(base,inbox(name));
      if (!result.json.id) throw new Error(result.text);
      return result.json.id;
    }
  };
}
module.exports = { fixture, base, inbox, message, password };
