'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UNCACHED = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Cloudflare-CDN-Cache-Control': 'no-store',
};
const IMMUTABLE = {
  'Cache-Control': 'public, max-age=31536000, immutable',
  'Cloudflare-CDN-Cache-Control': 'public, max-age=31536000',
};

// Keep the public allowlist separate from the server files used to identify a release.
const STATIC_FILES = {
  'app.js': 'text/javascript; charset=utf-8',
  'login.js': 'text/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
  'settlement-styles.css': 'text/css; charset=utf-8',
  'login.css': 'text/css; charset=utf-8',
};

function loadFrontend(publicDir) {
  const hash = crypto.createHash('sha256');
  const include = (name, bytes) => hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  const serverFiles = fs.readdirSync(__dirname, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.relative(__dirname, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of [...serverFiles, '../settlement-core.js']) {
    include(file.split(path.sep).join('/'), fs.readFileSync(path.join(__dirname, file)));
  }
  const assets = new Map();
  for (const [file, type] of Object.entries(STATIC_FILES)) {
    const body = fs.readFileSync(path.join(publicDir, file));
    include('public/' + file, body);
    assets.set(file, { body, type });
  }
  const templates = ['index.html', 'login.html'].map(file => {
    const body = fs.readFileSync(path.join(publicDir, file));
    include('public/' + file, body);
    return [file, body.toString('utf8')];
  });
  const release = hash.digest('hex');
  const versioned = '/assets/' + release + '/';
  const pages = new Map(templates.map(([file, html]) => [file, html.replace(
    /\b(src|href)="([^"]+)"/g,
    (attribute, name, target) => assets.has(target) ? name + '="' + versioned + target + '"' : attribute,
  )]));

  return { release, versioned, pages, assets };
}

module.exports = { loadFrontend, UNCACHED, IMMUTABLE };
