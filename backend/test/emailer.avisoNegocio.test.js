// Aviso por negócio — formato minimalista (nov/2026).
//
// 1. A EMPRESA abre o assunto: é o que a pessoa reconhece na caixa de entrada sem abrir.
// 2. O aviso é sempre sobre o NEGÓCIO: "Lead parado" fazia quem recebia ir conferir a empresa.
// 3. Quando a empresa tem outro responsável, o e-mail diz isso e diz o que fazer.
require('./setup');

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');

const { setConfig } = require('../src/db');
setConfig('smtp_host', 'smtp.exemplo.invalid');
setConfig('smtp_port', '587');
setConfig('smtp_user', 'usuario@exemplo.invalid');
setConfig('smtp_from', 'automacao@exemplo.invalid');

const enviados = [];
mock.method(nodemailer, 'createTransport', () => ({
  verify: async () => true,
  sendMail: async (opcoes) => {
    enviados.push(opcoes);
    return {};
  },
}));

const { sendStaleNotification, _interno } = require('../src/emailer');
const { dealEmailHtml } = _interno;

const NEGOCIO = {
  id: 4242,
  title: 'Contato Sintético',
  ownerName: 'Fulana',
  organization: 'Organização Sintética',
  orgCategory: null,
  dealType: 'Lead',
  funnel: 'Funil Padrão',
  stage: 'Proposta',
  daysSinceUpdate: 24,
  updatedAt: '2026-07-01T12:00:00.000Z',
  createdAt: '2026-05-01T12:00:00.000Z',
  webUrl: 'https://web.agendor.com.br/deal/4242',
};

const html = (deal, extra = {}) =>
  dealEmailHtml({ deal, ownerName: 'Fulana', role: 'owner', ...extra });

async function assuntoDe(deal) {
  await sendStaleNotification({
    deal,
    ownerEmail: 'dono@exemplo.invalid',
    logId: 1,
  });
  return enviados.at(-1).subject;
}

test('assunto: abre com a empresa e fala em negócio', async () => {
  assert.equal(
    await assuntoDe(NEGOCIO),
    'Organização Sintética · negócio parado há 24 dias',
  );
});

test('assunto: sem empresa, usa o título do negócio', async () => {
  assert.equal(
    await assuntoDe({ ...NEGOCIO, organization: null }),
    'Contato Sintético · negócio parado há 24 dias',
  );
});

test('corpo: empresa, negócio, etapa, data e botão — e nada de "Lead parado"', () => {
  const h = html(NEGOCIO);
  assert.ok(h.includes('Organização Sintética'));
  assert.ok(h.includes('Contato Sintético'));
  assert.ok(h.includes('Proposta · última atualização em'));
  assert.ok(h.includes('Este negócio está sem atualização há'));
  assert.ok(h.includes('Abrir no Agendor'));
  assert.ok(h.includes('href="https://web.agendor.com.br/deal/4242"'));
  assert.ok(!h.includes('Lead parado'));
});

test('corpo: sem empresa, o título vira o destaque e não se repete', () => {
  const h = html({ ...NEGOCIO, organization: null });
  assert.equal(h.split('Contato Sintético').length - 1, 1);
});

test('autor: a frase diz que foi ele quem criou', () => {
  assert.ok(
    html(NEGOCIO, { role: 'author' }).includes('Um negócio que você criou'),
  );
});

test('rodapé explica que registro só na empresa não conta', () => {
  assert.ok(
    html(NEGOCIO).includes('Só contam atualizações feitas no card do negócio'),
  );
});

test('responsáveis diferentes: o aviso aparece com os dois nomes', () => {
  const h = html({
    ...NEGOCIO,
    responsavelDivergente: true,
    orgOwnerName: 'Ciclana',
  });
  assert.ok(h.includes('A empresa está com <strong>Ciclana</strong>'));
  assert.ok(h.includes('continua no nome de <strong>Fulana</strong>'));
});

test('mesmo responsável (ou desconhecido): nenhum aviso', () => {
  for (const extra of [
    {},
    { responsavelDivergente: false, orgOwnerName: 'Fulana' },
  ]) {
    assert.ok(!html({ ...NEGOCIO, ...extra }).includes('A empresa está com'));
  }
});

test('o nome do responsável da empresa sai escapado', () => {
  const carga = '<script>alert(1)</script>';
  const h = html({
    ...NEGOCIO,
    responsavelDivergente: true,
    orgOwnerName: carga,
  });
  assert.ok(!h.includes(carga));
});

test('botão abre o card direto no Agendor, mesmo com BASE_URL e logId', () => {
  const antes = process.env.BASE_URL;
  process.env.BASE_URL = 'http://10.10.15.23';
  try {
    const h = dealEmailHtml({
      deal: NEGOCIO,
      ownerName: 'Fulana',
      role: 'owner',
      logId: 99,
    });
    assert.ok(
      !h.includes('/api/track/click'),
      'o botão ainda passa pelo servidor da VPN',
    );
    assert.ok(h.includes('href="https://web.agendor.com.br/deal/4242"'));
  } finally {
    if (antes === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = antes;
  }
});
