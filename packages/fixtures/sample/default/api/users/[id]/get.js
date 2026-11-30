module.exports = {
  handler(req, res) {
    res.json({ id: req.params.id, name: `user-${req.params.id}`, active: true });
  },
};
