// Silenciar os avisos de uma empresa (silenciar.js) — código, regra e efeito na rodada.
//
// O que este arquivo prova:
//   1. o código do e-mail só vale para o MESMO destinatário e a MESMA organização;
//   2. o silêncio cala só os negócios NÃO atualizados depois do pedido, e só para quem pediu;
//   3. runCheck (envio) e runCheckOnly (prévia do painel) concordam sobre quem recebe;
//   4. revogado, o aviso volta.
const { makeTmpDbPath, openRaw } = require('./helpers/tmpDb');
const { path: DB_PATH, cleanup } = makeTmpDbPath();
process.env.DB_PATH = DB_PATH;
require('./setup');

const { test, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');
const { installFakeAxios } = require('./helpers/fakeAxios');
const { avancarRelogioAte } = require('./helpers/fakeTimers');

const FIXED_NOW = new Date('2026-06-01T00:00:00.000Z').getTime();
const DONO = 'Dono@Exemplo.invalid'; // caixa mista de propósito: a comparação é sem caixa
const AUTOR = 'autor@exemplo.invalid';
const ORG = 501;

const MOLDE = require('./fixtures/synthetic/deals-page.json').find(
  (d) => d.id === 101,
); // updatedAt 2026-04-01: parado sob o relógio fixo

let dealsServidos = [];
function servir(id, extra = {}) {
  dealsServidos = [
    {
      ...MOLDE,
      id,
      title: `Negócio ${id}`,
      owner: { id: 31, name: 'Ana Vendas' },
      author: { id: 41, name: 'Bia Autora' },
      organization: { id: ORG, name: 'Empresa Silenciável' },
      ...extra,
    },
  ];
}

installFakeAxios((url) => {
  if (url === '/deals') {
    return {
      data: { data: dealsServidos, meta: { totalCount: dealsServidos.length } },
    };
  }
  if (url.startsWith('/organizations/')) {
    return { data: { data: { category: { name: 'Lead' } } } };
  }
  if (url === '/users') {
    return {
      data: {
        data: [
          { id: 31, name: 'Ana Vendas', contact: { email: DONO } },
          { id: 41, name: 'Bia Autora', contact: { email: AUTOR } },
        ],
      },
    };
  }
  return { data: { data: [] } };
});

let envios = {};
let htmlPorDestinatario = {};
mock.method(nodemailer, 'createTransport', () => ({
  verify: async () => true,
  sendMail: async (o) => {
    envios[o.to] = (envios[o.to] || 0) + 1;
    htmlPorDestinatario[o.to] = o.html;
    return {};
  },
}));

const db = require('../src/db');
const {
  codigoSilenciar,
  lerPedido,
  linkSilenciar,
  destinatariosEfetivos,
} = require('../src/silenciar');
const { runCheck, runCheckOnly } = require('../src/scheduler');

db.setConfig('notifications_enabled', 'true');
db.setConfig('notify_author', 'true');
db.setConfig('smtp_user', 'agendor@exemplo.invalid');
db.setConfig('smtp_host', 'smtp.exemplo.invalid');

const bruto = openRaw(DB_PATH);
// Data do pedido escolhida pelo teste: SQLite grava o relógio real, e o caso "atualizado depois
// do pedido" precisa de um pedido ANTERIOR ao updatedAt da fixture.
function silenciar(email, criadoEm) {
  const r = db.criarSilenciamento({ email, orgId: ORG, orgNome: 'Empresa' });
  if (criadoEm) {
    bruto
      .prepare('UPDATE silenciamentos SET criado_em = ? WHERE id = ?')
      .run(criadoEm, r.id);
  }
  return r;
}

after(() => {
  mock.restoreAll();
  bruto.close();
  db.closeDb();
  cleanup();
  mock.timers.reset();
});

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIXED_NOW });
  envios = {};
  htmlPorDestinatario = {};
  bruto.prepare('DELETE FROM silenciamentos').run();
});

// ── 1. Código ─────────────────────────────────────────────────────

