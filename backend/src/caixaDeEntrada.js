// Leitura da caixa do remetente dos avisos, para aplicar os pedidos de silenciar (silenciar.js).
//
// A cada INTERVALO_MS o servidor abre a INBOX por IMAP, com a MESMA conta do SMTP, e olha só as
// mensagens NÃO LIDAS cujo assunto traz um código de silenciar (`[S<org>-<assinatura>]`). Todo o
// resto da caixa é de pessoas — respostas, devoluções, avisos do provedor — e não é tocado: nem
// lido, nem marcado. A mensagem com código é marcada como lida depois de tratada, valendo ou não,
// para não ser reprocessada a cada volta; a recusa fica no log com o motivo.
//
// Roda SÓ em produção (index.js). Em desenvolvimento o `.env` local tem a senha da mesma caixa, e
// um backend de teste aplicaria — e responderia — pedidos reais de colegas.
const { ImapFlow } = require('imapflow');
const { getConfig, criarSilenciamento } = require('./db');
const { lerPedido } = require('./silenciar');
const { sendConfirmacaoSilenciamento } = require('./emailer');
const logger = require('./logger');

const INTERVALO_MS = 5 * 60 * 1000;
const TEM_CODIGO = /\[S\d+-/;

function clientePadrao(opcoes) {
  return new ImapFlow(opcoes);
}

// O nome da empresa vem do próprio assunto que o aviso montou ("Silenciar avisos: <empresa> [...]").
// Ele só é usado para exibir — a decisão é pelo id assinado no código.
function nomeDaEmpresa(assunto) {
  const m = /Silenciar avisos:\s*(.*?)\s*\[S\d+-/.exec(assunto || '');
  return m ? m[1].slice(0, 200) : null;
}

// Uma volta completa. `criarCliente` existe para os testes trocarem a borda IMAP.
async function processarCaixa({ criarCliente = clientePadrao } = {}) {
  const usuario = getConfig('smtp_user');
  const senha = (process.env.SMTP_PASS || '').trim();
  const host = getConfig('smtp_host');
  const resumo = { aplicados: 0, recusados: 0 };
  if (!usuario || !senha || !host) return resumo;

  const cliente = criarCliente({
    host,
    port: 993,
    secure: true,
    auth: { user: usuario, pass: senha },
    logger: false,
  });
  await cliente.connect();
  try {
    const trava = await cliente.getMailboxLock('INBOX');
    try {
      const uids =
        (await cliente.search({ seen: false, subject: '[S' }, { uid: true })) ||
        [];
      for (const uid of uids) {
        const msg = await cliente.fetchOne(
          uid,
          { envelope: true },
          { uid: true },
        );
        const assunto = msg?.envelope?.subject || '';
        if (!TEM_CODIGO.test(assunto)) continue; // não é pedido nosso: não toca
        const remetente = msg.envelope.from?.[0]?.address || null;
        const pedido = lerPedido({ assunto, remetente });
        if (pedido) {
          const orgNome = nomeDaEmpresa(assunto);
          const registro = criarSilenciamento({
            email: remetente,
            orgId: pedido.orgId,
            orgNome,
          });
          resumo.aplicados++;
          logger.info(
            `[Silenciar] ${remetente} silenciou a organização ${pedido.orgId} (${orgNome || 'sem nome'})${registro.novo ? '' : ' — já estava silenciada'}.`,
          );
          if (registro.novo) {
            try {
              await sendConfirmacaoSilenciamento({ to: remetente, orgNome });
            } catch (err) {
              logger.warn(
                `[Silenciar] Silenciamento aplicado, mas a confirmação para ${remetente} falhou: ${err.message}`,
              );
            }
          }
        } else {
          resumo.recusados++;
          logger.warn(
            `[Silenciar] Pedido recusado (uid ${uid}): código inválido ou remetente diferente do destinatário do aviso (${remetente || 'sem remetente'}).`,
          );
        }
        await cliente.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      }
    } finally {
      trava.release();
    }
  } finally {
    await cliente.logout().catch(() => {});
  }
  return resumo;
}

let timer = null;
let emAndamento = false;

// Uma volta por vez: se a anterior ainda estiver rodando (IMAP lento), esta é pulada.
async function voltaSegura() {
  if (emAndamento) return;
  emAndamento = true;
  try {
    await processarCaixa();
  } catch (err) {
    // Só a mensagem: o erro do IMAP pode carregar a configuração de conexão.
    logger.warn(
      `[Silenciar] Leitura da caixa de entrada falhou: ${err.message}`,
    );
  } finally {
    emAndamento = false;
  }
}

function iniciarCaixaDeEntrada() {
  if (timer) return;
  timer = setInterval(voltaSegura, INTERVALO_MS);
  timer.unref?.();
  logger.info(
    `[Silenciar] Leitura da caixa de entrada ligada (a cada ${INTERVALO_MS / 60000} min).`,
  );
}

function pararCaixaDeEntrada() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { processarCaixa, iniciarCaixaDeEntrada, pararCaixaDeEntrada };
