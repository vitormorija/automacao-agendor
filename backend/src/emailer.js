const nodemailer = require('nodemailer');
const { getConfig } = require('./db');
const { shouldNotifyOwner } = require('./agendor');
const logger = require('./logger');
const { linkSilenciar } = require('./silenciar');

// A senha SMTP é a ÚNICA credencial deste transporte que vem do ambiente, e não da
// tabela `config` — exceção deliberada ao padrão do projeto (D-01, CFG-01). Host,
// porta, usuário e remetente continuam no banco e editáveis pela UI, para que trocar
// de servidor de e-mail não exija redeploy. A senha sai de lá porque é o único valor
// aqui que é de fato um segredo, e o backup diário (deploy/backup.sh) copia o .db
// inteiro — ela acabaria em até 30 cópias em disco. A migração que zera o valor
// antigo mora em db.js, logo depois do seed dos defaults.
//
// Os três timeouts abaixo (D-02, REL-02) vivem AQUI, na fábrica, e não em cada
// chamada: `createTransporter()` é o único ponto por onde passam os 6 call-sites
// de envio do sistema (o retry, o alerta diário, os dois resumos semanais, o
// teste de SMTP da UI e o reset de senha) — repeti-los seriam 6 lugares para
// divergir. Sem eles valem os defaults do nodemailer: 2min de conexão, 30s de
// saudação e **10 minutos** de socket. É o socket de 10 minutos que permite uma
// única tentativa travada segurar a rodada inteira: com as 3 tentativas de
// `sendMailWithRetry` o pior caso por destinatário chega a ~30 minutos. Com 30s,
// esse pior caso cai para ~1min40s — e 30s continua generoso para um servidor
// SMTP saudável, que responde em menos de um segundo no caminho normal.
function createTransporter() {
  return nodemailer.createTransport({
    host: getConfig('smtp_host'),
    port: parseInt(getConfig('smtp_port')),
    secure: parseInt(getConfig('smtp_port')) === 465,
    auth: {
      user: getConfig('smtp_user'),
      pass: (process.env.SMTP_PASS || '').trim(),
    },
    connectionTimeout: 10000, // TCP estabelecido
    greetingTimeout: 10000, // banner 220 do servidor
    socketTimeout: 30000, // inatividade durante a sessão
  });
}

// ── Neutralização do conteúdo vindo do CRM ───────────────────────
//
// Todo texto interpolado nos templates abaixo — título do negócio, empresa, funil, etapa,
// nome do responsável — é digitado por pessoas no Agendor e chega aqui SEM passar por
// nenhuma validação nossa. Antes ia cru para dentro do HTML, o que permitia que um título
// de negócio contendo marcação alterasse a mensagem que a equipe recebe (um botão falso, um
// link para outro lugar). Quem edita o CRM não é necessariamente quem deveria poder
// escrever no corpo de um e-mail institucional.
//
// A neutralização é feita UMA VEZ, na entrada de cada função que monta HTML, e não em cada
// ponto de interpolação: são mais de vinte pontos, e o modo de falhar de escapar
// caso-a-caso é esquecer um — inclusive um acrescentado depois, por outra pessoa.
function escapeHtml(valor) {
  return String(valor)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Mesma regra de destino de isSafeRedirect, em routes/track.js: só o Agendor.
const LINK_PADRAO = 'https://web.agendor.com.br';

// `webUrl` é o único campo do CRM que vai para dentro de um href, e escapar não basta:
// `javascript:` continuaria sendo `javascript:` depois de escapado, e viraria execução ao
// clique dentro do cliente de e-mail. Aqui o valor é VALIDADO — protocolo e domínio — em vez
// de neutralizado. O construtor URL já normaliza aspas e sinais de menor/maior para
// percent-encoding, então o retorno é seguro dentro do atributo.
function linkSeguro(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return LINK_PADRAO;
    const host = u.hostname.toLowerCase();
    if (host !== 'agendor.com.br' && !host.endsWith('.agendor.com.br')) {
      return LINK_PADRAO;
    }
    return u.href;
  } catch (_) {
    return LINK_PADRAO;
  }
}

