#!/usr/bin/env node
// Steady request load against the edge with a mix of allowed, blocked and throttled paths.
// Prints a status histogram every REPORT_SECONDS. Runs for DURATION_SECONDS, or forever when 0.
import http2 from 'node:http2';

const EDGE_URL = process.env.EDGE_URL ?? 'https://127.0.0.1:8443';
const HOST = process.env.ZONE_HOST ?? 'app.cloudfriend.test';
const RPS = Number(process.env.RPS ?? 5);
const DURATION_SECONDS = Number(process.env.DURATION_SECONDS ?? 0);
const REPORT_SECONDS = Number(process.env.REPORT_SECONDS ?? 10);
const PATHS = ['/', '/', '/', '/api/users/1', '/api/users/2', '/hello', '/limited', '/admin'];
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  accept: 'application/json',
  'accept-language': 'en-US,en;q=0.5',
  'accept-encoding': 'identity',
};

let session = null;
const counts = new Map();
const latencies = [];

function connection() {
  if (session === null || session.closed || session.destroyed) {
    session = http2.connect(EDGE_URL, { rejectUnauthorized: false, servername: HOST });
    session.on('error', () => {
      session = null;
    });
  }
  return session;
}

function record(key, startedAt) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  latencies.push(performance.now() - startedAt);
}

function fire() {
  const path = PATHS[Math.floor(Math.random() * PATHS.length)];
  const startedAt = performance.now();
  let stream;
  try {
    stream = connection().request({ ':method': 'GET', ':path': path, ':authority': HOST, ...HEADERS });
  } catch {
    record('connect_error', startedAt);
    session = null;
    return;
  }
  let status = 'no_response';
  stream.on('response', (headers) => {
    status = String(headers[':status']);
  });
  stream.on('error', () => {
    status = 'stream_error';
  });
  stream.on('close', () => record(status, startedAt));
  stream.resume();
  stream.end();
}

function report() {
  const sorted = latencies.splice(0).sort((a, b) => a - b);
  const at = (q) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]).toFixed(1);
  const summary = [...counts.entries()].sort().map(([status, count]) => `${status}=${count}`).join(' ');
  counts.clear();
  process.stdout.write(`loadgen ${new Date().toISOString()} ${summary === '' ? 'no requests' : summary} p50=${at(0.5)}ms p99=${at(0.99)}ms\n`);
}

const fireTimer = setInterval(fire, Math.max(1, Math.round(1000 / RPS)));
const reportTimer = setInterval(report, REPORT_SECONDS * 1000);

function stop() {
  clearInterval(fireTimer);
  clearInterval(reportTimer);
  report();
  session?.close();
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
if (DURATION_SECONDS > 0) setTimeout(stop, DURATION_SECONDS * 1000);
