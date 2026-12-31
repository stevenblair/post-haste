"""A stand-in for mail.google.com, used only by run_tests.py.

The test browser is pointed at this server as its HTTP proxy, so
http://mail.google.com/... lands here and the extension's match pattern
applies without touching a real account.
"""

import json
import struct
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

INBOX = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Gmail</title>
<style>
body{margin:0;width:100%;height:100%;font-family:arial,sans-serif}
__LOADING_CSS__
#t{transition:opacity 1s}
tr.zA{cursor:pointer}
td{padding:8px}
</style></head>
<body>__LOADING_HTML__
<script>window.__bootAttrAtParse = document.documentElement.getAttribute('gmt-boot');</script>
<script src="/slow.js"></script>
<div id="app">
  <button id="dirty">dirty</button>
  <button id="star">star</button>
  <button id="change">change</button>
  <button id="hover">hover</button>
  <button id="compose">compose</button>
  <button id="send">send</button>
  <button id="go">go</button>
  <div id="t">transition probe</div>
  <table><tbody>
    <tr class="zA zE" id="r1"><td><div role="checkbox" id="cb1">[ ]</div></td><td class="apU"><span class="T-KT__STAR_r1__" role="button">*</span></td><td><div role="link" id="s1"><span data-thread-id="#thread-f:1" data-legacy-thread-id="t1">Subject one</span></div></td></tr>
    <tr class="zA zE" id="r2"><td><div role="checkbox" id="cb2">[ ]</div></td><td class="apU"><span class="T-KT__STAR_r2__" role="button">*</span></td><td><div role="link" id="s2"><span data-thread-id="#thread-f:2" data-legacy-thread-id="t2">Subject two</span></div></td></tr>
  </tbody></table>
</div>
<script>
const params = new URLSearchParams(location.search);
window.__dirty = false;
window.__opens = [];
window.__events = [];

function onLeave(event) {
  // __quiet lets the test harness move on without being asked.
  if (window.__quiet) return undefined;
  if (!window.__dirty && !sending && !heldTask && !starTimer && !(stalled && pendingOps.length)) return undefined;
  event.preventDefault();
  event.returnValue = 'Changes pending';
  return 'Changes pending';
}
const variant = params.get('variant') || 'listener';
if (variant === 'attr') {
  window.onbeforeunload = onLeave;
} else if (variant === 'object') {
  window.addEventListener('beforeunload', { handleEvent: onLeave });
} else if (variant === 'removed') {
  window.addEventListener('beforeunload', onLeave);
  window.removeEventListener('beforeunload', onLeave);
} else {
  window.addEventListener('beforeunload', onLeave);
}

document.querySelector('table').addEventListener('click', (event) => {
  if (params.get('trustedOnly') && !event.isTrusted) return;
  const row = event.target.closest('tr.zA');
  const star = event.target.closest('.T-KT');
  if (star) {
    star.classList.toggle('T-KT-Jp');
    window.__starClicks.push(performance.now());
    starChanged(row.id, star.classList.contains('T-KT-Jp'));
    return;
  }
  if (!row || event.target.closest('[role=checkbox]')) return;
  window.__opens.push(row.id);
  location.hash = '#inbox/' + row.id;
});
for (const type of ['mousedown', 'mouseup', 'click']) {
  document.addEventListener(type, (event) => {
    window.__events.push(type + (event.isTrusted ? ':real' : ':early'));
  });
}

document.getElementById('dirty').onclick = () => {
  window.__dirty = true;
  const request = new XMLHttpRequest();
  request.open('POST', '/sync/u/0/i/s?hl=en');
  request.send('[]');
};
// An imitation of how Gmail sends a change, as seen in a trace of the real
// page: about 150 ms of work after the click, then a fixed 300 ms batching
// timer set through shared scheduling helpers, then a write POST. One request
// at a time; changes made meanwhile wait for the next round. Like Gmail, the
// close check only reports a request that is in flight.
const pendingOps = [];
let sequence = 0;
let requestCount = 0;
var sending = false;
let syncScheduled = false;
// With ?stall=1 the first change is held back, as real Gmail was seen to do,
// until a second change comes along or the window gets a focus event while
// the change is waiting.
var stalled = params.get('stall') === '1';
window.addEventListener('focus', () => {
  if (!guardHeld && heldTask) {
    heldTask = false;
    sendChanges();
    return;
  }
  if (!stalled || !pendingOps.length || syncScheduled) return;
  stalled = false;
  sendChanges();
});

