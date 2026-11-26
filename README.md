# FriendMock

Edge mock API server, part of the Cloudfriend platform.

FriendMock stands up a mock REST backend from a directory of fixtures in one line, so
front end work does not wait on a real service. It runs as Express middleware, watches
the fixture tree, and reloads on change.

~~~js
const mock = require('friendmock');
mock(app, { path: './mocker' });
~~~

| | |
| --- | --- |
| part of | Cloudfriend |
| runtime | Node 18 and newer |
| transport | Express middleware |
| reload | file watch on the fixture tree |

## Fixtures

A fixture is a module exporting GET, POST and friends, keyed by route.

~~~js
module.exports = {
  'GET /api/users': (req, res) => res.json([{ id: 1 }]),
  'POST /api/users': (req, res) => res.status(201).json({ id: 2 }),
};
~~~

## Status

Maintained inside Cloudfriend. Diverges from the library it grew out of: no body on 204
and 304, pinned fixtures for the empty response path, and a fixture tree that survives
restarts.

## Layout

| path | contents |
| --- | --- |
| packages/core | middleware, request and proxy handling |
| packages/cli | command line entry |
| example | Express, webpack and create react app setups |
