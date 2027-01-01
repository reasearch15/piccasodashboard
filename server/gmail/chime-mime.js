'use strict';
const mime = require('libmime');
const qp = require('libqp');
const { parse } = require('parse5');

class ParseError extends Error {}
function requireValid(ok,reason='invalid_mime_structure') {
  if (!ok) throw new ParseError(reason);
}

// Compare a strictly shaped UTC header with the canonical calendar result.
// Only the optional single day padding may differ. Signed bytes stay intact.
function notificationDate(header) {
  requireValid(typeof header==='string' &&
    /^[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d \+0000$/.test(header),'unsupported_date_format');
  const padded=header.replace(/, (\d) /,', 0$1 ');
  const date=new Date(padded);
  requireValid(Number.isFinite(+date) && date.toUTCString().replace('GMT','+0000')===padded,'invalid_notification_date');
  return date.toISOString();
}

function splitPart(text) {
  const end = text.indexOf('\n\n');
  requireValid(end > 0 && end < 32768);
  const headers = Object.create(null);
  for (const line of text.slice(0,end).replace(/\n[ \t]+/g,' ').split('\n')) {
    const match = /^([A-Za-z0-9-]+):[ \t]*(.*)$/.exec(line);
    requireValid(match);
    const key = match[1].toLowerCase();
    const value = match[2].trim().replace(/[ \t]+/g,' ');
    if (key === 'received' || key === 'dkim-signature') (headers[key] ??= []).push(value);
    else {
      requireValid(!Object.hasOwn(headers,key));
      headers[key] = value;
    }
  }
  return { headers, body:text.slice(end+2) };
}

function envelope(raw) {
  const text = raw.toString('latin1').replace(/\r\n/g,'\n');
  requireValid(!/[\r\0]/.test(text));
  return splitPart(text);
}

function decodePart(part, expected) {
  const {headers:h, body} = splitPart(part);
  requireValid(Object.keys(h).length === 2 && h['content-type']?.toLowerCase() === 'text/'+expected+'; charset=utf-8');
  const encoding = h['content-transfer-encoding']?.toLowerCase();
  let bytes;
  if (encoding === 'base64') {
    const encoded = body.replace(/[ \t\n]/g,'');
    bytes = Buffer.from(encoded,'base64');
    requireValid(encoded && bytes.toString('base64') === encoded,'invalid_transfer_encoding');
  } else {
    requireValid(encoding === 'quoted-printable' && !/=(?![0-9A-Fa-f]{2}|\n)|[^\t\n\x20-\x7e]/.test(body),'invalid_transfer_encoding');
    bytes = qp.decode(body.replace(/\n/g,'\r\n'));
  }
  let value;
  try { value=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { throw new ParseError('invalid_text_encoding'); }
  requireValid(!/[\0\u202a-\u202e\u2066-\u2069]/.test(value),'invalid_text_encoding');
  return value;
}

// Inert HTML tree only. Never evaluate markup or access URL attributes.
function htmlText(html) {
  const queue = [parse(html)];
  const text = [];
  let n = 0;
  while (queue.length) {
    requireValid(++n <= 12000);
    const node = queue.pop();
    if (['style','head','script','template','svg','iframe','object'].includes(node.tagName)) continue;
    if (node.nodeName === '#text') text.push(node.value);
    if (node.childNodes) for (let i=node.childNodes.length-1;i>=0;i--) queue.push(node.childNodes[i]);
  }
  return text.join(' ');
}

function decode({headers:h,body}) {
  const boundary = /^multipart\/alternative; boundary="([A-Za-z0-9_=.-]{1,70})"$/i.exec(h['content-type'])?.[1];
  requireValid(boundary && h['mime-version'] === '1.0' && !h['content-transfer-encoding'] && !h['content-disposition']);
  const parts = ('\n'+body).split('\n--'+boundary);
  requireValid(parts.length === 4 && !parts[0].trim() && parts[3].trim() === '--' &&
    parts[1].startsWith('\n') && parts[2].startsWith('\n'));
  const plain = decodePart(parts[1].slice(1),'plain');
  const html = htmlText(decodePart(parts[2].slice(1),'html'));
  const subject = mime.decodeWords(h.subject);
  requireValid(subject && !/[\r\n\0\ufffd]/.test(subject),'invalid_subject');
  return { subject, plain, html, notificationAt:notificationDate(h.date) };
}

module.exports = { envelope, decode, ParseError, notificationDate };
