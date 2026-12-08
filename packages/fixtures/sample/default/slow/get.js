module.exports = {
  response: { status: 200, body: { area: 'slow' } },
  fault: { latency: { distribution: 'uniform', minMs: 150, maxMs: 400 } },
};
