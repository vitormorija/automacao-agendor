// Leitura da caixa de entrada (caixaDeEntrada.js) contra um cliente IMAP falso.
//
// Prova que: pedido válido silencia, confirma e marca como lido; pedido inválido não silencia
// mas é marcado (não volta a cada 5 min); mensagem sem código não é tocada; pedido repetido não
// manda segunda confirmação; sem credencial, nem conecta.
require('./setup');

const { test, mock, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');

process.env.SMTP_PASS = 'senha-de-teste';

let confirmacoes = [];
mock.method(nodemailer, 'createTransport', () => ({
  verify: async () => true,
  sendMail: async (o) => {
    confirmacoes.push(o);
    return {};
  },
}));

const db = require('../src/db');
const { codigoSilenciar } = require('../src/silenciar');
const { processarCaixa } = require('../src/caixaDeEntrada');

db.setConfig('smtp_user', 'agendor@exemplo.invalid');
db.setConfig('smtp_host', 'imap.exemplo.invalid');

// Caixa falsa: uid -> { assunto, remetente }. Registra o que o código fez com ela.
function clienteFalso(mensagens) {
  const estado = { conectou: false, saiu: false, marcadas: [], liberou: false };
  const cliente = {
    estado,
    connect: async () => {
      estado.conectou = true;
    },
    getMailboxLock: async (caixa) => {
      assert.equal(caixa, 'INBOX');
      return { release: () => (estado.liberou = true) };
    },
    search: async (criterio) => {
      assert.equal(criterio.seen, false, 'só lê mensagens não lidas');
      return Object.keys(mensagens).map(Number);
    },
    fetchOne: async (uid) => ({
      envelope: {
        subject: mensagens[uid].assunto,
        from: [{ address: mensagens[uid].remetente }],
      },
    }),
    messageFlagsAdd: async (uid, flags) => {
      assert.deepEqual(flags, ['\\Seen']);
      estado.marcadas.push(uid);
    },
    logout: async () => {
      estado.saiu = true;
    },
  };
  return cliente;
}

const PESSOA = 'pessoa@exemplo.invalid';
const ORG = 777;
const assuntoValido = (email = PESSOA, org = ORG) =>
  `Silenciar avisos: Hydra Foods [${codigoSilenciar(email, org)}]`;

beforeEach(() => {
  confirmacoes = [];
});

test('pedido válido: silencia, confirma e marca como lido', async () => {
  const cliente = clienteFalso({
    10: { assunto: assuntoValido(), remetente: PESSOA },
  });
  const r = await processarCaixa({ criarCliente: () => cliente });
  assert.deepEqual(r, { aplicados: 1, recusados: 0 });
  const ativo = db.silenciamentoAtivo(PESSOA, ORG);
  assert.ok(ativo);
  assert.equal(ativo.org_nome, 'Hydra Foods');
  assert.deepEqual(cliente.estado.marcadas, [10]);
  assert.equal(confirmacoes.length, 1);
  assert.equal(confirmacoes[0].to, PESSOA);
  assert.equal(confirmacoes[0].subject, 'Avisos silenciados · Hydra Foods');
  assert.ok(cliente.estado.liberou && cliente.estado.saiu);
});

test('pedido repetido: não cria outra linha nem manda outra confirmação', async () => {
  const cliente = clienteFalso({
    11: { assunto: assuntoValido(), remetente: PESSOA },
  });
  const r = await processarCaixa({ criarCliente: () => cliente });
  assert.equal(r.aplicados, 1);
  assert.equal(confirmacoes.length, 0);
  assert.deepEqual(cliente.estado.marcadas, [11]);
});

test('remetente diferente do destinatário: recusado, mas marcado como lido', async () => {
  const cliente = clienteFalso({
    12: {
      assunto: assuntoValido(PESSOA, 888),
      remetente: 'intruso@exemplo.invalid',
    },
  });
  const r = await processarCaixa({ criarCliente: () => cliente });
  assert.deepEqual(r, { aplicados: 0, recusados: 1 });
  assert.equal(
    db.silenciamentoAtivo('intruso@exemplo.invalid', 888),
    undefined,
  );
  assert.equal(db.silenciamentoAtivo(PESSOA, 888), undefined);
  assert.deepEqual(cliente.estado.marcadas, [12]);
  assert.equal(confirmacoes.length, 0);
});

test('mensagem sem código: não é tocada', async () => {
  const cliente = clienteFalso({
    13: { assunto: 'Re: [Sistema] reunião amanhã', remetente: PESSOA },
  });
  const r = await processarCaixa({ criarCliente: () => cliente });
  assert.deepEqual(r, { aplicados: 0, recusados: 0 });
  assert.deepEqual(cliente.estado.marcadas, []);
});

test('sem senha do SMTP: nem conecta', async () => {
  const antes = process.env.SMTP_PASS;
  process.env.SMTP_PASS = '';
  try {
    let criou = false;
    const r = await processarCaixa({
      criarCliente: () => {
        criou = true;
        return clienteFalso({});
      },
    });
    assert.deepEqual(r, { aplicados: 0, recusados: 0 });
    assert.equal(criou, false);
  } finally {
    process.env.SMTP_PASS = antes;
  }
});
