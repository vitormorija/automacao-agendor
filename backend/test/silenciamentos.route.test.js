// Rotas do painel para silenciamentos: o admin lista e reativa. A permissão (403 para quem não é
// admin) é medida em routes.adminMatrix.test.js; aqui fica o comportamento.
require('./setup');

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, tokenFor } = require('./helpers/httpServer');
const db = require('../src/db');

const ADMIN = 'chefe@example.invalid';

test('admin lista os silenciamentos e reativa um deles', async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());
  process.env.ADMIN_USERS = ADMIN;
  const token = tokenFor(ADMIN);

  const s = db.criarSilenciamento({
    email: 'pessoa@example.invalid',
    orgId: 42,
    orgNome: 'Hydra Foods',
  });

  const lista = await srv.request('/api/silenciamentos', { token });
  assert.equal(lista.status, 200);
  assert.equal(lista.body.ok, true);
  const item = lista.body.silenciamentos.find((x) => x.id === s.id);
  assert.equal(item.org_nome, 'Hydra Foods');
  assert.equal(item.revogado_em, null);

  const rev = await srv.request(`/api/silenciamentos/${s.id}`, {
    method: 'DELETE',
    token,
  });
  assert.equal(rev.status, 200);
  assert.equal(db.silenciamentoAtivo('pessoa@example.invalid', 42), undefined);

  const denovo = await srv.request(`/api/silenciamentos/${s.id}`, {
    method: 'DELETE',
    token,
  });
  assert.equal(denovo.status, 404, 'reativar duas vezes não finge sucesso');

  const invalido = await srv.request('/api/silenciamentos/abc', {
    method: 'DELETE',
    token,
  });
  assert.equal(invalido.status, 400);

  const depois = await srv.request('/api/silenciamentos', { token });
  const revogado = depois.body.silenciamentos.find((x) => x.id === s.id);
  assert.equal(revogado.revogado_por, ADMIN);
  assert.ok(revogado.revogado_em);
});
