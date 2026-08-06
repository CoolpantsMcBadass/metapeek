'use strict';
// Email, as a file. RFC 5322: headers, a blank line, then the body.
//
// An .eml carries more about the people and the machines than any other
// format here, and unlike a document's properties none of it is a side effect.
// The Received chain is a signed-in-triplicate record of every server the
// message passed through, in reverse order, usually including the IP address
// of the machine that sent it. X-Originating-IP says it outright. Message-ID
// almost always ends in the sending host's own name. X-Mailer names the
// program. Every one of those is written on purpose, by something other than
// the sender, and none of it is visible in a mail client.
//
// Forwarding an email as a file, or attaching one to a records request, sends
// all of it.

const { looksIdentifying, harvestStrings } = require('./report');
const { row } = require('./ooxml');

// A header block is followed by a blank line. Continuation lines start with
// whitespace and belong to the header above them.
function splitHeaders(text) {
  const end = /\r?\n\r?\n/.exec(text);
  const block = end ? text.slice(0, end.index) : text;
  const lines = block.split(/\r?\n/);
  const headers = [];
  for (const line of lines) {
    if (/^\s/.test(line) && headers.length) headers[headers.length - 1].value += ` ${line.trim()}`;
    else {
      const at = line.indexOf(':');
      if (at > 0) headers.push({ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() });
    }
  }
  return headers;
}

// Looks like a header block rather than prose that happens to have a colon in
// it. Two of the three headers every message must carry is enough.
function looksLikeEmail(text) {
  const head = text.slice(0, 8192);
  const required = ['from:', 'to:', 'date:', 'subject:', 'message-id:', 'received:'];
  const seen = required.filter((h) => new RegExp(`^${h}`, 'im').test(head));
  return seen.length >= 2 && /^[A-Za-z-]+:/m.test(head);
}

const decodeWord = (s) => String(s || '')
  // =?utf-8?B?…?= and =?utf-8?Q?…?=, which is how a non-ASCII name travels.
  .replace(/=\?[^?]+\?[Bb]\?([^?]*)\?=/g, (_, b) => {
    try { return Buffer.from(b, 'base64').toString('utf8'); } catch { return _; }
  })
  .replace(/=\?[^?]+\?[Qq]\?([^?]*)\?=/g, (_, q) => q.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (__, h) => String.fromCharCode(parseInt(h, 16))));