// With ?ads=..., the job that holds real Gmail's queue: soon after loading it
// asks another host for ads and keeps the queue until a reply arrives. On a
// network error (a blocked request) it never finishes, the queue is freed
// only by a timeout (4 s here, 30 s in Gmail), and even then nothing runs
// until a focus event or a new task comes along. ?ads=deaf is a job that
// hangs whatever the reply.
var guardHeld = false;
var heldTask = false;
const adsMode = params.get('ads');
if (adsMode) {
  guardHeld = true;
  setTimeout(() => {
    const request = new XMLHttpRequest();
    request.open('POST', 'http://mail-ads.google.com/mail/u/0/adsfe/main_jspb?mode=' + adsMode);
    request.withCredentials = true;
    request.setRequestHeader('Content-Type', 'application/json');
    request.onreadystatechange = () => {
      if (request.readyState !== 4) return;
      window.__adsStatus = request.status;
      window.__adsBody = request.responseText;
      if (request.status === 200 && adsMode !== 'deaf') {
        JSON.parse(request.responseText.slice(request.responseText.indexOf('[')));
        guardHeld = false;
        if (heldTask) { heldTask = false; sendChanges(); }
      } else {
        setTimeout(() => { guardHeld = false; }, Number(params.get('hold') || 4) * 1000);
      }
    };
    request.send('[1]');
  }, 200);
}
window.__clicks = [];
window.__sends = [];
window.__acked = 0;

function delay(callback, ms) { return setTimeout(callback, ms); }
function schedule(task, ms) { return delay(function runTask() { task(); }, ms); }

function scheduleSync() {
  if (syncScheduled) return;
  syncScheduled = true;
  schedule(function runSync() { syncScheduled = false; sendChanges(); }, 300);
}

function sendChanges() {
  if (guardHeld) { heldTask = true; return; }
  if (stalled && pendingOps.length > 1) stalled = false;
  if (stalled || sending || !pendingOps.length) return;
  heldTask = false;
  sending = true;
  const ops = pendingOps.splice(0);
  const request = new XMLHttpRequest();
  request.open('POST', '/sync/u/0/i/s?hl=en&c=' + (requestCount++));
  request.setRequestHeader('X-Framework-Xsrf-Token', 'token-123');
  request.setRequestHeader('Content-Type', 'application/json');
  request.onload = () => {
    sending = false;
    window.__acked += ops.length;
    if (pendingOps.length) scheduleSync();
  };
  request.send(JSON.stringify([null, [ops.map((n) => [n, starOps[n] ? ['star', starOps[n]] : ['change-' + n]])], [1, 'x'], 2]));
  window.__sends.push(performance.now());
}

// Like Gmail, a star change waits 2 s before it is even queued, restarting
// the wait on every further click.
window.__starClicks = [];
let starTimer = 0;
// Which rows' stars changed since the last flush, and the change each
// numbered op carries, so the server can remember stars across reloads.
let starred = {};
const starOps = {};
function callOnce(callback, ms) { return setTimeout(callback, ms); }
function starChanged(rowId, on) {
  starred[rowId] = on;
  clearTimeout(starTimer);
  starTimer = callOnce(function flushStars() {
    starTimer = 0;
    const stars = Object.entries(starred);
    starred = {};
    queueChange(stars);
  }, 2000);
}

document.getElementById('change').onclick = queueChange;
function queueChange(stars) {
  const n = ++sequence;
  if (Array.isArray(stars)) starOps[n] = stars;
  window.__clicks.push(performance.now());
  setTimeout(function applyChange() {
    pendingOps.push(n);
    // Gmail sets other timers through the same helpers at the same moment.
    schedule(function unrelated() {}, 250);
    scheduleSync();
  }, 150);
}

// Timers of the same length from elsewhere, never followed by a write.
document.getElementById('hover').onclick = () => { schedule(function hoverCard() {}, 300); };
(function tick() { setTimeout(tick, 500); })();

// A write that is queued first and sent later, with content that must never
// show up in a trace.
document.getElementById('star').onclick = () => {
  window.__dirty = true;
  setTimeout(function flushQueuedWrites() {
    const request = new XMLHttpRequest();
    request.open('POST', '/sync/u/0/i/s?hl=en&c=7&token=abcdefghijklmnopqrstuvwxyz');
    request.setRequestHeader('X-Test-Header', '1');
    request.onload = () => { window.__dirty = false; };
    request.send(JSON.stringify([['thread-f00dfeedcafe1234', 5, { 1: 'Secret subject line', longkeyname: 42 }], 123456]));
  }, 1500);
};
document.getElementById('compose').onclick = () => {
  const editor = document.createElement('div');
  editor.id = 'editor';
  editor.contentEditable = 'true';
  editor.style.cssText = 'width:300px;height:100px;border:1px solid';
  document.body.append(editor);
};
document.getElementById('send').onclick = () => document.getElementById('editor').remove();
document.getElementById('go').onclick = () => setTimeout(() => { location.href = '/other'; }, 0);

