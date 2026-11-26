import URL from 'url';
import bodyParser from 'body-parser';
import { Request, Response, NextFunction } from 'express';
import { MockerOption, MockerProxyRoute } from '.';
import { pathMatch } from './utils';

type ParserFactory = (options: MockerOption) => ReturnType<typeof bodyParser.json>;

type HandleContext = {
  req: Request;
  res: Response;
  next: NextFunction;
  options: MockerOption;
  mocker: MockerProxyRoute;
  mockerKey: string;
};

const MEDIA_TYPE_PARAMS = /;.*$/;

/**
 * Picks a body parser for the request media type. An explicit entry in
 * `bodyParserConf` wins; the fallback table keeps older configurations working
 * without one. Returns undefined when the caller should use the JSON default.
 */
function parserForMediaType(mediaType: string, options: MockerOption): ParserFactory | undefined {
  const overrides = options.bodyParserConf;
  const kind = overrides ? overrides[mediaType] : undefined;

  switch (kind) {
    case 'raw': return (o) => bodyParser.raw({ ...o.bodyParserRaw });
    case 'text': return (o) => bodyParser.text({ ...o.bodyParserText });
    case 'urlencoded': return (o) => bodyParser.urlencoded({ extended: false, ...o.bodyParserUrlencoded });
    case 'json': return (o) => bodyParser.json({ ...o.bodyParserJSON });
    default: break;
  }

  switch (mediaType) {
    case 'text/plain': return (o) => bodyParser.raw({ ...o.bodyParserRaw });
    case 'text/html': return (o) => bodyParser.text({ ...o.bodyParserText });
    case 'application/x-www-form-urlencoded': return (o) => bodyParser.urlencoded({ extended: false, ...o.bodyParserUrlencoded });
    default: return undefined;
  }
}

export function mockerHandle(ctx: HandleContext) {
  const { options = {}, req, res, next, mocker, mockerKey } = ctx || {};

  const mediaType = (req.get('Content-Type') || '').replace(MEDIA_TYPE_PARAMS, '');
  const factory = parserForMediaType(mediaType, options);
  const parse = factory ? factory(options) : bodyParser.json({ ...options.bodyParserJSON });

  parse(req, res, () => {
    const entry = mocker[mockerKey];

    if (typeof entry === 'function') {
      const [method, route] = mockerKey.split(' ');
      req.params = pathMatch({ sensitive: false, trailing: false, end: false })(route)(URL.parse(req.url).pathname);
      entry(req, res, next);
      return;
    }

    // 204 and 304 carry no payload; a body would make strict clients reject the response
    if (res.statusCode === 204 || res.statusCode === 304) {
      res.end();
      return;
    }

    res.json(entry);
  });
}