test('código: vale para o mesmo destinatário (sem caixa) e a mesma organização', () => {
  const assunto = `Silenciar avisos: X [${codigoSilenciar(DONO, ORG)}]`;
  assert.deepEqual(lerPedido({ assunto, remetente: 'dono@exemplo.INVALID' }), {
    orgId: ORG,
  });
});

test('código: recusado para outro remetente, outra organização ou assinatura alterada', () => {
  const codigo = codigoSilenciar(DONO, ORG);
  assert.equal(lerPedido({ assunto: `[${codigo}]`, remetente: AUTOR }), null);
  const outraOrg = codigo.replace(`S${ORG}-`, `S${ORG + 1}-`);
  assert.equal(lerPedido({ assunto: `[${outraOrg}]`, remetente: DONO }), null);
  const adulterado = `${codigo.slice(0, -1)}${codigo.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(
    lerPedido({ assunto: `[${adulterado}]`, remetente: DONO }),
    null,
  );
  assert.equal(lerPedido({ assunto: 'sem código', remetente: DONO }), null);
  assert.equal(lerPedido({ assunto: `[${codigo}]`, remetente: null }), null);
});

test('link: mailto para a caixa do remetente, com o código no assunto', () => {
  const link = linkSilenciar({
    email: DONO,
    orgId: ORG,
    orgNome: 'Hydra & Cia',
  });
  assert.ok(link.startsWith('mailto:agendor@exemplo.invalid?subject='));
  const assunto = decodeURIComponent(link.split('subject=')[1].split('&')[0]);
  assert.equal(
    assunto,
    `Silenciar avisos: Hydra & Cia [${codigoSilenciar(DONO, ORG)}]`,
  );
  assert.equal(linkSilenciar({ email: DONO, orgId: null }), null);
  assert.equal(linkSilenciar({ email: null, orgId: ORG }), null);
});

// ── 2. Regra ──────────────────────────────────────────────────────

const negocio = (updatedAt) => ({
  id: 1,
  organizationId: ORG,
  updatedAt,
});

test('regra: cala só quem pediu, só negócio não atualizado depois do pedido', () => {
  silenciar(DONO, '2026-05-01T00:00:00.000Z');
  const parado = destinatariosEfetivos({
    deal: negocio('2026-04-01T00:00:00.000Z'),
    ownerEmail: DONO,
    authorEmail: AUTOR,
  });
  assert.equal(parado.ownerEmail, null);
  assert.equal(parado.authorEmail, AUTOR, 'o autor não pediu nada');
  assert.deepEqual(parado.silenciados, [DONO]);

  const atualizadoDepois = destinatariosEfetivos({
    deal: negocio('2026-05-10T00:00:00.000Z'),
    ownerEmail: DONO,
    authorEmail: null,
  });
  assert.equal(
    atualizadoDepois.ownerEmail,
    DONO,
    'atualizou depois do pedido: o aviso volta',
  );
});

test('regra: outra organização, negócio sem empresa ou pedido revogado não calam', () => {
  const r = silenciar(DONO, '2026-05-01T00:00:00.000Z');
  const velho = '2026-04-01T00:00:00.000Z';
  assert.equal(
    destinatariosEfetivos({
      deal: { id: 1, organizationId: ORG + 1, updatedAt: velho },
      ownerEmail: DONO,
    }).ownerEmail,
    DONO,
  );
  assert.equal(
    destinatariosEfetivos({
      deal: { id: 1, organizationId: null, updatedAt: velho },
      ownerEmail: DONO,
    }).ownerEmail,
    DONO,
  );
  assert.equal(db.revogarSilenciamento(r.id, 'admin'), true);
  assert.equal(db.revogarSilenciamento(r.id, 'admin'), false, 'já revogado');
  assert.equal(
    destinatariosEfetivos({ deal: negocio(velho), ownerEmail: DONO })
      .ownerEmail,
    DONO,
  );
});

test('pedido repetido não duplica a linha', () => {
  const a = db.criarSilenciamento({ email: DONO, orgId: ORG, orgNome: 'E' });
  const b = db.criarSilenciamento({
    email: 'dono@exemplo.invalid',
    orgId: ORG,
  });
  assert.equal(a.novo, true);
  assert.equal(b.novo, false);
  assert.equal(a.id, b.id);
});

// ── 3. Rodada ─────────────────────────────────────────────────────

test('rodada: sem silêncio, dono e autor recebem — e o aviso traz o link de silenciar', async () => {
  servir(9001);
  const prevista = (await avancarRelogioAte(runCheckOnly())).find(
    (d) => d.id === 9001,
  );
  assert.equal(prevista.seraNotificado, true);
  await avancarRelogioAte(runCheck());
  assert.equal(envios[DONO], 1);
  assert.equal(envios[AUTOR], 1);
  assert.ok(
    htmlPorDestinatario[DONO].includes(
      'Não quero mais receber avisos de Empresa Silenciável',
    ),
  );
  assert.ok(
    htmlPorDestinatario[DONO].includes('mailto:agendor@exemplo.invalid'),
  );
});

test('rodada: dono silenciou — só o autor recebe, e a prévia concorda', async () => {
  servir(9002);
  silenciar(DONO, '2026-05-01T00:00:00.000Z');
  const prevista = (await avancarRelogioAte(runCheckOnly())).find(
    (d) => d.id === 9002,
  );
  assert.equal(prevista.seraNotificado, true, 'o autor ainda recebe');
  assert.deepEqual(prevista.silenciadoPor, [DONO]);
  await avancarRelogioAte(runCheck());
  assert.equal(envios[DONO] || 0, 0);
  assert.equal(envios[AUTOR], 1);
});

test('rodada: todos silenciaram — negócio fora do envio, com motivo, e a prévia concorda', async () => {
  servir(9003);
  silenciar(DONO, '2026-05-01T00:00:00.000Z');
  silenciar(AUTOR, '2026-05-01T00:00:00.000Z');
  const prevista = (await avancarRelogioAte(runCheckOnly())).find(
    (d) => d.id === 9003,
  );
  assert.equal(prevista.seraNotificado, false);
  const r = await avancarRelogioAte(runCheck());
  assert.deepEqual(envios, {});
  assert.equal(r.skippedSilenciado, 1);
  const item = r.deals.find((d) => d.id === 9003);
  assert.equal(item.skipped, true);
  assert.match(item.skipReason, /silenciou/);
  const { logs } = db.getNotificationLogs({ limit: 100 });
  assert.equal(
    logs.some((l) => l.deal_id === 9003),
    false,
    'supressão não grava no notification_log',
  );
});

test('rodada: negócio atualizado depois do pedido volta a avisar', async () => {
  servir(9004);
  // Pedido de março; o negócio foi atualizado em abril (fixture) e parou de novo.
  silenciar(DONO, '2026-03-01T00:00:00.000Z');
  silenciar(AUTOR, '2026-03-01T00:00:00.000Z');
  await avancarRelogioAte(runCheck());
  assert.equal(envios[DONO], 1);
  assert.equal(envios[AUTOR], 1);
});

// ── 4. Card de teste do painel ────────────────────────────────────

test('card de teste: com organizationId traz o link de silenciar; sem ele, não', async () => {
  const { testCardHandler } = require('../src/routes/notifications');
  const res = { status: () => res, json: () => res };
  await testCardHandler(
    { body: { email: 'teste@exemplo.invalid', organizationId: '999999999' } },
    res,
  );
  const comLink = htmlPorDestinatario['teste@exemplo.invalid'];
  assert.ok(comLink.includes('Não quero mais receber avisos de'));
  assert.ok(
    comLink.includes(
      encodeURIComponent(
        `[${codigoSilenciar('teste@exemplo.invalid', 999999999)}]`,
      ),
    ),
  );

  await testCardHandler({ body: { email: 'outro@exemplo.invalid' } }, res);
  assert.ok(
    !htmlPorDestinatario['outro@exemplo.invalid'].includes(
      'Não quero mais receber',
    ),
  );
});