const loading = document.getElementById('loading') || document.getElementById('splash');
if (loading) setTimeout(() => { loading.style.display = 'none'; window.__ready = true; }, 800);
else window.__ready = true;
</script>
</body></html>
"""

# An open conversation in a split view, as Gmail's dark theme shows it: dark
# everywhere except the reading pane, which is black on white. ?theme=light
# gives the same page on a light theme. The first message is collapsed, the
# second is an ordinary light mail with the things mail does with colour, the
# third was designed dark by its sender.
ICON = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20'%3E%3Crect width='20' height='20' fill='%23444746'/%3E%3C/svg%3E\")"
# The script notes whether the Upgrade button took up any room at the moment
# the page was read, which is before anything can be looked for.
TOPBAR = (
    '<div id="topbar"><div id="status" role="button"><span id="statusdot"></span>Active</div><div id="upslot" class="slot"><div id="upwrap">%s</div></div>'
    '<div id="account" role="button">S</div></div>'
    "<script>{ const u = document.getElementById('upgrade');"
    " window.__upgradeBoxesAtParse = u ? u.getClientRects().length : -1;"
    " window.__upslotBoxesAtParse = document.getElementById('upslot').getClientRects().length; }</script>"
)

CONVERSATION = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Gmail</title>
<style>
html,body{margin:0;height:100%;font-family:arial,sans-serif;font-size:14px}
body.dark{background:#111111;color:#e3e3e3}
body.light{background:#f6f8fc;color:#1f1f1f}
#nav{position:fixed;left:0;top:0;bottom:0;width:120px;padding:8px}
#main{margin-left:140px;display:flex;gap:8px}
#listwrap{width:260px}
body.dark #listwrap{background:#1f1f1f}
body.light #listwrap{background:#ffffff}
#pane{flex:1;background:#ffffff;color:#222222;padding:12px;min-height:700px}
#head{display:flex;align-items:center;gap:10px;height:60px}
#subject{font-size:22px;font-weight:normal;margin:0;color:#1f1f1f}
#chip{background:#e0e0e0;color:#444746;padding:2px 6px;border-radius:4px;font-size:12px}
.icon{width:20px;height:20px;display:inline-block;background-image:__ICON__}
.msg{border-top:1px solid #dadce0;padding:10px 0}
.mhead{display:flex;align-items:center;gap:8px;height:50px}
#date{color:#5e5e5e;font-size:12px}
#reply{display:inline-block;border:1px solid #747775;border-radius:18px;padding:8px 16px;color:#444746}
.a3s{padding:8px 0}
.x-c{color:#333333}
td{padding:6px}
#composebtn{display:inline-block;background:#ffffff;color:#1f1f1f;border-radius:16px;padding:14px 18px}
#btnwrap{display:inline-block;position:relative;margin:70px 0 8px}
/* ?button=wrapped: the white is painted behind the button by what is around
   it, and the button has none of Gmail's names. */
body.wrapped #composebtn{background:transparent;position:relative}
body.wrapped #btnwrap::before{content:"";position:absolute;inset:0;background:#ffffff;border-radius:16px}
/* Real Gmail's compose window, as far as a screenshot shows it: the white
   frame and the title bar belong to an outer element, the part that calls
   itself a dialog is inside and paints nothing, and only the address box and
   the editor have a white background of their own. */
#composewin{position:fixed;right:20px;bottom:0;width:420px;background:#ffffff;color:#222222;border-radius:12px 12px 0 0;overflow:hidden}
#composetitle{background:#f2f6fc;color:#041e49;padding:10px 14px;font-weight:bold}
#composer{padding:0 14px}
#torow{display:flex;gap:8px;align-items:center;height:36px;color:#5f6368}
#to{flex:1;height:28px;border:0;background:#ffffff;color:#222222}
#subj{width:380px;height:30px;border:0;border-bottom:1px solid #dadce0;background:transparent;color:#222222}
#editor{min-height:150px;padding:8px 0;background:#ffffff}
#sendbtn{display:inline-block;background:#0b57d0;color:#ffffff;padding:8px 20px;border-radius:18px;margin:8px}
/* ?upgrade=1: Gmail's top bar, with a grey status button, the filled
   Upgrade button, and the account's initial. ?upgrade=plain is the same with
   no classes, no link, and another language. */
/* z-index: Gmail's message pane is below its top bar, never over it. */
#topbar{position:fixed;z-index:1;top:0;left:420px;right:0;height:64px;display:flex;align-items:center;justify-content:flex-end;gap:12px;padding-right:12px}
#status{background:#2d2f31;color:#e3e3e3;padding:8px 14px;border-radius:18px}
#statusdot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#1e8e3e;margin-right:6px}
/* ?upgrade=modern: no role, the fill painted by a ::before, and colours the
   browser reports as color(srgb ...) because they come from color-mix(). */
#upgrade.modern{position:relative;background:transparent;color:color-mix(in srgb, #d3e3fd 100%, #d3e3fd);z-index:0}
#upgrade.modern::before{content:"";position:absolute;inset:0;border-radius:20px;background:color-mix(in srgb, #0842a0 100%, #0842a0);z-index:-1}
/* What is around the button keeps its room when the button alone is hidden. */
#upslot{margin:0 8px;min-width:170px}
#upwrap{display:inline-block;padding:0 4px}
#upgrade{display:inline-block;background:#0842a0;color:#d3e3fd;padding:10px 24px;border-radius:20px;text-decoration:none;font-weight:bold}
#account{width:32px;height:32px;border-radius:50%;background:#3c8039;color:#ffffff;text-align:center;line-height:32px}
/* Pop-ups: Gmail puts them at the end of the page, outside the window they
   belong to. The list of suggested addresses is made when it is needed; the
   menu is there from the start and only switched on. */
.pop{position:absolute;background:#ffffff;color:#202124;border-radius:4px;box-shadow:0 2px 6px rgba(0,0,0,.3);z-index:9}
#suggest{width:380px}
.sug{display:flex;gap:12px;align-items:center;padding:8px 12px}
.sug.on{background:#eeeeee}
.sug small{display:block;color:#5f6368}
.face{width:32px;height:32px;border-radius:50%;background:#c5221f;color:#ffffff;text-align:center;line-height:32px;position:relative}
#menu{display:none;left:300px;top:120px;width:200px;padding:6px 0}
#menu div{padding:8px 16px}
</style></head>
<body class="__THEME__">
__TOPBAR__
<div id="nav"><div id="btnwrap"><div id="composebtn" __BUTTON__ role="button">Compose</div></div><br>Inbox <button id="open-compose">compose</button> <button id="expand">expand</button> <button id="go">go</button> <button id="open-menu">menu</button></div>
<div role="main" id="main">
  <div id="listwrap"><table><tbody>
    <tr class="zA" id="r1"><td class="apU"><span class="T-KT" role="button">*</span></td><td><span data-legacy-thread-id="t1">Subject one</span></td></tr>
  </tbody></table></div>
  <div id="pane">
    <div id="head"><h2 id="subject">Widgets - new results</h2><span id="chip">Inbox</span><div id="icon" class="icon"></div></div>
    <div id="thread">
      <div class="msg" id="m0"><div id="collapsed">An earlier message, collapsed</div></div>
      <div class="msg" id="m1">
        <div class="mhead"><img id="avatar" src="/avatar.png" width="40" height="40"><img id="dot" class="icon" src="/images/cleardot.gif"><b id="sender">Example Alerts Daily</b><span id="date">Mon 1 Jan, 09:00</span></div>
        <div class="wrap"><div class="a3s" id="b1"><div id="outer" style="color:#222222">
          <span id="same" style="color:#222222">Declared the same colour as its parent</span>
          <h3><a id="link" href="#x" style="color:#1a0dab">Implementing Reliable Automation Systems</a></h3>
          <div id="green" style="color:#006621">A N Author</div>
          <p id="plain">Standardised communication protocols such as the usual</p>
          <p id="grey" style="color:#999999">Light grey small print</p>
          <p id="imp" style="color:#000000 !important">Black, and important about it</p>
          <p class="x-c" id="classy">Coloured by a class</p>
          <table id="card" bgcolor="#ffffff" style="border:1px solid #dddddd;border-collapse:separate"><tr>
            <td id="cell" style="border-bottom:2px solid #000000;background:#f5f5f5;color:#333333">A cell</td></tr></table>
          <div id="btn" style="background:#1a73e8;color:#ffffff;padding:8px;width:120px">A button</div>
          <div id="hero" style="background-image:linear-gradient(#333355,#555577);color:#ffffff;padding:8px"><span id="herotext">White over a dark picture</span></div>
          <div id="lighthero" style="background-image:linear-gradient(#ffffff,#eeeeee);color:#111111;padding:8px"><span id="lightherotext">Dark over a light picture</span></div>
          <img id="photo" src="/photo.png" width="60" height="60">
        </div></div></div>
        <div class="actions"><span id="reply">Reply</span></div>
      </div>
      <div class="msg" id="m2"><div class="wrap"><div class="a3s" id="b2">
        <div id="darkmail" style="background:#111111;color:#eeeeee;padding:20px">A newsletter designed dark <a id="darklink" href="#y" style="color:#8ab4f8">with a link</a></div>
      </div></div></div>
    </div>
  </div>
</div>
<div id="floats"><div><div class="pop" id="menu" role="menu"><div id="menu1">Mark as read</div><div id="menu2">Add star</div></div></div></div>
<script>
window.addEventListener('beforeunload', () => undefined);
// Shown a moment after the click, by its style alone: nothing is added.
document.getElementById('open-menu').onclick = () => setTimeout(() => { document.getElementById('menu').style.display = 'block'; }, 250);
// Suggested addresses, a moment after a letter is typed, as if fetched.
const suggest = (input) => setTimeout(() => {
  let list = document.getElementById('suggest');
  if (!list) {
    list = document.createElement('div');
    list.id = 'suggest';
    list.className = 'pop';
    list.setAttribute('role', 'listbox');
    const holder = document.createElement('div');
    holder.append(list);
    document.body.append(holder);
  }
  const box = input.getBoundingClientRect();
  list.style.left = (box.left - 60) + 'px';
  list.style.top = (box.bottom + 6 + scrollY) + 'px';
  list.innerHTML = '<div class="sug on" id="sug1"><div class="face" id="face1">T</div><div><b id="sugname">Tess Example</b><small id="sugaddr">tess@example.com</small></div></div>'
    + '<div class="sug" id="sug2"><img id="sugphoto" src="/avatar.png" width="32" height="32"><div><b>Ali Example</b><small>ali@example.com</small></div></div>';
  // Whether it was dark by the second frame after it appeared, which a
  // look on a timer would not manage.
  requestAnimationFrame(() => requestAnimationFrame(() => { window.__suggestDarkAtOnce = list.hasAttribute('gmt-dm'); }));
}, 100);
document.addEventListener('input', (event) => { if (event.target.id === 'to') suggest(event.target); });
document.getElementById('go').onclick = () => setTimeout(() => { location.href = '/other'; }, 0);
document.getElementById('open-compose').onclick = () => {
  const box = document.createElement('div');
  box.id = 'composewin';
  box.innerHTML = '<div id="composetitle">New Message</div>'
    + '<div class="AD" role="dialog"><div class="M9" id="composer">'
    + '<div id="torow"><span id="tolabel">To</span><input id="to" value="someone"><span id="cc">Cc Bcc</span></div>'
    + '<input id="subj" value="Subject line">'
    + '<div id="editor" contenteditable="true" role="textbox"><div id="typed">Hello there</div>'
    + '<blockquote id="quoted" style="color:#500050">Quoted text</blockquote><img id="pasted" src="/photo.png" width="40" height="40"></div>'
    + '<span id="sendbtn">Send</span></div></div>';
  document.body.append(box);
};
// Gmail showing a message a second time, in the ways it might. The first is
// a new element copied from the old one, attributes and all.
const firstBody = document.getElementById('b1').innerHTML;
window.__copyBody = () => {
  const old = document.getElementById('b1');
  const fresh = old.cloneNode(false);
  fresh.innerHTML = firstBody;
  old.replaceWith(fresh);
};
// "Dynamic" mail: the content arrives later, in a shadow tree...
window.__shadowBody = (mode) => {
  const host = document.createElement('div');
  host.id = 'shadowhost';
  document.getElementById('b1').replaceChildren(host);
  const tree = host.attachShadow({ mode });
  window.__shadowTree = tree;
  setTimeout(() => {
    tree.innerHTML = '<style>.card{background:#ffffff;color:#202124;padding:12px}.card a{color:#1a0dab}</style>'
      + '<div class="card" id="shadowcard"><p id="shadowtext">Find the hidden example</p><a id="shadowlink" href="#z">a link</a>'
      + '<img id="shadowphoto" src="/photo.png" width="40" height="40"></div>';
  }, 300);
};
// ...or in a frame of its own.
window.__frameBody = () => {
  const frame = document.createElement('iframe');
  frame.id = 'bodyframe';
  frame.setAttribute('frameborder', '0');
  frame.width = 500;
  frame.height = 120;
  frame.srcdoc = '<body style="margin:0"><p id="frametext" style="color:#202124">In a frame of its own</p>'
    + '<div id="framecard" style="background:#ffffff;color:#333333">On a white card</div></body>';
  document.getElementById('b1').replaceChildren(frame);
};
// A stylesheet that turns up after the message, insisting on its colours.
// Inside the message, as Gmail keeps a message's own stylesheet, or in <head>.
window.__lateStyle = (inMessage) => {
  const style = document.createElement('style');
  style.textContent = inMessage
    ? '#green{background-color:#ffffff;color:#006621}.x-c{background-color:#fafafa}'
    : '#outer #plain{background-color:#ffffff !important;color:#111111 !important}';
  (inMessage ? document.getElementById('outer') : document.head).append(style);
};
// Opening a collapsed message puts its body in place of the snippet.
document.getElementById('expand').onclick = () => {
  document.getElementById('m0').innerHTML = '<div class="wrap"><div class="a3s" id="b0"><p id="late" style="color:#202124">An earlier message, now open</p></div></div>';
};
// "Display images": Gmail fills in more of a message that is already open.
window.__addToBody = () => {
  const p = document.createElement('p');
  p.id = 'added';
  p.style.color = '#101010';
  p.textContent = 'Added after the message was opened';
  document.getElementById('outer').append(p);
};
// A message with a great many elements, to time.
window.__bigMessage = (count) => {
  const body = document.createElement('div');
  body.className = 'a3s';
  body.id = 'big';
  let html = '';
  for (let i = 0; i < count / 4; i += 1) {
    html += '<table bgcolor="#ffffff"><tr><td style="color:#' + (i % 2 ? '333333' : '1a0dab') + '">cell <span>' + i + '</span></td></tr></table>';
  }
  body.innerHTML = html;
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  wrap.append(body);
  document.getElementById('m2').append(wrap);
};
window.__ready = true;
</script>
</body></html>
""".replace("__ICON__", ICON)


