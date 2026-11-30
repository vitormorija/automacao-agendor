const express = require('express');
const router = express.Router();
const { listarSilenciamentos, revogarSilenciamento } = require('../db');
const { requireAdmin } = require('../middleware/requireAdmin');
const { auditar } = require('../middleware/auditoria');

// ── Silenciamentos (painel do admin) ────────────────────────────
// Quem pediu para não receber os avisos de qual empresa (silenciar.js). Só o admin vê e só ele
// reativa: o pedido chega por e-mail, e quem desfaz precisa enxergar o que está silenciado.

// ── GET /api/silenciamentos ──────────────────────────────────────
router.get('/', requireAdmin, (_req, res) => {
  res.json({ ok: true, silenciamentos: listarSilenciamentos() });
});

// ── DELETE /api/silenciamentos/:id ───────────────────────────────
// Reativa os avisos. Não apaga a linha: preenche `revogado_em`, para o histórico ficar.
router.delete(
  '/:id',
  auditar('silenciamento.revogar'),
  requireAdmin,
  (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, message: 'Id inválido.' });
    }
    if (!revogarSilenciamento(id, req.user?.username)) {
      return res.status(404).json({
        ok: false,
        message: 'Silenciamento não encontrado ou já reativado.',
      });
    }
    res.json({ ok: true, message: 'Avisos reativados.' });
  },
);

module.exports = router;
