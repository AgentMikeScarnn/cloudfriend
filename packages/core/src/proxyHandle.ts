import URL from 'url';
import httpProxy from 'http-proxy';
import { Request, Response } from 'express';
import color from 'colors-cli/safe';
import { MockerOption, HttpProxyListeners } from '.';

const QUERY_PART = /(.*)\?/;

/**
 * Applies every rewrite rule to the request path, then reattaches the original
 * query string. Rules are matched as regular expressions against `req.path`.
 */
function rewritePath(req: Request, rules: Record<string, string> = {}) {
  const patterns = Object.keys(rules);
  if (patterns.length === 0) {
    return;
  }

  let target = req.path;
  for (const pattern of patterns) {
    target = target.replace(new RegExp(pattern), rules[pattern]);
  }

  const query = req.url.indexOf('?') > 0 ? req.url.replace(QUERY_PART, '') : '';
  req.query = URL.parse(req.url, true).query;
  req.url = req.originalUrl = query ? `${target}?${query}` : target;
}

/** Builds the proxy server and attaches the caller supplied listeners. */
function buildProxy(listeners: HttpProxyListeners) {
  const server = httpProxy.createProxyServer({});

  server.on('error', (err: Error) => {
    const tag = color.red_b.black(` Proxy Failed: ${err.name}`);
    console.error(`${tag} ${err.message || ''} ${err.stack || ''} !!`);
  });

  for (const event of Object.keys(listeners)) {
    server.on(event, listeners[event]);
  }

  return server;
}

export function proxyHandle(req: Request, res: Response, options: MockerOption = {}, proxyKey: string) {
  const upstream = URL.parse(options.proxy[proxyKey]);

  if (options.changeHost) {
    req.headers.host = upstream.host;
  }

  const { options: proxyOptions = {}, listeners = {} as HttpProxyListeners } = options.httpProxy || {};

  rewritePath(req, options.pathRewrite);
  buildProxy(listeners).web(req, res, Object.assign({ target: upstream.href }, proxyOptions));
}