// "Ada Lovelace <ada@example.com>, bob@example.com"
function addresses(value) {
  const out = [];
  for (const part of String(value || '').split(/,(?![^<]*>)/)) {
    const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(part) || [null, '', part.trim()];
    const name = decodeWord(m[1]).replace(/^["']|["']$/g, '').trim();
    const address = m[2].trim();
    if (address) out.push({ name, address });
  }
  return out;
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Addresses that name a machine on somebody's own network rather than a host
// on the internet, which is the half worth pointing at.
const PRIVATE_IP = /^(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

function parse(buf, report) {
  report.formatFamily = 'eml';
  report.format = 'Email message (.eml)';
  const text = buf.toString('utf8');
  const headers = splitHeaders(text);
  const get = (name) => {
    const h = headers.find((x) => x.name.toLowerCase() === name);
    return h ? h.value : null;
  };
  const all = (name) => headers.filter((x) => x.name.toLowerCase() === name).map((x) => x.value);

  const subject = decodeWord(get('subject'));
  report.time('Sent', get('date'), 'Date header');
  report.producer = get('x-mailer') || get('user-agent') || null;

  for (const [header, role] of [['from', 'Sent it'], ['to', 'Received it'], ['cc', 'Copied in'], ['reply-to', 'Replies go to']]) {
    for (const a of addresses(get(header))) {
      report.email(a.address, `${header.toUpperCase()} header`);
      if (a.name && looksIdentifying(a.name)) report.person(a.name, role, `${header} header`);
    }
  }
  // Blind copies should not be in a delivered message at all. In one that was
  // saved from the sender's own outbox they are, and they name people the
  // other recipients were never told about.
  const bcc = addresses(get('bcc'));
  bcc.forEach((a) => report.email(a.address, 'BCC header'));

  // The route the message took, newest first, as each server prepended itself.
  const received = all('received');
  const hops = received.map((value) => {
    const from = /from\s+([^\s;]+)/i.exec(value);
    const by = /\bby\s+([^\s;]+)/i.exec(value);
    const when = /;\s*(.+)$/.exec(value);
    const ips = [...new Set(value.match(IPV4) || [])];
    return { from: from ? from[1] : null, by: by ? by[1] : null, when: when ? when[1].trim() : null, ips };
  });
  hops.slice().reverse().forEach((h, i) => {
    if (h.when) report.time(`Handled by server ${i + 1}`, new Date(h.when), 'Received header', h.by || undefined);
  });

  const originating = get('x-originating-ip');
  const routeIps = [...new Set(hops.flatMap((h) => h.ips))];
  const privateIps = routeIps.filter((ip) => PRIVATE_IP.test(ip));

  // Message-ID is generated by the sending server and nearly always ends in
  // its own hostname.
  const messageId = get('message-id');
  const idHost = messageId ? /@([^>@\s]+)>?\s*$/.exec(messageId) : null;

  report.group('Message', [
    row('Subject', subject),
    row('From', decodeWord(get('from'))),
    row('To', decodeWord(get('to'))),
    row('Cc', decodeWord(get('cc'))),
    row('Bcc', decodeWord(get('bcc')), 'A delivered message should not carry this. One saved from the sender\'s own mailbox does.'),
    row('Date', get('date')),
    row('Message ID', messageId, 'Generated by the sending server, and it usually ends in that server\'s own name.'),
    row('Sent with', report.producer, 'The mail program, which names the platform and often its exact version.'),
    row('In reply to', get('in-reply-to')),
  ]);

  if (hops.length) {
    report.group('The route it took', hops.slice().reverse().map((h, i) =>
      row(`Hop ${i + 1}`, [h.from && `from ${h.from}`, h.by && `by ${h.by}`, h.ips.length && h.ips.join(', ')].filter(Boolean).join('  ·  '))),
    { collapsed: hops.length > 4 });
  }

  const auth = [get('dkim-signature'), get('authentication-results')].filter(Boolean).join(' ');
  const signingDomains = [...new Set([...auth.matchAll(/\bd=([A-Za-z0-9.-]+)/g)].map((m) => m[1]))];
  if (signingDomains.length) {
    report.group('Signed by', signingDomains.map((d) => row('Domain', d)), { collapsed: true });
  }

  // The body only. Harvesting the headers as well turned the Message-ID,
  // which is an identifier shaped like an address and not one, into a
  // reported address; every real address in the headers is already read from
  // the field it belongs to.
  const blank = /\r?\n\r?\n/.exec(text);
  const body = blank ? text.slice(blank.index) : '';
  const found = harvestStrings(body);
  found.emails.forEach((e) => report.email(e, 'message body'));

  // --- what it gives away ---

  if (originating) {
    report.leak('high', 'The sender\'s own IP address is in the headers',
      `X-Originating-IP records ${originating}. That is the machine the message was written on, not a mail server, and it places the sender on a network and usually in a town.`,
      'X-Originating-IP header',
      'Nothing can be done to a message already sent. Webmail providers that add this can often be avoided by using a mail client instead.');
  }
  if (privateIps.length) {
    report.leak('medium', 'Addresses from inside a private network are in the route',
      `${privateIps.join(', ')}. Those are machines on somebody's own network rather than hosts on the internet, so the route maps out part of an internal network.`,
      'Received headers', 'Break the chain by forwarding the text rather than the message file.');
  } else if (routeIps.length) {
    report.note(`The message records ${routeIps.length} server address${routeIps.length === 1 ? '' : 'es'} it passed through, all of them public.`);
  }
  if (bcc.length) {
    report.leak('high', `${bcc.length} blind-copied recipient${bcc.length === 1 ? '' : 's'} named in this file`,
      `${bcc.map((a) => a.address).join(', ')}. A message as delivered does not carry its blind copies. This one does, which means it was saved from the sender's side, and it names people every other recipient was told nothing about.`,
      'BCC header', 'Do not pass on a message file saved from your own mailbox.');
  }
  if (idHost && report.emails.length) {
    report.note(`The message ID names ${idHost[1]} as the server that created it.`);
  }
  if (hops.length) {
    report.note(`This message passed through ${hops.length} server${hops.length === 1 ? '' : 's'}, each of which stamped itself and the time into the headers. That record travels with the file.`);
  }

  report.scrub = {
    supported: false,
    reason: 'The headers are the message. Rewriting them would produce a file that claims to be a record of something that did not happen.',
    actions: [
      'Forward the text of the message rather than the message file',
      'Or copy the part that matters into a new document',
    ],
  };
  return report;
}

module.exports = { parse, looksLikeEmail, splitHeaders, addresses, decodeWord };