// Cópia do negócio pronta para ir ao template. Percorre TODAS as chaves em vez de uma lista
// de campos conhecidos: uma lista precisaria ser atualizada junto com o payload da Agendor,
// e o dia em que não fosse, o campo novo entraria cru sem ninguém notar.
function negocioSeguro(deal) {
  if (!deal || typeof deal !== 'object') return deal;
  const seguro = {};
  for (const [chave, valor] of Object.entries(deal)) {
    seguro[chave] = typeof valor === 'string' ? escapeHtml(valor) : valor;
  }
  seguro.webUrl = linkSeguro(deal.webUrl);
  return seguro;
}

// O assunto NÃO é HTML: escapá-lo faria a caixa de entrada exibir `&amp;` no lugar de `&`.
// O risco aqui é outro — quebra de linha vira injeção de cabeçalho SMTP — e some ao
// colapsar os controles em espaço. O corte de tamanho evita um assunto truncado pelo
// servidor no meio de um caractere multibyte.
function assuntoSeguro(texto) {
  // A substituicao abaixo mira caracteres de CONTROLE de proposito: e o \r\n dentro do
  // assunto que vira injecao de cabecalho SMTP. A regra do Biome existe para pegar quem
  // os coloca num padrao sem perceber — aqui a intencao e exatamente essa, e por isso a
  // supressao vem com motivo escrito em vez de a regra ser rebaixada no biome.json.
  return (
    String(texto ?? '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: alvo deliberado
      .replace(/[\u0000-\u001F\u007F]+/g, ' ')
      .trim()
      .slice(0, 200)
  );
}

// Mesma razão do rótulo do painel, e o mesmo defeito que ele tinha: a frase era digitada à
// mão e podia divergir do filtro. Aqui a divergência era pior — o painel é lido por quem
// configurou, enquanto ESTA frase vai para a caixa de entrada de toda a equipe comercial, e
// a partir de 2027 estaria simplesmente errada para todo mundo.
function rotuloDoCorteEmail() {
  const bruto = (getConfig('deals_since') || '').trim();
  if (!bruto) return 'monitorados';
  const d = new Date(`${bruto}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return 'monitorados';
  return `criados a partir de ${d.toLocaleDateString('pt-BR', { timeZone: 'UTC' })}`;
}

function urgencyColor(days) {
  if (days >= 45) return '#dc2626';
  if (days >= 30) return '#d97706';
  return '#ca8a04';
}

// ── Layout comum dos e-mails ─────────────────────────────────────
// Padrão minimalista (nov/2026), igual para os quatro e-mails do sistema: fundo branco,
// uma coluna estreita, texto corrido, um botão e uma linha de rodapé. Os e-mails antigos
// tinham cada um seu cabeçalho colorido, cartões de resumo, selos e dicas, e quem recebe
// aviso todo dia lia aquilo como ruído. As peças abaixo recebem SÓ conteúdo já escapado:
// quem neutraliza o dado do CRM continua sendo cada template (negocioSeguro/escapeHtml).

function layoutEmail(conteudo) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 16px;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">
        <tr><td style="font-size:15px;color:#374151;line-height:1.5;">
${conteudo}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function botaoEmail(href, rotulo) {
  return `<a href="${href}" style="display:inline-block;background:#1a56db;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:6px;font-size:14px;font-weight:700;">${rotulo}</a>`;
}

function rodapeEmail(texto) {
  return `<p style="margin:28px 0 0 0;font-size:12px;color:#9ca3af;line-height:1.5;">${texto}</p>`;
}

function plural(n, singular, varios) {
  return `${n} ${n === 1 ? singular : varios}`;
}

// Saudação pelo primeiro nome, a mesma nos quatro e-mails. `nome` já vem escapado.
function saudacao(nome) {
  return `<p style="margin:0 0 4px 0;">Olá, <strong>${(nome || 'Comercial').split(' ')[0]}</strong>.</p>`;
}

// Uma linha de negócio nas listas dos resumos semanais. A EMPRESA vem primeiro pelo mesmo
// motivo do assunto do aviso diário: é o que a pessoa reconhece. `d` já é a cópia segura.
function linhaNegocio(d) {
  const cor = urgencyColor(d.daysSinceUpdate);
  const titulo = d.organization
    ? `<span style="font-size:14px;color:#6b7280;"> · ${d.title}</span>`
    : '';
  const etapa = d.stage ? `${d.stage} · ` : '';
  return `
          <tr><td style="padding:8px 0 8px 12px;border-left:3px solid ${cor};">
            <a href="${d.webUrl}" style="font-size:15px;font-weight:700;color:#111827;text-decoration:none;">${d.organization || d.title}</a>${titulo}
            <div style="font-size:13px;color:#6b7280;margin-top:2px;">${etapa}<span style="color:${cor};font-weight:700;">${d.daysSinceUpdate} dias</span> parado · <a href="${d.webUrl}" style="color:#1a56db;text-decoration:none;">Abrir</a></div>
          </td></tr>
          <tr><td style="height:8px;font-size:0;line-height:0;">&nbsp;</td></tr>`;
}

function listaNegocios(deals) {
  const ordenados = [...deals].sort(
    (a, b) => b.daysSinceUpdate - a.daysSinceUpdate,
  );
  return `<table width="100%" cellpadding="0" cellspacing="0">${ordenados.map(linhaNegocio).join('')}
          </table>`;
}

function dealEmailHtml({ deal, ownerName, role, logId: _logId, destinatario }) {
  // O link de silenciar é montado com o nome CRU da empresa: ele vai codificado por
  // encodeURIComponent dentro do mailto, e o href inteiro passa por escapeHtml logo abaixo.
  const mailtoSilenciar = linkSilenciar({
    email: destinatario,
    orgId: deal?.organizationId,
    orgNome: deal?.organization,
  });
  // Ponto único de neutralização deste template. A partir daqui `deal` é a cópia segura:
  // qualquer campo novo que alguém interpole abaixo já nasce escapado.
  deal = negocioSeguro(deal);
  ownerName = escapeHtml(ownerName ?? '');
  // O botão aponta DIRETO para o card no Agendor (nov/2026). Antes ele passava por
  // `${BASE_URL}/api/track/click` para registrar o clique, mas o servidor só é alcançável
  // pela VPN da Cadmus: quem abria o e-mail fora dela (celular, casa) caía num link que não
  // abria — 1 clique registrado em 1.763 avisos. A rota /api/track continua no ar porque os
  // e-mails já enviados apontam para ela. `logId` segue na assinatura para os chamadores.
  const linkDoCard = deal.webUrl;
  const updatedDate = new Date(deal.updatedAt).toLocaleDateString('pt-BR');
  const color = urgencyColor(deal.daysSinceUpdate);
  const dias = `<strong style="color:${color};">${deal.daysSinceUpdate} dias</strong>`;

  // Layout minimalista (nov/2026): o comercial recebe estes avisos todo dia, e o formato
  // anterior — cabeçalho colorido, selo de tipo, seis campos, dica e rodapé longos — era
  // lido como ruído. Fica só o que decide a ação: qual empresa, qual negócio, desde quando,
  // e o botão. O aviso é sempre sobre o NEGÓCIO, nunca sobre a empresa: "Lead parado" fazia
  // quem recebia conferir a EMPRESA (outro dono, atualizações recentes) e concluir que o
  // aviso estava errado.
  const frase =
    role === 'author'
      ? `Um negócio que você criou está sem atualização há ${dias}.`
      : `Este negócio está sem atualização há ${dias}.`;

  // Responsável divergente (ver agendor.js, getStaleDeals): a empresa mudou de dono e o
  // negócio ficou no nome anterior. Diz o que fazer, porque é isso que encerra os avisos.
  const avisoDivergencia = deal.responsavelDivergente
    ? `
          <p style="margin:0 0 20px 0;padding:10px 12px;background:#fffbeb;border-radius:6px;font-size:13px;color:#92400e;line-height:1.5;">
            A empresa está com <strong>${deal.orgOwnerName}</strong>, mas o negócio continua no nome de <strong>${deal.ownerName || '—'}</strong>. Se ele deveria ter acompanhado a empresa, transfira-o; se a oportunidade acabou, encerre-o.
          </p>`
    : '';

  // Silenciar (silenciar.js): uma resposta de e-mail, e não um link para o servidor — ele só é
  // alcançável pela VPN. Só aparece quando há empresa: o silêncio é por empresa.
  const silenciar = mailtoSilenciar
    ? `
          <p style="margin:8px 0 0 0;font-size:12px;line-height:1.5;"><a href="${escapeHtml(mailtoSilenciar)}" style="color:#9ca3af;">Não quero mais receber avisos de ${deal.organization}</a></p>`
    : '';

  const empresa = deal.organization || deal.title;
  const subtitulo = deal.organization
    ? `<p style="margin:2px 0 0 0;font-size:14px;color:#6b7280;">${deal.title}</p>`
    : '';
  const etapa = deal.stage ? `${deal.stage} · ` : '';

  return layoutEmail(`
          ${saudacao(ownerName)}
          <p style="margin:0 0 20px 0;">${frase}</p>

          <div style="margin:0 0 20px 0;padding-left:12px;border-left:3px solid ${color};">
            <p style="margin:0;font-size:18px;font-weight:700;color:#111827;">${empresa}</p>
            ${subtitulo}
            <p style="margin:6px 0 0 0;font-size:13px;color:#6b7280;">${etapa}última atualização em ${updatedDate}</p>
          </div>
${avisoDivergencia}
          ${botaoEmail(linkDoCard, 'Abrir no Agendor')}

          ${rodapeEmail('Só contam atualizações feitas no card do negócio. Aviso automático, repetido a cada dia em que o negócio seguir parado.')}${silenciar}`);
}

// Envia um e-mail com retry automático em caso de falha de rede (ECONNRESET, Timeout)
//
// Por que o transporte volta junto do resultado (WR2-05): a recriação lá embaixo troca
// o PARÂMETRO desta função, não a variável do chamador. Sem devolvê-lo, o destinatário
// seguinte recomeça com a conexão que já se provou quebrada, paga outro ciclo de 3s+6s
// e tem chance maior de falhar — e o segundo destinatário é o elo frágil do fluxo: com
// a semântica de sucesso parcial (≥ 1 confirmação mantém a linha do notification_log em
// 'sent'), quem NÃO recebeu simplesmente some, porque a dedup bloqueia o negócio pelo
// dia inteiro e o único vestígio é a coluna `error` de uma linha 'sent'.
// Ele volta TAMBÉM no retorno de falha, de propósito: se a exaustão veio depois de uma
// ou duas recriações, o transporte mais novo ainda é a melhor aposta para o próximo
// destinatário — devolvê-lo só no sucesso deixaria justamente o pior caso sem conserto.
// Quem pina a contagem de conexões por rodada é emailer.transporteVivo.test.js; quem
// pina o shape do retorno por destinatário — o transporte NÃO pode entrar em `results`
// — é emailer.timeout.test.js. Nada mais aqui muda: 3 tentativas, esperas de 3s e 6s,
// a classificação de erro de rede e a exaustão que RESOLVE em vez de lançar são D-03.
async function sendMailWithRetry(transporter, mailOptions, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await transporter.sendMail(mailOptions);
      return { success: true, transporteEmUso: transporter };
    } catch (err) {
      // A conexão caiu ou expirou antes de o servidor chegar a responder.
      const erroDeRede =
        err.code === 'ECONNRESET' ||
        err.code === 'ETIMEDOUT' ||
        err.message?.toLowerCase().includes('timeout') ||
        err.message?.toLowerCase().includes('econnreset');

      // O servidor respondeu, e respondeu 4xx. No SMTP a classe 4 significa "temporário,
      // tente de novo" — é a própria borda PEDINDO retentativa, e era exatamente o caso
      // que esta função existia para cobrir e não cobria. Em 17/08/2026 a Locaweb devolveu
      // `451 4.3.0 queue file write error` no vigésimo e-mail de uma rodada de 40; como a
      // guarda só reconhecia falha de rede, desistiu na PRIMEIRA tentativa e a notificação
      // ficou para o dia seguinte.
      //
      // A classe 5 fica de fora de propósito: ela é recusa DEFINITIVA (caixa inexistente,
      // mensagem barrada por conteúdo). Retentar um 5xx repete o mesmo erro três vezes e
      // ainda atrasa todos os destinatários seguintes da rodada.
      const respostaTemporaria =
        err.responseCode >= 400 && err.responseCode < 500;

      if ((erroDeRede || respostaTemporaria) && attempt < retries) {
        const wait = attempt * 3000; // 3s, 6s entre tentativas
        console.warn(
          `[Emailer] Tentativa ${attempt} falhou (${err.message}). Aguardando ${wait / 1000}s antes de retentar...`,
        );
        await new Promise((r) => setTimeout(r, wait));
        // Cria novo transporter para limpar a conexão antiga
        transporter = createTransporter();
        continue;
      }
      return {
        success: false,
        error: err.message,
        transporteEmUso: transporter,
      };
    }
  }
}

async function sendStaleNotification({ deal, ownerEmail, authorEmail, logId }) {
  let transporter = createTransporter();
  const from = getConfig('smtp_from') || getConfig('smtp_user');
  // A EMPRESA abre o assunto: é o que a pessoa reconhece na caixa de entrada sem abrir o
  // e-mail (o título do negócio costuma ser o nome de um contato). Sem empresa, cai no título.
  const subject = assuntoSeguro(
    `${deal.organization || deal.title} · negócio parado há ${deal.daysSinceUpdate} dias`,
  );
  const results = [];

  // Por que este try existe (WR-01) — e por que ele NÃO engole a exceção:
  // `results` é uma variável local e se perde junto com a pilha quando algo lança
  // daqui. E lançar DEPOIS de um destinatário já ter recebido é um caminho real:
  // `sendMailWithRetry` (logo acima) recria o transporte dentro do seu próprio catch,
  // e essa recriação pode falhar com o banco VIVO — é o cenário A de
  // notificationStatus.partialFailure.test.js, e é ele que este canal cobre. Sem
  // levar o parcial junto, o catch do agendador não tem como saber que o dono já
  // recebeu: ele rebaixa a linha do notification_log para 'error',
  // `alreadyNotifiedToday` volta a devolver false e a rodada de amanhã reenvia
  // para quem já recebeu.
  //
  // O que este canal NÃO resolve (WR2-02): `createTransporter` e `dealEmailHtml`
  // também fazem leituras síncronas em SQLite (`getConfig`), então a exceção pode
  // nascer de uma conexão indisponível. Aí o agendador tentaria gravar o desfecho
  // pela MESMA conexão e a gravação falharia junto — o parcial não teria como
  // ajudar. Esse caso tem outro desfecho, do lado do agendador: ele captura a falha
  // do registro, a linha permanece 'pending' e a rodada seguinte retenta, conforme
  // notificationStatus.registroResiliente.test.js.
  // O erro continua sendo RELANÇADO, sem alteração de mensagem nem de tipo: D-03
  // (registrar e seguir) e o cenário Q1-2 de notificationStatus.test.js — em que a
  // exceção vem da fábrica inicial, ANTES de qualquer envio, e cujo desfecho
  // correto continua sendo 'error' — dependem disso.
  //
  // O que a anexação abaixo NÃO garante (WR2-04): ela pode falhar EM SILÊNCIO. Se o
  // erro for congelado (Object.freeze, ou um erro singleton de biblioteca), módulos
  // CommonJS rodam em sloppy mode e a atribuição simplesmente não acontece — sem
  // TypeError e sem log; e um `throw` de primitivo nem chega a entrar na guarda de
  // tipo. Nos dois casos o parcial não viaja, e num erro congelado um valor
  // pré-existente com esse nome, de qualquer tipo, sobrevive intacto até o
  // consumidor. E "de qualquer tipo" inclui um ARRAY de elementos não-objeto, e
  // não só um escalar: por isso o agendador valida as DUAS camadas — o CONTÊINER
  // (tem de ser array) e o ELEMENTO (tem de ser objeto, com `success` booleano
  // verdadeiro) —, lendo a ausência e as duas formas de corrupção como "nada
  // confirmado", com desfecho fail-safe: a linha vai para 'error', não deduplica,
  // e a rodada de amanhã retenta. É reenvio no pior caso contra silêncio
  // permanente, e o milestone escolhe o reenvio. A validação por elemento não
  // descarta o array inteiro: um sucesso genuíno ao lado de um elemento
  // corrompido continua contando como confirmação, senão a linha deixaria de
  // deduplicar e o reenvio deixaria de ser "no pior caso". Quem pina isso é
  // notificationStatus.canalParcial.test.js — cenários E, F e G.
  try {
    // Email para o dono do card
    if (ownerEmail) {
      // A desestruturação com rest é o que separa o transporte do resultado: `results`
      // continua com as MESMAS chaves de antes ({to, success} no sucesso, {to, success,
      // error} na falha). Espalhar o retorno inteiro faria o transporte vazar para o
      // array que viaja em `err.resultadosParciais` até o agendador e é agregado na
      // coluna `error` do notification_log.
      const { transporteEmUso, ...resultado } = await sendMailWithRetry(
        transporter,
        {
          from,
          to: ownerEmail,
          subject,
          html: dealEmailHtml({
            deal,
            ownerName: deal.ownerName,
            role: 'owner',
            logId,
            destinatario: ownerEmail,
          }),
        },
      );
      if (transporteEmUso) transporter = transporteEmUso;
      results.push({ to: ownerEmail, ...resultado });
    }

    // Email para o criador (se diferente do dono)
    if (authorEmail && authorEmail !== ownerEmail) {
      // Aqui está o ganho de WR2-05: se o envio acima só funcionou depois de recriar a
      // conexão, `transporter` já é a conexão NOVA — este envio não recomeça pela que
      // já se provou quebrada. Mesma separação do transporte do resultado no push.
      const { transporteEmUso, ...resultado } = await sendMailWithRetry(
        transporter,
        {
          from,
          to: authorEmail,
          subject,
          html: dealEmailHtml({
            deal,
            ownerName: deal.authorName,
            role: 'author',
            logId,
            destinatario: authorEmail,
          }),
        },
      );
      if (transporteEmUso) transporter = transporteEmUso;
      results.push({ to: authorEmail, ...resultado });
    }
  } catch (err) {
    if (err && typeof err === 'object') err.resultadosParciais = results;
    throw err;
  }

  return results;
}

function buildOwnerBlocks(deals) {
  // Antes do agrupamento, e não depois: a chave do agrupamento É o nome do responsável, e
  // ela vai para dentro de <strong> logo abaixo.
  deals = deals.map(negocioSeguro);
  const byOwner = {};
  for (const d of deals) {
    const name = d.ownerName || 'Sem responsável';
    if (!byOwner[name]) byOwner[name] = [];
    byOwner[name].push(d);
  }
  return Object.entries(byOwner)
    .sort((a, b) => b[1].length - a[1].length)
    .map(
      ([owner, ownerDeals]) => `
          <p style="margin:24px 0 8px 0;font-size:14px;"><strong>${owner}</strong> <span style="color:#6b7280;">· ${ownerDeals.length}</span></p>
          ${listaNegocios(ownerDeals)}`,
    )
    .join('');
}

// Lead/Negócio deixou de dividir o resumo em duas seções (nov/2026): o aviso é sempre sobre o
// negócio, e a divisão por categoria da empresa só dobrava o tamanho do e-mail.
function weeklySummaryHtml({ deals, weekLabel }) {
  const total = deals.length;
  const avgDays = total
    ? Math.round(deals.reduce((s, d) => s + d.daysSinceUpdate, 0) / total)
    : 0;
  const maxDays = total ? Math.max(...deals.map((d) => d.daysSinceUpdate)) : 0;

  return layoutEmail(`
          <p style="margin:0 0 4px 0;color:#6b7280;font-size:13px;">Resumo semanal · ${weekLabel}</p>
          <p style="margin:0;"><strong>${plural(total, 'negócio parado', 'negócios parados')}</strong> · média de ${avgDays} dias · máximo de ${maxDays} dias.</p>
          ${buildOwnerBlocks(deals)}
          ${rodapeEmail(`Enviado toda sexta-feira. Inclui negócios ${rotuloDoCorteEmail()} sem atualização há mais de ${getConfig('stale_days') || 15} dias.`)}`);
}

async function sendWeeklySummary({ deals, adminEmails }) {
  if (!adminEmails.length || !deals.length) return [];
  const transporter = createTransporter();
  const from = getConfig('smtp_from') || getConfig('smtp_user');
  const now = new Date();
  const weekLabel = `Semana de ${now.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })}`;
  const subject = `Resumo semanal · ${plural(deals.length, 'negócio parado', 'negócios parados')}`;
  const html = weeklySummaryHtml({ deals, weekLabel });
  const results = [];

  for (const adminMail of adminEmails) {
    if (!adminMail) continue;
    try {
      await transporter.sendMail({ from, to: adminMail, subject, html });
      results.push({ to: adminMail, success: true });
    } catch (err) {
      results.push({ to: adminMail, success: false, error: err.message });
    }
  }
  return results;
}

async function verifySmtp() {
  const transporter = createTransporter();
  return transporter.verify();
}

async function sendResetPasswordEmail({ to, resetUrl }) {
  const transporter = createTransporter();
  const from = getConfig('smtp_from') || getConfig('smtp_user');

  const html = layoutEmail(`
          <p style="margin:0 0 20px 0;">Recebemos um pedido para redefinir a sua senha na Automação Agendor.</p>
          ${botaoEmail(resetUrl, 'Redefinir senha')}
          ${rodapeEmail('O link vale por 1 hora. Se não foi você quem pediu, ignore este e-mail: a sua senha continua a mesma.')}`);

  await transporter.sendMail({
    from,
    to,
    subject: 'Redefinição de senha · Automação Agendor',
    html,
  });
}

// Resposta ao pedido de silenciar (caixaDeEntrada.js). Confirma o que foi feito e como desfazer,
// para que ninguém fique sem aviso sem saber por quê.
async function sendConfirmacaoSilenciamento({ to, orgNome }) {
  const transporter = createTransporter();
  const from = getConfig('smtp_from') || getConfig('smtp_user');
  const empresa = escapeHtml(orgNome || 'esta empresa');
  const html = layoutEmail(`
          <p style="margin:0 0 12px 0;">Pronto: você não vai mais receber os avisos dos negócios parados de <strong>${empresa}</strong>.</p>
          <p style="margin:0;">Se um desses negócios for atualizado e voltar a ficar parado, o aviso volta. Para receber de novo antes disso, peça a um administrador da Automação Agendor.</p>
          ${rodapeEmail('Resposta automática ao seu pedido de silenciar.')}`);
  await transporter.sendMail({
    from,
    to,
    subject: assuntoSeguro(`Avisos silenciados · ${orgNome || 'empresa'}`),
    html,
  });
}

// ─── Relatório semanal personalizado por comercial ───────────────

function ownerWeeklyHtml({ ownerName, deals, weekLabel, staleDays }) {
  deals = deals.map(negocioSeguro);
  ownerName = escapeHtml(ownerName ?? '');
  const total = deals.length;

  const corpo =
    total === 0
      ? '<p style="margin:0;">Você não tem nenhum negócio parado no momento.</p>'
      : `<p style="margin:0 0 20px 0;">Você tem <strong>${plural(total, 'negócio', 'negócios')}</strong> sem atualização há mais de ${staleDays} dias:</p>
          ${listaNegocios(deals)}`;

  return layoutEmail(`
          <p style="margin:0 0 12px 0;color:#6b7280;font-size:13px;">Resumo semanal · ${weekLabel}</p>
          ${saudacao(ownerName)}
          ${corpo}
          ${rodapeEmail('Só contam atualizações feitas no card do negócio. Enviado toda sexta-feira, com os negócios sob sua responsabilidade.')}`);
}

async function sendOwnerWeeklySummary({ deals, users }) {
  // Filtra funis sem notificação ao responsável (ex.: Beefor) — os cards ainda
  // aparecem no relatório admin, mas não no e-mail individual do comercial.
  //
  // O MESMO princípio vale para o card de categoria INDECIDÍVEL (CR3-01): quando a
  // categoria da organização não pôde ser consultada nem depois do retry da borda, o
  // negócio continua no painel e no consolidado do admin — que é a superfície de
  // OBSERVAÇÃO — mas sai do e-mail individual do comercial. Não saber a categoria é
  // indistinguível de "pode ser uma categoria excluída", e notificar em cima dessa
  // dúvida é o fail-open que o 04-19 e o 04-20 fecharam. Esta função é o SEGUNDO (e
  // último) produtor de e-mail dirigido ao responsável; o outro é `runCheck`, no
  // scheduler. Os dois leem a mesma lista de `getStaleDeals`, então fechar só um
  // deixaria o mesmo card voltar pela sexta-feira. Oráculo:
  // `emailer.resumoIndecidivel.test.js`.
  //
  // Os dois filtros são passos SEPARADOS de propósito: `skippedByFunnel` continua
  // significando exatamente o que o nome diz, e cada supressão tem contagem própria.
  const doFunilNotificavel = deals.filter(shouldNotifyOwner);
  const skippedByFunnel = deals.length - doFunilNotificavel.length;
  if (skippedByFunnel > 0) {
    console.log(
      `[Emailer] Relatório semanal: ${skippedByFunnel} card(s) ignorado(s) por funil sem notificação ao responsável`,
    );
  }
  const notifiable = doFunilNotificavel.filter((d) => !d.categoriaIndecidivel);
  const ignoradosPorCategoriaNaoConsultada =
    doFunilNotificavel.length - notifiable.length;
  if (ignoradosPorCategoriaNaoConsultada > 0) {
    logger.warn(
      `[Emailer] Relatório semanal: ${ignoradosPorCategoriaNaoConsultada} card(s) fora do relatório individual porque a categoria da organização não pôde ser consultada`,
    );
  }
  if (!notifiable.length) return [];

  const transporter = createTransporter();
  const from = getConfig('smtp_from') || getConfig('smtp_user');
  const staleDays = parseInt(getConfig('stale_days')) || 15;
  const now = new Date();
  const weekLabel = `Semana de ${now.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })}`;
  const results = [];

  // Agrupa deals por dono
  //
  // WR4-07 — O RÓTULO DO GRUPO RESOLVE PELA MELHOR FONTE, e não pelo negócio apenas.
  // `getStaleDeals` produz `ownerName` NULO quando o payload da borda traz o responsável
  // sem nome, e esse nulo chegava aqui intacto e seguia direto para o template.
  // O custo não era um e-mail perdido: o corpo do relatório é montado DENTRO do laço de
  // destinatários abaixo e ANTES do `try/catch` que envolve o envio, então a exceção
  // escapava desta função, subia até o `catch` de `runWeeklySummary` (scheduler) e
  // encerrava o resumo semanal de TODOS os comerciais — inclusive os que já teriam
  // recebido —, deixando como único vestígio uma linha genérica de log.
  // O encadeamento prefere o nome do CADASTRO ao rótulo neutro porque o dicionário de
  // `getUsers` tem o nome do responsável mesmo quando o negócio não tem: usar a melhor
  // fonte disponível é o conserto de verdade; só evitar a exceção seria trocar um erro
  // por uma saudação genérica. A assimetria que denunciava o descuido está medida — a
  // rota de teste do relatório individual (`POST /test-owner-summary`) já guardava este
  // mesmo campo por conta própria, e o caminho de produção não guardava nada.
  // A guarda gêmea em `ownerWeeklyHtml` é DEFESA EM PROFUNDIDADE e NÃO tem caso dedicado
  // (D-WR4-07-c): com esta guarda aplicada o rótulo nunca chega nulo lá pelo caminho de
  // produção, o outro chamador já guarda o campo, e pinar a do template exigiria um seam
  // novo num módulo que não exporta a função. Mesmo precedente e mesma forma de
  // declaração de D-WR3-03-b (04-24). Oráculo: `emailer.resumoIndecidivel.test.js`,
  // cenários 5 a 7 — e o (6) é o que mede o custo AGREGADO.
  const byOwner = {};
  for (const d of notifiable) {
    const owner = users[d.ownerId];
    if (!owner?.email) continue;
    if (!byOwner[owner.email])
      byOwner[owner.email] = {
        name: d.ownerName || users[d.ownerId]?.name || 'Comercial',
        deals: [],
      };
    byOwner[owner.email].deals.push(d);
  }

  for (const [email, { name, deals: ownerDeals }] of Object.entries(byOwner)) {
    const subject = `${plural(ownerDeals.length, 'negócio parado', 'negócios parados')} · resumo semanal`;
    const html = ownerWeeklyHtml({
      ownerName: name,
      deals: ownerDeals,
      weekLabel,
      staleDays,
    });
    try {
      await transporter.sendMail({ from, to: email, subject, html });
      console.log(
        `[Emailer] Relatório semanal enviado para ${name} <${email}> — ${ownerDeals.length} card(s)`,
      );
      results.push({
        to: email,
        name,
        count: ownerDeals.length,
        success: true,
      });
    } catch (err) {
      console.error(`[Emailer] Erro ao enviar para ${email}:`, err.message);
      results.push({ to: email, name, success: false, error: err.message });
    }
  }

  return results;
}

module.exports = {
  sendConfirmacaoSilenciamento,
  sendStaleNotification,
  sendWeeklySummary,
  sendOwnerWeeklySummary,
  verifySmtp,
  sendResetPasswordEmail,
};

// ── Seams de teste (helpers internos, não fazem parte da API pública) ──
// Expostos para que o teste de neutralização meça o HTML GERADO, e não a existência das
// funções: montar o template é o que prova que o campo do CRM saiu escapado. As três
// funções de template não têm efeito nenhum — não abrem SMTP, não leem rede — então podem
// ser chamadas diretamente.
module.exports._interno = {
  escapeHtml,
  linkSeguro,
  negocioSeguro,
  assuntoSeguro,
  dealEmailHtml,
  buildOwnerBlocks,
  ownerWeeklyHtml,
};