def png(width, height, rgb):
    """A solid-colour PNG."""
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))
    row = b"\x00" + bytes(rgb) * width
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * height)) + chunk(b"IEND", b""))


PICTURES = {
    # Saturated on purpose: these must come through unchanged.
    "/photo.png": ("image/png", png(8, 8, (230, 40, 40))),
    "/avatar.png": ("image/png", png(8, 8, (40, 90, 230))),
    "/images/cleardot.gif": ("image/gif", b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"),
}

LOADING_CSS = "#loading{position:absolute;width:100%;height:100%;z-index:1000;background-color:#fff}"
LOADING_HTML = '<div id="loading"><div class="msg" style="text-align:center;margin-top:56px;font-weight:bold">Loading Gmail&hellip;</div></div>'
# ?early=dark: another dark-mode extension at work. While it starts it paints
# every element dark, and a little later takes that away again. That is timed
# to fall after /slow.js has let the page go, when frames are being drawn.
EARLY_DARK = (
    '<style id="otherdark">html,body,body *{background-color:#181a1b!important}</style>'
    "<script>setTimeout(() => { document.getElementById('otherdark').remove(); window.__earlyDarkGone = true; }, 1500);</script>"
)

# Same screen under a different id, for the fallback detection.
SPLASH_CSS = "#splash{position:fixed;inset:0;z-index:1000;background-color:#fff}"
SPLASH_HTML = '<div id="splash"><div style="text-align:center;margin-top:56px">Loading&hellip;</div></div>'

# How long the mock takes to answer a sync request, and every one it received.
ACK_DELAY = 0.1
SYNC_LOG = []
# Which rows are starred, as last told by a sync request.
STARS = {}


def remember_stars(body):
    try:
        ops = json.loads(body)[1][0]
    except (ValueError, TypeError, IndexError):
        return
    for op in ops:
        if op[1][0] == "star":
            for row, on in op[1][1]:
                STARS[row] = bool(on)

# Gmail's toolbars: a list with its Refresh button, the same list with a
# message ticked, an open message, and the settings, which have a title and no
# toolbar. Each view is built once and switched on and off, as Gmail does.
# Refresh acts on the release after a press, and works while it is hidden;
# with ?refresh=deaf it does nothing and only a focus event starts a sync.
# With ?back=nailed the message's Back button is where Refresh would go,
# and a margin does not move it.
TOOLBARS = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Gmail</title>
<style>
html,body{margin:0;height:100%;font-family:arial,sans-serif;font-size:14px}
body.dark{background:#111111;color:#e3e3e3}
body.light{background:#f6f8fc;color:#1f1f1f}
#side{position:fixed;left:0;top:64px;bottom:0;width:256px}
body.folded #side{width:72px}
#column{position:absolute;left:256px;right:16px;top:64px;bottom:16px}
body.folded #column{left:72px}
body.dark #column{background:#1f1f1f}
body.light #column{background:#ffffff}
/* Sizes, gaps, and layers as measured on real Gmail. */
.bar{position:relative;z-index:3;display:flex;height:20px;padding:14px 16px}
.group{display:flex;position:relative;margin-left:-12px;padding-right:8px}
.T-I{position:relative;z-index:0;width:20px;height:20px;margin:0 12px;background:rgba(128,128,128,.25)}
#tick{width:40px;height:20px;margin:0 12px;background:rgba(128,128,128,.25)}
.off{display:none!important}
#title{font-size:20px;font-weight:normal;margin:0;padding:12px 20px}
body.nailed #back{position:fixed;right:calc(100% - 370px)}
#scrim{position:fixed;inset:0;background:#000000;z-index:500}
</style></head>
<body class="__THEME__">
<div id="side"><button id="fold">fold</button></div>
<div id="column">
  <div id="listview">
    <div class="bar" gh="tm">
      <div class="group"><div id="tick" role="checkbox"></div></div>
      <div id="plain" class="group"><div id="native" class="T-I nu" act="20" role="button" data-tooltip="Actualiser"></div></div>
      <div id="ticked" class="group off"><div id="archive1" class="T-I" role="button"></div><div id="spam1" class="T-I" role="button"></div></div>
      <div class="group"><div id="more" class="T-I" role="button"></div></div>
    </div>
    <div role="main"><table><tbody><tr class="zA" id="r1"><td>Subject one</td></tr></tbody></table></div>
  </div>
  <div id="mailview" class="off">
    <div class="bar" gh="mtb">
      <div class="group"><div id="back" class="T-I" act="19" role="button"></div></div>
      <div id="acts" class="group"><div id="archive2" class="T-I" act="7" role="button"></div><div id="delete2" class="T-I" act="10" role="button"></div></div>
    </div>
    <div role="main"><h2>Subject one</h2><p>Text</p></div>
  </div>
  <div id="setview" class="off"><div role="main"><h1 id="title">Settings for everything</h1><p>Language</p></div></div>
</div>
<script>
const params = new URLSearchParams(location.search);
const by = (id) => document.getElementById(id);
window.__pressed = [];
window.__syncs = 0;
if (params.get('back') === 'nailed') document.body.classList.add('nailed');
function syncNow() {
  const request = new XMLHttpRequest();
  request.open('POST', '/sync/u/0/i/s?hl=en');
  request.onload = () => { window.__syncs += 1; };
  request.send('[]');
}
let down = null;
document.addEventListener('mousedown', (event) => { down = event.target; });
document.addEventListener('mouseup', (event) => {
  const button = event.target.closest('[role=button]');
  if (!button || down !== event.target) return;
  window.__pressed.push(button.id);
  if (button.id === 'native' && params.get('refresh') !== 'deaf') syncNow();
  if (button.id === 'back') location.hash = '#inbox';
});
window.addEventListener('focus', () => { if (params.get('refresh') === 'deaf') syncNow(); });
by('tick').onclick = () => { by('plain').classList.toggle('off'); by('ticked').classList.toggle('off'); };
by('fold').onclick = () => document.body.classList.toggle('folded');
by('r1').onclick = () => { location.hash = '#inbox/r1'; };
function route() {
  const hash = location.hash;
  by('listview').classList.toggle('off', hash === '#inbox/r1' || hash.startsWith('#settings'));
  by('mailview').classList.toggle('off', hash !== '#inbox/r1');
  by('setview').classList.toggle('off', !hash.startsWith('#settings'));
}
window.addEventListener('hashchange', route);
route();
window.__ready = true;
</script>
</body></html>
"""

PLAIN = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>{title}</title></head>
<body><p id="where">{title}</p></body></html>"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, body, content_type="text/html; charset=utf-8", status=200):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except ConnectionError:
            # The page went away before its answer: expected when a test
            # reloads it mid-request.
            self.close_connection = True

    def _ads(self, url):
        # A blocked request: the connection just ends, with no reply.
        if "mode=blocked" in url.query:
            self.close_connection = True
            return
        cors = {
            "Access-Control-Allow-Origin": "http://mail.google.com",
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Headers": "content-type",
            "Access-Control-Allow-Methods": "POST",
        }
        body = b"" if self.command == "OPTIONS" else b")]}'\n[[\"ad one\"]]"
        self.send_response(204 if self.command == "OPTIONS" else 200)
        for name, value in cors.items():
            self.send_header(name, value)
        self.send_header("Content-Type", "application/json; charset=UTF-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._route()

    def _route(self):
        url = urlparse(self.path)
        host = url.netloc or self.headers.get("Host", "")
        if host.startswith("mail-ads.google.com"):
            return self._ads(url)
        if not host.startswith("mail.google.com"):
            return self._send("not mocked", "text/plain", 404)
        path = url.path
        if path in PICTURES:
            kind, data = PICTURES[path]
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return None
        if path == "/mail/u/0/" and "view=conv" in url.query:
            theme = "light" if "theme=light" in url.query else "dark"
            topbar = ""
            if "upgrade=modern" in url.query:
                topbar = TOPBAR % '<div id="upgrade" class="modern"><span id="uptext">Upgrade</span></div>'
            elif "upgrade=shadow" in url.query:
                topbar = TOPBAR % (
                    '<div id="upgrade"></div><script>document.getElementById("upgrade").removeAttribute("id");'
                    'const host = document.querySelector("#upwrap div"); host.id = "uphost"; host.style.display = "inline-block";'
                    'host.attachShadow({mode: "closed"}).innerHTML = \'<button style="background:#0842a0;color:#d3e3fd;'
                    'padding:10px 24px;border:0;border-radius:20px;font-weight:bold">Upgrade</button>\';</script>')
            elif "upgrade=plain" in url.query:
                topbar = TOPBAR % '<span id="upgrade" role="button" tabindex="0"><span id="uptext">Mettre \u00e0 niveau</span></span>'
            elif "upgrade=1" in url.query:
                topbar = TOPBAR % '<a id="upgrade" class="gbUp q1" role="button" href="https://one.google.com/storage?x=1"><span id="uptext">Upgrade</span></a>'
            if "button=wrapped" in url.query:
                page = CONVERSATION.replace("__THEME__", theme + " wrapped").replace("__BUTTON__", "")
            else:
                page = CONVERSATION.replace("__THEME__", theme).replace("__BUTTON__", 'gh="cm"')
            return self._send(page.replace("__TOPBAR__", topbar))
        if path == "/mail/u/0/" and "view=bars" in url.query:
            return self._send(TOOLBARS.replace("__THEME__", "light" if "theme=light" in url.query else "dark"))
        if path == "/mail/u/0/":
            page = INBOX
            if "screen=none" in url.query:
                page = page.replace("__LOADING_CSS__", "").replace("__LOADING_HTML__", "")
            elif "screen=renamed" in url.query:
                page = page.replace("__LOADING_CSS__", SPLASH_CSS).replace("__LOADING_HTML__", SPLASH_HTML)
            else:
                page = page.replace("__LOADING_CSS__", LOADING_CSS).replace("__LOADING_HTML__", LOADING_HTML)
            if "early=dark" in url.query:
                page = page.replace("</head>", EARLY_DARK + "</head>")
            for row in ("r1", "r2"):
                page = page.replace(f"__STAR_{row}__", " T-KT-Jp" if STARS.get(row) else "")
            return self._send(page)
        if path == "/slow.js":
            time.sleep(1.2)
            return self._send("window.__slowLoaded = true;", "application/javascript")
        if path.startswith("/sync/"):
            SYNC_LOG.append({
                "path": path,
                "body": getattr(self, "body", ""),
                "token": self.headers.get("X-Framework-Xsrf-Token"),
                "type": self.headers.get("Content-Type"),
            })
            remember_stars(getattr(self, "body", ""))
            time.sleep(ACK_DELAY)
            return self._send("[]", "application/json")
        if path == "/other":
            return self._send(PLAIN.format(title="other"))
        return self._send("not found", "text/plain", 404)

    def do_GET(self):
        self._route()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        self.body = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        self._route()


def start():
    """Starts the server on a free port and returns (server, port)."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


if __name__ == "__main__":
    server, port = start()
    print(f"mock Gmail proxy on 127.0.0.1:{port}")
    threading.Event().wait()
