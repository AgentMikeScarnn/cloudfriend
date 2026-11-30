module.exports = {
  handler(req, res) {
    res.json({ received: req.body, forwardedFor: req.get('x-forwarded-for') ?? null });
  },
};
