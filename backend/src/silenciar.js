// Silenciar os avisos de uma empresa (nov/2026).
//
// Quem recebe o aviso diário pode pedir para não receber mais os avisos dos negócios parados de
// uma EMPRESA. O pedido não pode ser um link para este servidor: ele só é alcançável pela VPN da
// Cadmus, e quem abre o e-mail no celular cairia num link que não abre — o mesmo defeito que o
// botão "Abrir no Agendor" tinha. Por isso o pedido é uma RESPOSTA DE E-MAIL: o aviso traz um link
// `mailto:` com um código no assunto, e caixaDeEntrada.js lê a caixa do remetente e aplica.
//
// O CÓDIGO é uma assinatura HMAC de (e-mail do destinatário, id da organização). Ele liga as duas
// pontas, e as duas são conferidas na chegada: a resposta precisa vir DO MESMO endereço para o
// qual o aviso foi enviado, com um código que só esse aviso continha. Forjar o remetente sem o
// código não serve, e o código vazado não serve para outra empresa nem para outra pessoa.
// A chave é DERIVADA do JWT_SECRET (nunca o próprio segredo) — trocar o segredo invalida os
// códigos de e-mails antigos, e o efeito disso é só o pedido ser recusado com aviso no log.
//
// A REGRA: um negócio da empresa silenciada deixa de avisar aquela pessoa enquanto não for
// atualizado DEPOIS do pedido. Atualizou e voltou a parar, o aviso volta — decisão do dono do
// projeto, para que um negócio esquecido não suma do radar para sempre. Negócios criados depois
// do pedido nascem com atualização posterior a ele e, portanto, avisam normalmente.
// O silêncio vale só para o e-mail diário da pessoa: o painel e o resumo do admin continuam
// mostrando tudo.
const crypto = require('node:crypto');
const { JWT_SECRET } = require('./secret');
const { getConfig, silenciamentoAtivo } = require('./db');
const logger = require('./logger');

const CHAVE = crypto
  .createHmac('sha256', JWT_SECRET)
  .update('agendor:silenciar:v1')
  .digest();

// 22 caracteres base64url = 132 bits da assinatura: curto para caber no assunto, longo demais
// para adivinhar.
const TAMANHO_ASSINATURA = 22;
const PADRAO_CODIGO = /\[S(\d+)-([A-Za-z0-9_-]{22})\]/;

const normalizar = (email) =>
  String(email || '')
    .trim()
    .toLowerCase();

function assinatura(email, orgId) {
  return crypto
    .createHmac('sha256', CHAVE)
    .update(`${normalizar(email)}|${orgId}`)
    .digest('base64url')
    .slice(0, TAMANHO_ASSINATURA);
}

function codigoSilenciar(email, orgId) {
  return `S${orgId}-${assinatura(email, orgId)}`;
}

// Lê o código de um assunto e confere contra o remetente. Devolve { orgId } se valer, ou null.
// A comparação é de tempo constante: a assinatura é um segredo derivado.
function lerPedido({ assunto, remetente }) {
  const m = PADRAO_CODIGO.exec(String(assunto || ''));
  if (!m || !remetente) return null;
  const orgId = Number(m[1]);
  if (!Number.isSafeInteger(orgId) || orgId <= 0) return null;
  const esperado = Buffer.from(assinatura(remetente, orgId));
  const recebido = Buffer.from(m[2]);
  if (
    esperado.length !== recebido.length ||
    !crypto.timingSafeEqual(esperado, recebido)
  ) {
    return null;
  }
  return { orgId };
}

// O link `mailto:` do aviso. Sem caixa configurada, sem empresa ou sem destinatário, não há o que
// silenciar e o e-mail sai sem o link.
function linkSilenciar({ email, orgId, orgNome }) {
  const caixa = getConfig('smtp_user');
  if (!caixa || !orgId || !email) return null;
  const assunto = `Silenciar avisos: ${orgNome || 'empresa'} [${codigoSilenciar(email, orgId)}]`;
  const corpo =
    'Envie este e-mail sem alterar o assunto. Você deixa de receber os avisos dos negócios ' +
    'parados desta empresa; se um deles for atualizado e voltar a parar, o aviso volta.';
  return `mailto:${caixa}?subject=${encodeURIComponent(assunto)}&body=${encodeURIComponent(corpo)}`;
}

function estaSilenciado(email, deal) {
  if (!email || !deal.organizationId) return false;
  const pedido = silenciamentoAtivo(email, deal.organizationId);
  if (!pedido) return false;
  return new Date(deal.updatedAt) < new Date(pedido.criado_em);
}

// Os destinatários do aviso diário depois do silêncio. É o ÚNICO ponto que aplica a regra, e é
// chamado tanto pela rodada real (runCheck) quanto pela simulação (runCheckOnly): o número que o
// painel promete tem de ser o que a rodada entrega.
// Falha de banco aqui é lida como "não silenciado" — mesma direção da dedup do dia (C10): um
// aviso a mais incomoda, um aviso a menos esconde negócio parado.
function destinatariosEfetivos({ deal, ownerEmail, authorEmail }) {
  const silenciados = [];
  const filtrar = (email) => {
    if (!email) return null;
    try {
      if (estaSilenciado(email, deal)) {
        silenciados.push(email);
        return null;
      }
    } catch (err) {
      logger.warn(
        `[Silenciar] Falha ao consultar silenciamento do negócio ${deal.id}: ${err.message}`,
      );
    }
    return email;
  };
  return {
    ownerEmail: filtrar(ownerEmail),
    authorEmail: filtrar(authorEmail),
    silenciados,
  };
}

module.exports = {
  codigoSilenciar,
  lerPedido,
  linkSilenciar,
  destinatariosEfetivos,
};
