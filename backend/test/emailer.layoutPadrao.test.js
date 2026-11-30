// Layout padrão dos quatro e-mails (nov/2026): mesma moldura, assunto sem emoji e conteúdo
// enxuto. O aviso diário tem o seu próprio arquivo (emailer.avisoNegocio.test.js); aqui ficam
// os dois resumos semanais e a redefinição de senha.
require('./setup');

const { test, mock, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');

const { setConfig } = require('../src/db');
setConfig('smtp_host', 'smtp.exemplo.invalid');
setConfig('smtp_port', '587');
setConfig('smtp_user', 'usuario@exemplo.invalid');
setConfig('smtp_from', 'automacao@exemplo.invalid');
setConfig('stale_days', '15');

let enviados = [];
mock.method(nodemailer, 'createTransport', () => ({
  verify: async () => true,
  sendMail: async (opcoes) => {
    enviados.push(opcoes);
    return {};
  },
}));
beforeEach(() => {
  enviados = [];
});

const {
  sendWeeklySummary,
  sendOwnerWeeklySummary,
  sendResetPasswordEmail,
  _interno,
} = require('../src/emailer');
const { dealEmailHtml } = _interno;

function negocio(id, dias, extra = {}) {
  return {
    id,
    title: `Contato ${id}`,
    organization: `Empresa ${id}`,
    ownerId: 7,
    ownerName: 'Fulana de Tal',
    stage: 'Proposta',
    funnel: 'Comercial',
    dealType: 'Lead',
    daysSinceUpdate: dias,
    updatedAt: '2026-07-01T12:00:00.000Z',
    createdAt: '2026-05-01T12:00:00.000Z',
    webUrl: `https://web.agendor.com.br/deal/${id}`,
    ...extra,
  };
}

const MOLDURA = 'max-width:560px';

test('resumo do admin: assunto, totais e lista por responsável', async () => {
  await sendWeeklySummary({
    deals: [negocio(1, 20), negocio(2, 40)],
    adminEmails: ['admin@exemplo.invalid'],
  });
  const { subject, html } = enviados[0];
  assert.equal(subject, 'Resumo semanal · 2 negócios parados');
  assert.ok(html.includes(MOLDURA));
  assert.ok(html.includes('média de 30 dias · máximo de 40 dias'));
  assert.ok(html.includes('<strong>Fulana de Tal</strong>'));
  assert.ok(html.includes('Empresa 1') && html.includes('Empresa 2'));
  assert.ok(!html.includes('Leads parados'), 'não divide mais por categoria');
});

test('resumo do admin: singular com um negócio só', async () => {
  await sendWeeklySummary({
    deals: [negocio(1, 20)],
    adminEmails: ['admin@exemplo.invalid'],
  });
  assert.equal(enviados[0].subject, 'Resumo semanal · 1 negócio parado');
});

test('resumo do comercial: assunto, saudação e lista do mais parado ao menos', async () => {
  await sendOwnerWeeklySummary({
    deals: [negocio(1, 20), negocio(2, 50)],
    users: { 7: { email: 'fulana@exemplo.invalid', name: 'Fulana de Tal' } },
  });
  const { subject, html } = enviados[0];
  assert.equal(subject, '2 negócios parados · resumo semanal');
  assert.ok(html.includes(MOLDURA));
  assert.ok(html.includes('Olá, <strong>Fulana</strong>.'));
  assert.ok(html.indexOf('Empresa 2') < html.indexOf('Empresa 1'));
});

test('redefinição de senha: assunto sem emoji e botão com o link', async () => {
  const url = 'https://exemplo.invalid/reset?token=abc';
  await sendResetPasswordEmail({ to: 'x@exemplo.invalid', resetUrl: url });
  const { subject, html } = enviados[0];
  assert.equal(subject, 'Redefinição de senha · Automação Agendor');
  assert.ok(html.includes(MOLDURA));
  assert.ok(html.includes(`href="${url}"`));
  assert.ok(html.includes('O link vale por 1 hora'));
});

test('aviso diário usa a mesma moldura', () => {
  const html = dealEmailHtml({
    deal: negocio(1, 20),
    ownerName: 'Fulana de Tal',
    role: 'owner',
  });
  assert.ok(html.includes(MOLDURA));
  assert.ok(html.includes('Olá, <strong>Fulana</strong>.'));
});
