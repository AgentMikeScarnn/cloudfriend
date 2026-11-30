module.exports = {
  response: { status: 200, body: { area: 'slow' } },
  fault: { latency: { kind: 'uniform', minMs: 150, maxMs: 400 } },
};
