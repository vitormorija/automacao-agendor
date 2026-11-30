const cron = require('node-cron');
const {
  getConfig,
  logNotification,
  updateNotificationStatus,
  alreadyNotifiedToday,
  saveWeeklySnapshot,
} = require('./db');
const {
  getStaleDeals,
  getUsers,
  getDealsWithFutureTasks,
  shouldNotifyOwner,
} = require('./agendor');
const {
  sendStaleNotification,
  sendWeeklySummary,
  sendOwnerWeeklySummary,
} = require('./emailer');
const logger = require('./logger');
const { destinatariosEfetivos } = require('./silenciar');

// ── Ritmo de envio ────────────────────────────────────────────────
// Pausa entre dois envios consecutivos da mesma rodada.
//
// Existe por causa de 17/08/2026: 40 e-mails saíram em 67 segundos e o servidor recusou o
// vigésimo com `451 4.3.0 queue file write error`. O limite que estourou NÃO é o de volume
// — a Locaweb permite 100 mensagens por hora por caixa, e a rodada nem chega perto — mas o
// de CONEXÕES: `sendStaleNotification` cria um transporte próprio por notificação, então
// foram ~40 conexões em pouco mais de um minuto. Contra limite de conexão a defesa é
// espaçar, não enviar menos.
//
// O default de 3s leva uma rodada de 40 de ~1min para ~2min, o que é irrelevante num
// disparo agendado para as 8h, e derruba a taxa para 20 conexões por minuto. Fica em
// variável de ambiente porque o número certo é do PROVEDOR e não do código: trocando de
// SMTP, ajusta-se sem alterar código nem abrir PR. Zero desliga a pausa — é o que
// test/setup.js define, para a suíte não pagar 3s por negócio.
const INTERVALO_ENVIO_MS =
  Number.parseInt(process.env.EMAIL_INTERVALO_MS, 10) || 3000;

function pausaEntreEnvios() {
  if (!(INTERVALO_ENVIO_MS > 0)) return Promise.resolve();
  return new Promise((resolver) => setTimeout(resolver, INTERVALO_ENVIO_MS));
}

let currentTask = null;
let weeklyTask = null;
let lastRunResult = null;
let isRunning = false;

async function runCheck() {
  // Guard de concorrência: uma segunda chamada é RECUSADA enquanto outra rodada está em voo.
  //
  // POR QUE A RECUSA TEM CHAVE PRÓPRIA (CR5-01). O nome `skipped` designava DUAS coisas
  // incompatíveis no MESMO payload: este booleano de recusa e o CONTADOR homônimo do literal
  // `results` logo abaixo, que QUATRO causas incrementam (dedup do dia, categoria indecidível,
  // funil e "sem destinatário"). Como `POST /api/notifications/run` devolve este objeto INTEIRO,
  // sem projeção, o consumidor do disparo manual — `sendNow`, em
  // frontend/src/components/Dashboard.jsx — ramificava por ele e lia uma rodada que CONCLUIU com
  // UM único negócio pulado como se fosse uma recusa: exibia o erro com o motivo `undefined`, ou
  // seja, um toast vermelho SEM TEXTO. A desambiguação é feita aqui, no PRODUTOR, e não lá: os
  // dois significados chegam ao consumidor como o mesmo campo truthy, então qualquer conserto do
  // lado da UI seria adivinhação de tipo.
  //
  // O contrato ANTIGO fica de pé por compatibilidade com consumidores não medidos do payload — a
  // chave nova é ADITIVA, não substituta. O caso (6) de scheduler.resilience.test.js pina as
  // duas ao mesmo tempo, justamente para que ninguém remova a antiga a título de "limpar" o
  // contrato.
  //
  // E `execucaoIgnorada` NÃO nasce no literal de `results`: isso é decisão, não esquecimento.
  // Uma rodada que CONCLUI não deve carregar o campo, nem "padronizado" com valor falso; quem o
  // colocar lá com valor verdadeiro, ou como contador, fica vermelho no cenário K de
  // scheduler.categoriaIndecidivel.test.js, que assere a AUSÊNCIA da chave numa rodada concluída
  // com negócios pulados.
  //
  // A ameaça que isto mitiga, por extenso: um vermelho sem texto depois de um envio
  // bem-sucedido leva o operador a concluir que perdeu envios, disparar a rodada de novo e gerar
  // DUPLICATAS — a mesma ameaça que o comentário do alarme de FORMA, depois do laço, já nomeia.
  if (isRunning)
    return {
      skipped: true,
      execucaoIgnorada: true,
      reason: 'Verificação já em andamento',
    };
  isRunning = true;

  const startTime = new Date();
  const results = {
    checked: 0,
    stale: 0,
    notified: 0,
    skipped: 0,
    // Quantos negócios a GUARDA de categoria suprimiu. Nasce no literal, e não sob demanda,
    // porque nenhum consumidor deve ter de distinguir `undefined` de zero (CR4-01).
    //
    // ELE NÃO É MAIS O NUMERADOR DO ALARME, e a separação é o conserto de WR5-01: ele incrementa
    // DENTRO da guarda de categoria, que é a SEGUNDA do laço, então qualquer `continue` anterior
    // — a dedup do dia, à frente dele — o impede de alcançar o denominador. A pergunta que ele
    // responde continua sendo legítima e por isso ele FICA: "quantos a guarda tirou do envio".
    // Só não é a mesma pergunta do alarme. O cenário L de scheduler.categoriaIndecidivel.test.js
    // mede os dois contadores valendo números DIFERENTES na MESMA rodada, e é essa diferença que
    // documenta a separação melhor do que qualquer comentário.
    skippedCategoriaIndecidivel: 0,
    // Negócios que ficaram fora porque TODOS os destinatários silenciaram a empresa (silenciar.js).
    skippedSilenciado: 0,
    // O NUMERADOR do alarme de supressão total: quantos negócios da rodada vieram da borda
    // marcados com a categoria indecidível. Nasce no literal pela mesma razão dos irmãos.
    //
    // O nome não começa com `skipped` DE PROPÓSITO, como o do contador de funil abaixo: ele não
    // conta supressão, conta a MARCA que a borda pôs no negócio — a supressão é consequência, e
    // quem a mede é o contador acima. Incrementa no TOPO do laço: ver o comentário do incremento,
    // e o bloco do alarme depois do laço.
    categoriaIndecidivelNaRodada: 0,
    // Mesma razão do contador acima para nascer no literal: o campo existe SEMPRE no payload da
    // rodada, e nenhum consumidor precisa distinguir `undefined` de zero (in3-08, MODO 1).
    // O nome NÃO começa com `skipped` DE PROPÓSITO: nada foi suprimido aqui — estes negócios
    // FORAM notificados. Ele conta em quantos a regra de funil não pôde nem ser avaliada, que é
    // uma pergunta sobre a FORMA do payload da borda, não sobre quem recebeu e-mail.
    funilNaoAvaliado: 0,
    errors: [],
    deals: [],
  };

  try {
    const staleDays = parseInt(getConfig('stale_days')) || 15;
    const adminEmails = (getConfig('admin_email') || '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
    const notifyAuthor = getConfig('notify_author') !== 'false';
    const notificationsEnabled = getConfig('notifications_enabled') === 'true';

    logger.info(
      `[Scheduler] Iniciando verificação — threshold: ${staleDays} dias`,
    );

    const [staleDeals, users, futureTasks] = await Promise.all([
      getStaleDeals(staleDays),
      getUsers(),
      getDealsWithFutureTasks(),
    ]);

    // Remove deals que têm tarefa futura agendada (não precisam de notificação agora)
    const dealsToNotify = staleDeals.filter((d) => !futureTasks.has(d.id));
    const skippedFutureTasks = staleDeals.length - dealsToNotify.length;
    if (skippedFutureTasks > 0) {
      logger.info(
        `[Scheduler] ${skippedFutureTasks} deal(s) ignorado(s) por terem tarefa futura agendada`,
      );
    }

    results.stale = dealsToNotify.length;
    results.skippedFutureTasks = skippedFutureTasks;

    for (const deal of dealsToNotify) {
      results.checked++;

      // Contagem de forma do payload (in3-08, MODO 1). A POSIÇÃO é decisão, não acaso: ela fica no
      // TOPO do laço, antes de qualquer guarda — um contador que só incrementa depois de outra
      // guarda ter feito `continue` não consegue alcançar o denominador `results.stale` numa
      // rodada MISTA, e o alarme falha ABERTO. Aqui numerador e denominador percorrem exatamente
      // o mesmo conjunto de negócios.
      // A regra vale agora nos DOIS contadores agregados: o de categoria indecidível ficou 60
      // linhas abaixo, dentro da guarda que ele contava, e isso reabriu CR4-01 pelo caminho da
      // dedup do dia (WR5-01). O incremento logo abaixo é a aplicação desta mesma regra lá.
      // Este `if` NÃO faz `continue`, não escreve `skipped` e não decide destinatário nenhum:
      // funil ausente continua NOTIFICANDO (fail-open deliberado), e o negócio segue o fluxo
      // normal logo abaixo. Oráculo: cenários I e J de scheduler.categoriaIndecidivel.test.js.
      if (deal.funilAusente) results.funilNaoAvaliado++;

      // O NUMERADOR do alarme de supressão total por categoria (WR5-01), no TOPO do laço pela
      // mesma razão do contador acima, e é essa posição o conserto inteiro.
      //
      // O QUE ESTAVA ERRADO: o contador que o alarme comparava com `results.stale` incrementava
      // DENTRO da guarda de categoria, a SEGUNDA do laço. A guarda de dedup do dia vem ANTES e
      // faz `continue`, então todo negócio já notificado hoje subtraía do numerador sem subtrair
      // do denominador, e a condição de supressão TOTAL ficava INALCANÇÁVEL. A sonda do revisor
      // mediu o desfecho: apagão total da borda de organizações, três negócios parados, ZERO
      // e-mails, campo de erro vazio e array de erros vazio — a rodada indistinguível de um dia
      // calmo, que é literalmente o enunciado de CR4-01, reaberto por um caminho que nenhum plano
      // nomeou. O caso não exige dado faltando no CRM: basta o operador disparar o envio manual
      // depois do cron das 8h.
      //
      // A marca é lida da lista enriquecida que getStaleDeals devolve, e portanto não depende de
      // guarda nenhuma deste laço — numerador e denominador percorrem `dealsToNotify` inteiro.
      //
      // Este `if` NÃO faz `continue`, NÃO escreve `dealResult.skipped`, NÃO toca `results.skipped`
      // e NÃO decide destinatário nenhum: quem tira o negócio indecidível do envio continua sendo
      // a guarda mais abaixo, byte a byte. Oráculo: cenários L e M.
      if (deal.categoriaIndecidivel) results.categoriaIndecidivelNaRodada++;

      const owner = users[deal.ownerId];
      const ownerEmail = owner?.email || null;
      const author = users[deal.authorId];
      const authorEmail = notifyAuthor ? author?.email || null : null;

      const dealResult = {
        id: deal.id,
        title: deal.title,
        ownerName: deal.ownerName,
        ownerEmail,
        authorName: deal.authorName,
        authorEmail,
        daysSinceUpdate: deal.daysSinceUpdate,
        notified: false,
        skipped: false,
      };

      // Não notificar duas vezes no mesmo dia.
      //
      // A leitura vive num try/catch próprio (WR3-02) porque ela é a PRIMEIRA operação de
      // banco do laço e usa a MESMA conexão SQLite que o 04-15 protegeu na gravação do
      // desfecho — o argumento daquele plano valia aqui desde o início, e só a gravação
      // recebeu a guarda. Sem ela, uma falha aqui sobe direto ao catch externo, aborta o
      // `for` e deixa TODOS os negócios restantes sem processar: silêncio total num dia de
      // notificar, e não apenas um negócio perdido.
      //
      // A variável nasce `false` de propósito: não saber se já notificamos é lido como
      // "não deduplica", e a escolha entre reenviar e silenciar é decisão do usuário
      // (checkpoint C10 — duplicata incomoda e é aceitável; deixar alguém sem notificação
      // não é). Registre-se que C10 NÃO cobria este caso: lá o custo era uma linha
      // 'pending' retentável amanhã, aqui era a rodada inteira. Só a MENSAGEM do erro vai
      // ao log (CR-02 do 04-09: um erro de borda carrega config.headers com o
      // AGENDOR_TOKEN). Oráculo: notificationStatus.registroResiliente.test.js, cenário E.
      let jaNotificadoHoje = false;
      try {
        jaNotificadoHoje = alreadyNotifiedToday(deal.id);
      } catch (erroDeDedup) {
        logger.error(
          '[Scheduler] Falha ao consultar a dedup do dia:',
          erroDeDedup.message,
        );
      }
      if (jaNotificadoHoje) {
        dealResult.skipped = true;
        results.skipped++;
        results.deals.push(dealResult);
        continue;
      }

      // Categoria da organização INDECIDÍVEL (CR3-01). A exclusão por categoria é o único
      // filtro de elegibilidade que depende de uma segunda chamada HTTP; quando ela falha
      // mesmo depois do retry da borda, "não sei a categoria" é indistinguível de "pode ser
      // uma categoria excluída", e notificar seria a direção INSEGURA — a mesma regra que a
      // Decisão Q2 (REL-06) já aplicou às tarefas futuras. A decisão do usuário (2026-08-05)
      // tem duas metades e as duas valem aqui: o negócio fica FORA do envio E permanece no
      // painel e nos relatórios, porque getStaleDeals continua devolvendo-o; e a rodada NÃO é
      // abortada — uma organização inatingível não pode custar as notificações de todos os
      // outros negócios do dia (rota explicitamente rejeitada). Nenhuma linha entra no
      // notification_log, porque não houve evento de envio, e o aviso nomeando a organização
      // já sai em getStaleDeals. Oráculo: scheduler.categoriaIndecidivel.test.js.
      if (deal.categoriaIndecidivel) {
        dealResult.skipped = true;
        dealResult.skipReason =
          'categoria da organização não pôde ser consultada — negócio não notificado';
        results.skipped++;
        results.skippedCategoriaIndecidivel++;
        results.deals.push(dealResult);
        continue;
      }

      // Funis sem notificação ao responsável (ex.: Beefor — produto de outra equipe do grupo).
      // O card continua visível no dashboard e relatório admin, só não dispara email pro dono.
      if (!shouldNotifyOwner(deal)) {
        dealResult.skipped = true;
        dealResult.skipReason = `funil ${deal.funnel} não notifica responsável`;
        results.skipped++;
        results.deals.push(dealResult);
        continue;
      }

      // Silêncio pedido por quem recebe (silenciar.js): a ÚLTIMA guarda, porque é a única que
      // depende do destinatário e não do negócio. Ela age por destinatário — o dono pode ter
      // silenciado e o autor não. Só quando ninguém sobra o negócio sai do envio, com motivo
      // próprio; nenhuma linha entra no notification_log, como nas outras supressões.
      const efetivos = destinatariosEfetivos({ deal, ownerEmail, authorEmail });
      if (
        efetivos.silenciados.length > 0 &&
        !efetivos.ownerEmail &&
        !efetivos.authorEmail
      ) {
        dealResult.skipped = true;
        dealResult.skipReason =
          'destinatário silenciou os avisos desta empresa';
        results.skipped++;
        results.skippedSilenciado++;
        results.deals.push(dealResult);
        continue;
      }

      const hasRecipient = efetivos.ownerEmail || efetivos.authorEmail;
      if (notificationsEnabled && hasRecipient) {
        // Registro do envio em DUAS etapas (REL-05, Decisão Q1). O insert continua
        // vindo ANTES do envio porque o log_id é o que identifica o clique no link
        // de tracking — mas ele não pode mais nascer 'sent', senão uma falha deixa
        // a linha mentindo e, como alreadyNotifiedToday (em db.js) filtra
        // status = 'sent', o deal nunca seria retentado.
        //
        // Por que o status inicial é 'pending': se o processo morrer no meio do
        // envio, a linha fica 'pending' — que nenhum leitor conta como enviado, e
        // portanto a rodada de amanhã retenta. É o fail-safe correto. Manter
        // 'sent' e só corrigir na falha reabriria essa janela.
        //
        // Por que ≥ 1 sucesso confirma 'sent': houve envio real, e a dedup precisa
        // proteger quem já recebeu de um segundo e-mail amanhã. O erro do
        // destinatário que falhou é preservado na coluna `error`. D-03 (registrar
        // e seguir para o próximo destinatário) fica intocado.
        //
        // A MESMA razão vale no caminho de EXCEÇÃO (WR-01), e é por isso que
        // sendStaleNotification anexa ao erro o resultado por destinatário que já
        // tinha coletado: ela pode lançar DEPOIS de um envio confirmado (o retry
        // de sendMailWithRetry, em emailer.js, recria o transporte dentro do próprio
        // catch, e essa
        // recriação lê o SQLite). Rebaixar a linha para 'error' sem olhar o parcial
        // reabre a duplicata — a linha deixa de deduplicar e a rodada de amanhã
        // reenvia para quem já recebeu.
        //
        // Por que results.notified++ mora DENTRO do ramo 'sent' (WR-04), NOS DOIS
        // CAMINHOS: esse contador é o número que o logger.info('[Scheduler]
        // Concluído: …') do fim desta função e a UI exibem como "notificações
        // enviadas". Incrementá-lo numa falha total faria o log dizer que tudo saiu
        // justamente no dia em que o SMTP estivesse fora (super-contagem); deixar de
        // incrementá-lo no caminho de EXCEÇÃO que grava 'sent' faz o log dizer que
        // nada saiu num dia em que houve envio real (sub-contagem, WR2-01). Status
        // gravado e contador são um único ponto de verdade: quem grava 'sent'
        // incrementa, e é por isso que a decisão do status é um if/else nos dois
        // ramos, e não um ternário dentro da chamada — o incremento precisa ter
        // lugar físico ao lado do status.
        let logId = null;
        let houveEnvioConfirmado = false;
        try {
          const logEntry = logNotification({
            deal_id: deal.id,
            deal_title: deal.title,
            owner_name: deal.ownerName,
            owner_email: efetivos.ownerEmail,
            admin_email: adminEmails.join(', '),
            days_stale: deal.daysSinceUpdate,
            status: 'pending',
            error: null,
            deal_updated_at: deal.updatedAt,
            deal_type: deal.dealType,
            web_url: deal.webUrl,
          });
          logId = logEntry.lastInsertRowid;

          const emailResults = await sendStaleNotification({
            deal,
            ownerEmail: efetivos.ownerEmail,
            authorEmail: efetivos.authorEmail,
            logId,
          });
          const allOk = emailResults.every((r) => r.success);
          houveEnvioConfirmado = emailResults.some((r) => r.success);
          const errors = emailResults
            .filter((r) => !r.success)
            .map((r) => r.error);

          if (houveEnvioConfirmado) {
            updateNotificationStatus(
              logId,
              'sent',
              errors.length ? errors.join('; ') : null,
            );
            results.notified++;
          } else {
            updateNotificationStatus(logId, 'error', errors.join('; '));
          }

          dealResult.notified = allOk;
          if (!allOk) results.errors.push(...errors);
        } catch (err) {
          results.errors.push(err.message);
          // Atualiza a linha já inserida em vez de criar uma segunda. Se a exceção
          // ocorreu antes do insert, não há nada a atualizar.
          if (logId !== null) {
            // O que já foi confirmado antes da exceção chega aqui anexado ao erro.
            //
            // Por que a leitura é VALIDADA EM DUAS CAMADAS (WR2-04 + WR3-03): este
            // canal é uma propriedade improvisada num objeto de erro que pode ter
            // nascido em qualquer biblioteca da pilha SMTP, e nada garante nem o
            // tipo do CONTÊINER nem o tipo dos ELEMENTOS. A primeira camada recusa
            // o valor que não é array; a segunda recusa o elemento que não é objeto
            // e o elemento cujo `success` não é booleano verdadeiro. As duas são
            // complementares, não alternativas: validar só o contêiner deixava um
            // array de elementos não-objeto passar, e a desreferência lançava DENTRO
            // deste catch — exceção que sobe para o catch externo de runCheck,
            // aborta o `for` dos deals e deixa os negócios restantes da rodada sem
            // processar. Ausência, contêiner corrompido e elemento corrompido são
            // lidos do mesmo jeito: "nada confirmado", com desfecho fail-safe —
            // linha 'error', que não deduplica e portanto é retentável amanhã (o
            // trade-off aprovado no checkpoint C10).
            //
            // E a frase em sentido OPOSTO, que é a outra metade do contrato: um
            // elemento corrompido AO LADO de um sucesso genuíno NÃO pode custar a
            // confirmação. Descartar o array inteiro ao primeiro elemento inválido
            // rebaixaria para 'error' uma linha cujo e-mail saiu de verdade; 'error'
            // não deduplica; e a rodada de amanhã reenviaria para quem já recebeu —
            // exatamente o desfecho que WR-01 (04-10) existe para impedir. Por isso
            // a validação é por elemento e a decisão continua sendo "existe ao menos
            // um confirmado?".
            //
            // A comparação com o booleano é ESTRITA de propósito: o produtor grava
            // `success` como booleano, então nenhum resultado legítimo se perde, e um
            // elemento com valor truthy de outro tipo é lido como não confirmado —
            // o mesmo fail-safe já escolhido para o contêiner corrompido.
            //
            // O encadeamento opcional sobre o erro é defensivo e NÃO protege contra
            // `throw null`: results.errors.push(err.message), primeira instrução
            // deste catch, já teria estourado antes. Lacuna conhecida e declarada,
            // fora desta rodada. Quem pina este comportamento é
            // notificationStatus.canalParcial.test.js — cenário E (contêiner de tipo
            // errado), F (elemento não-objeto) e G (elemento corrompido ao lado de um
            // sucesso genuíno).
            const parciais = Array.isArray(err?.resultadosParciais)
              ? err.resultadosParciais
              : [];
            if (parciais.some((r) => r && r.success === true)) {
              houveEnvioConfirmado = true;
            }

            // Por que a gravação tem try/catch PRÓPRIO (WR2-02): a conexão SQLite pode
            // estar indisponível — é justamente uma das origens possíveis da exceção que
            // trouxe o fluxo até aqui — e updateNotificationStatus usa a MESMA conexão.
            // Sem esta guarda a falha da GRAVAÇÃO escapa para o catch externo de
            // runCheck, aborta o `for` dos deals e deixa os negócios restantes da rodada
            // sem processar: silêncio total num dia de notificar. Registrar e seguir é a
            // escolha — a linha fica 'pending', não deduplica, e a rodada de amanhã
            // retenta. É reenvio no pior caso contra silêncio permanente, e o milestone
            // escolhe o reenvio (trade-off aprovado no checkpoint C10). Só a MENSAGEM do
            // erro vai ao logger, nunca o objeto: um erro de borda carrega
            // config.headers com o AGENDOR_TOKEN (CR-02 do 04-09). Quem pina este
            // comportamento é notificationStatus.registroResiliente.test.js.
            //
            // O status gravado continua sendo decidido por houveEnvioConfirmado, com o
            // mesmo significado do ramo de retorno: houve envio real -> 'sent', e a dedup
            // protege quem já recebeu.
            try {
              if (houveEnvioConfirmado) {
                updateNotificationStatus(logId, 'sent', err.message);
              } else {
                updateNotificationStatus(logId, 'error', err.message);
              }
            } catch (erroDeRegistro) {
              // Encadeamento opcional na leitura da mensagem: defesa em profundidade
              // dentro do bloco que existe justamente para ser inquebrável. Não há
              // caso dedicado, e isso é declarado (D-WR3-03-b) — pinar esta linha
              // exigiria mockar a gravação no arquivo do canal parcial, que
              // deliberadamente não a mocka; é esse isolamento que mantém os dois
              // consertos revertíveis de forma independente.
              logger.error(
                '[Scheduler] Falha ao registrar o desfecho do envio:',
                erroDeRegistro?.message,
              );
            }

            // O contador segue o status TAMBÉM aqui (WR2-01): houve envio real, e é este
            // número que o logger.info de conclusão e a UI exibem como "notificações
            // enviadas". Já dealResult.notified permanece false DE PROPÓSITO — ele
            // responde a outra pergunta ("todos os destinatários confirmaram?"), e no
            // sucesso parcial a resposta é não. Quem pina essa relação é o cenário A de
            // notificationStatus.partialFailure.test.js.
            //
            // Por que o incremento ficou FORA do try acima, num `if` próprio (WR2-02):
            // ele acompanha a DECISÃO de status, não o sucesso da gravação. Junto da
            // chamada, uma falha só de gravação faria a rodada reportar zero num dia em
            // que o e-mail saiu de verdade — a sub-contagem que WR2-01 acabou de fechar.
            // O preço é testar houveEnvioConfirmado em duas construções seguidas; quem as
            // fizer divergir deixa vermelhos os cenários A e B de
            // notificationStatus.partialFailure.test.js.
            if (houveEnvioConfirmado) results.notified++;
          }
        }

        // A pausa fica AQUI, e não no topo do laço, de propósito: só paga o intervalo quem
        // realmente tentou enviar. Negócio deduplicado, sem responsável ou com notificação
        // desligada não abre conexão nenhuma, e fazê-lo esperar transformaria uma rodada de
        // 300 negócios com 5 notificações em vinte minutos de nada.
        await pausaEntreEnvios();
      } else {
        // Quarto e último ramo de skip — era o único sem motivo escrito nenhum (D-CR4-01-f).
        // Um negócio suprimido sem justificativa é exatamente o que CR4-01 descreve numa escala
        // menor: o resultado registra que alguém não foi notificado e não diz por quê. Não ganha
        // contador nem alarme — não é falha de dependência externa, é configuração ou dado ausente.
        dealResult.skipped = true;
        dealResult.skipReason = notificationsEnabled
          ? 'nenhum destinatário com e-mail cadastrado'
          : 'notificações desativadas na configuração';
        results.skipped++;
      }

      results.deals.push(dealResult);
    }

    // Alarme de FORMA do payload: a regra de funil não pôde ser avaliada em NENHUM negócio da
    // rodada (in3-08, MODO 1). Como o bloco irmão logo abaixo, este é ADITIVO e mora DEPOIS do
    // laço: não condiciona nenhum `continue`, nenhuma guarda e nenhuma decisão de notificar ou
    // pular, e portanto NÃO decide quem recebe e-mail — nenhuma escolha de limiar, alta ou baixa,
    // pode fazer isso aqui. O que ele toca é exclusivamente o sinal AGREGADO da rodada.
    //
    // A AFIRMAÇÃO DA MENSAGEM É ESTREITA DE PROPÓSITO, e a redação larga é PROIBIDA: nunca
    // escrever que ninguém ficou sem notificação. O contador incrementa no TOPO do laço, antes das
    // guardas de dedup e de categoria, então a condição total pode valer numa rodada COMPOSTA em
    // que alguns desses mesmos negócios foram pulados por OUTRA causa — e ali a frase larga seria
    // factualmente falsa, minando justamente a ameaça que esta mensagem existe para mitigar (um
    // operador que conclua ter perdido envios dispara a rodada de novo e gera duplicatas). O que o
    // contador garante é só isto: a regra de funil não tirou ninguém do envio. Os cenários I e J do
    // oráculo isolam a causa e portanto NÃO exercitam a rodada composta — a defesa aqui é a
    // redação, não um caso de teste, e é por isso que ela não deve ser "melhorada" depois.
    //
    // Por que vem ANTES do bloco de categoria indecidível: quando as duas condições totais valem
    // na mesma rodada, o campo escalar de erro fica com a mensagem MAIS GRAVE (a de lá, em que
    // ninguém foi notificado), porque quem escreve depois vence; e as DUAS mensagens ficam no
    // array de erros, que é o único bloco que o Dashboard de fato renderiza. Ordem de escrita é
    // precedência do campo escalar — decisão, não acaso.
    //
    // E o par que impede este alarme de virar ruído diário são os cenários I e J: J tem construção
    // idêntica à de I e muda EXCLUSIVAMENTE o nome do funil, então uma implementação que ligasse o
    // alarme por QUANTIDADE — `notified === 0`, `skipped === stale` ou sempre — fica vermelha lá.
    // Só inteiros e texto fixo entram na mensagem (CR-02 do 04-09).
    if (results.stale > 0 && results.funilNaoAvaliado === results.stale) {
      const avisoDeForma =
        `Nenhum dos ${results.stale} negócio(s) parado(s) do dia trouxe funil: a regra de ` +
        'supressão por funil não pôde ser avaliada em nenhum deles, e a forma do payload da ' +
        'Agendor pode ter mudado. A rodada CONCLUIU e a supressão por funil não impediu ' +
        'nenhuma notificação — este é um alarme de FORMA, não de supressão.';
      results.error = avisoDeForma;
      results.errors.push(avisoDeForma);
      logger.error(`[Scheduler] ${avisoDeForma}`);
    }

    // Alarme de supressão TOTAL por categoria indecidível (CR4-01). Este bloco é ADITIVO e mora
    // DEPOIS do laço: ele não condiciona nenhum `continue`, nenhuma guarda e nenhuma decisão de
    // notificar ou pular, e portanto NÃO decide quem recebe e-mail. Quem mexer aqui não deve
    // acreditar no contrário — nenhuma escolha de limiar, alta ou baixa, pode mudar isso; o que
    // este bloco toca é exclusivamente o sinal AGREGADO da rodada.
    // Por que o limiar é "todos os negócios" e não uma proporção: o que ele preserva é o
    // contrato agregado-observável de CR3-01, pinado nos cenários A e B do oráculo, que asserem
    // campo de erro vazio com UM de dois suprimidos; um limiar proporcional abaixo de 100% faria
    // a rodada se ANUNCIAR como falha num cenário que aquele contrato fixou como normal.
    // Por que as DUAS superfícies: o campo de erro é o que a decisão do usuário nomeia, e o
    // array de erros é o único que a UI de fato renderiza. Preencher só o campo nomeado deixaria
    // o alarme tão invisível quanto o defeito que ele conserta.
    // Preencher o campo de erro numa rodada que CONCLUIU é deliberado, e a mensagem diz isso por
    // extenso. E o alarme discrimina a CAUSA, não a quantidade: uma supressão total por OUTRA
    // causa continua silenciosa, e o guarda-corpo disso é o cenário E do oráculo. Só inteiros e
    // texto fixo entram na mensagem — nenhum objeto de erro (CR-02 do 04-09).
    //
    // O NUMERADOR É O CONTADOR DO TOPO DO LAÇO, e não o da guarda (WR5-01). O alarme comparava
    // `results.skippedCategoriaIndecidivel` — que incrementa DENTRO da segunda guarda — com o
    // denominador, então QUALQUER `continue` anterior o desarmava, e o mais banal deles é a dedup
    // do dia. A regra já estava escrita no comentário do contador de forma do funil, no topo deste
    // mesmo laço, e simplesmente não fora aplicada aqui, onde nasceu. O contador da guarda FICA,
    // respondendo a outra pergunta — quantos ela suprimiu —, e o cenário L mede os dois valendo
    // números DIFERENTES na mesma rodada.
    //
    // A AFIRMAÇÃO DA MENSAGEM É ESTREITA DE PROPÓSITO, e a redação larga é PROIBIDA: nunca
    // escrever que ninguém foi notificado NO DIA. Com o numerador no topo do laço a condição
    // passa a valer também numa rodada COMPOSTA, em que algum dos negócios contados já havia
    // recebido HOJE pela rodada do cron — e ali a afirmação sobre o dia inteiro seria
    // factualmente FALSA. Uma mitigação que mente em parte dos casos é pior que nenhuma: o
    // operador que conclui ter perdido envios dispara a rodada de novo e gera DUPLICATAS
    // (T-04-35-05). É a mesma disciplina de redação já adotada para o alarme de FORMA acima; a
    // diferença é que aqui ela está pinada por asserção, no cenário L, e não só por este
    // comentário — que evita, de propósito, reproduzir a frase larga que condena.
    //
    // E o par que impede o alarme de virar ruído diário são os cenários L e M: M tem construção
    // idêntica à de L e muda EXCLUSIVAMENTE a saúde da borda, então uma implementação que ligasse
    // o alarme por QUANTIDADE — `notified === 0`, `skipped > 0`, ou sempre — fica vermelha lá.
    //
    // O QUE ESTE BLOCO AINDA NÃO COBRE, e é residual conhecido: um negócio SEM organização nunca
    // é consultado (o conjunto de organizações é montado descartando valores falsos) e portanto
    // nunca recebe a marca de indecidível — nesse caminho o numerador continua sem alcançar o
    // denominador. Dono: o todo `cr4-01b`, que permanece aberto e foi reescrito pelo mecanismo.
    if (
      results.stale > 0 &&
      results.categoriaIndecidivelNaRodada === results.stale
    ) {
      const mensagem =
        `Em nenhum dos ${results.stale} negócio(s) parado(s) desta rodada a categoria da ` +
        'organização pôde ser consultada, e nenhum e-mail saiu nesta rodada. A borda de ' +
        'organizações da Agendor pode estar indisponível. A rodada CONCLUIU — este é um alarme ' +
        'de supressão total, não uma interrupção. Alguns destes negócios podem ter sido pulados ' +
        'também por outra guarda (a dedup do dia), portanto isto NÃO afirma que ninguém foi ' +
        'notificado hoje.';
      results.error = mensagem;
      results.errors.push(mensagem);
      logger.error(`[Scheduler] ${mensagem}`);
    }

    results.duration = Date.now() - startTime;
    results.ranAt = startTime.toISOString();
    logger.info(
      `[Scheduler] Concluído: ${results.stale} negócios parados, ${results.notified} notificações enviadas`,
    );
  } catch (err) {
    results.error = err.message;
    // Marca a rodada que NÃO concluiu — distinta de uma rodada que concluiu com alarme em
    // `results.error` (supressão total por categoria). Só esta é retentada pelo agendamento:
    // ver runScheduledCheck.
    results.abortada = true;
    logger.error('[Scheduler] Erro na verificação:', err);
  } finally {
    isRunning = false;
    lastRunResult = results;
  }

  return results;
}

async function runWeeklySummary() {
  logger.info('[Scheduler] Iniciando resumo semanal...');
  try {
    const staleDays = parseInt(getConfig('stale_days')) || 15;
    const adminEmails = (getConfig('admin_email') || '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
    const notificationsEnabled = getConfig('notifications_enabled') === 'true';
    if (!notificationsEnabled) return;

    const [deals, users] = await Promise.all([
      getStaleDeals(staleDays),
      getUsers(),
    ]);
    const enriched = deals.map((d) => ({
      ...d,
      ownerEmail: users[d.ownerId]?.email || null,
    }));

    // Salva snapshot semanal no banco
    const byOwner = {};
    const byCategory = {};
    const byFunnel = {};
    for (const d of enriched) {
      const o = d.ownerName || 'Sem responsável';
      byOwner[o] = (byOwner[o] || 0) + 1;
      const c = d.orgCategory || 'Indefinido';
      byCategory[c] = (byCategory[c] || 0) + 1;
      const f = d.funnel || 'Sem funil';
      byFunnel[f] = (byFunnel[f] || 0) + 1;
    }
    const totalDays = enriched.reduce((s, d) => s + d.daysSinceUpdate, 0);
    const now = new Date();
    saveWeeklySnapshot({
      week_label: `Semana ${now.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })}`,
      total_stale: enriched.length,
      avg_days: enriched.length ? totalDays / enriched.length : 0,
      max_days: enriched.length
        ? Math.max(...enriched.map((d) => d.daysSinceUpdate))
        : 0,
      by_owner: byOwner,
      by_category: byCategory,
      by_funnel: byFunnel,
    });

    // 1. Resumo consolidado para admins
    if (adminEmails.length) {
      await sendWeeklySummary({ deals: enriched, adminEmails });
      logger.info(
        `[Scheduler] Resumo admin enviado para: ${adminEmails.join(', ')}`,
      );
    }

    // 2. Relatório individualizado para cada comercial responsável
    const results = await sendOwnerWeeklySummary({ deals: enriched, users });
    const sent = results.filter((r) => r.success).length;
    logger.info(
      `[Scheduler] Relatórios individuais enviados para ${sent} comercial(is)`,
    );
  } catch (err) {
    logger.error('[Scheduler] Erro no resumo semanal:', err.message);
  }
}

// ── Retentativa da rodada agendada ──────────────────────────────
//
// Em 15/10/2026 a consulta de tarefas futuras passou dos 15 s de timeout às 8h, a rodada
// abortou inteira e ninguém foi notificado naquele dia — a próxima chance era só o cron do dia
// seguinte. O timeout por requisição continua sem retry (ver o comentário de `api` em
// agendor.js); quem tenta de novo é a RODADA, mais tarde, quando a lentidão da borda já passou.
//
// Reenvio não é risco: a dedup do dia (alreadyNotifiedToday) pula o negócio já notificado, e
// uma rodada abortada nem chegou ao laço de envio. Só a rodada ABORTADA é retentada — uma que
// concluiu com alarme, ou uma recusada pelo lock (outra rodada em voo), não.
const RETENTATIVA_INTERVALO_MS = 15 * 60 * 1000;
const MAX_RETENTATIVAS = 3;
let retentativaTimer = null;

function cancelarRetentativa() {
  if (retentativaTimer) {
    clearTimeout(retentativaTimer);
    retentativaTimer = null;
  }
}

async function runScheduledCheck({ tentativa = 0, agendar = setTimeout } = {}) {
  retentativaTimer = null;
  const results = await runCheck();
  if (!results.abortada) return results;

  // O operador pode ter desligado as notificações entre uma tentativa e outra.
  if (getConfig('notifications_enabled') !== 'true') return results;

  if (tentativa >= MAX_RETENTATIVAS) {
    logger.error(
      `[Scheduler] Rodada abortada ${tentativa + 1} vez(es) — desistindo até o próximo agendamento. Último erro: ${results.error}`,
    );
    return results;
  }

  const minutos = RETENTATIVA_INTERVALO_MS / 60000;
  logger.warn(
    `[Scheduler] Rodada abortada (${results.error}) — nova tentativa em ${minutos} min (${tentativa + 1}/${MAX_RETENTATIVAS})`,
  );
  retentativaTimer = agendar(
    () => runScheduledCheck({ tentativa: tentativa + 1, agendar }),
    RETENTATIVA_INTERVALO_MS,
  );
  return results;
}

function scheduleTask() {
  cancelarRetentativa();
  if (currentTask) {
    currentTask.stop();
    currentTask = null;
  }
  if (weeklyTask) {
    weeklyTask.stop();
    weeklyTask = null;
  }

  const schedule = getConfig('cron_schedule') || '0 8 * * *';
  const notificationsEnabled = getConfig('notifications_enabled') === 'true';

  if (!notificationsEnabled) {
    logger.info('[Scheduler] Notificações desativadas — agendamento pausado');
    return;
  }

  logger.info(`[Scheduler] Agendado com: "${schedule}"`);
  currentTask = cron.schedule(schedule, () => runScheduledCheck(), {
    timezone: 'America/Sao_Paulo',
  });

  // Resumo semanal para admins: toda sexta às 11h
  logger.info('[Scheduler] Resumo semanal agendado: sextas às 11h');
  weeklyTask = cron.schedule('0 11 * * 5', runWeeklySummary, {
    timezone: 'America/Sao_Paulo',
  });
}

function getStatus() {
  return {
    isRunning,
    lastRunResult,
    schedule: getConfig('cron_schedule'),
    notificationsEnabled: getConfig('notifications_enabled') === 'true',
    // `nextRun` devolvia a string literal 'agendado' — que informa se EXISTE agendamento e
    // nada sobre QUANDO. Quem opera precisa do instante para conferir que a expressão cron e
    // o fuso produzem o horário pretendido; era impossível notar pelo painel que uma
    // expressão editada passou a disparar de madrugada. O instante real vem do
    // getNextRun() que o node-cron 4 passou a expor.
    //
    // `nextRun` (ISO, ou null quando não há tarefa) é o campo novo; `nextRunLabel` preserva
    // as duas strings antigas para qualquer consumidor que ainda leia texto.
    nextRun: currentTask?.getNextRun?.()?.toISOString() ?? null,
    nextRunLabel: currentTask ? 'agendado' : 'não agendado',
  };
}

// Apenas verifica negócios parados, sem enviar emails
async function runCheckOnly() {
  const staleDays = parseInt(getConfig('stale_days')) || 15;
  // As duas chaves que runCheck também lê. `notify_author` entra para que o e-mail do autor
  // signifique aqui o mesmo que na rodada real — com ele desligado, o autor não é destinatário e
  // portanto não pode contar como "existe alguém para receber".
  const notifyAuthor = getConfig('notify_author') !== 'false';
  const notificationsEnabled = getConfig('notifications_enabled') === 'true';

  const [staleDeals, users, futureTasks] = await Promise.all([
    getStaleDeals(staleDays),
    getUsers(),
    getDealsWithFutureTasks(),
  ]);

  // Separa os deals com tarefa futura dos que realmente precisam de notificação
  //
  // Esta rota responde "QUEM VAI RECEBER", e não "quais negócios estão parados" — são perguntas
  // diferentes, e o consumidor prova que a diferença importa: o Dashboard escreve este número no
  // RÓTULO DO BOTÃO DE DISPARO, que o operador lê imediatamente antes de decidir enviar (WR4-06).
  // Até aqui a prévia aplicava só o filtro de tarefas futuras, enquanto o envio aplicava mais
  // quatro guardas, então o botão prometia mais destinatários do que a rodada entregava.
  // A lista NÃO é filtrada, e isso é deliberado: a outra metade da decisão do usuário (2026-08-05)
  // exige o negócio suprimido VISÍVEL no painel, e o card de resultado conta o comprimento dela.
  // Marcar é o conserto; remover mudaria o significado do total.
  // Os predicados abaixo são os MESMOS quatro da cadeia de guardas de runCheck, e a duplicação é
  // conhecida e deliberada: extrair um predicado compartilhado seria refatoração estrutural
  // daquela cadeia — o caminho do Core Value —, e a constraint de processo do CLAUDE.md proíbe
  // misturá-la a uma correção. O guarda-corpo da duplicação NÃO é este comentário: são os cenários
  // F e G de scheduler.categoriaIndecidivel.test.js, que rodam esta função e runCheck contra a
  // MESMA armação e exigem que o conjunto prometido seja IGUAL ao conjunto notificado. Quem fizer
  // os dois lugares divergirem deixa os dois casos vermelhos.
  // A configuração de notificações entra de propósito no conjunto: a pergunta que o botão faz é
  // "quantos vão receber se eu clicar agora", e com as notificações desligadas a resposta honesta
  // é zero. A dedup do dia é consultada UMA vez por negócio e o valor é reusado pelos dois campos —
  // duas chamadas dobrariam as consultas do caminho de leitura do painel sem nenhum ganho.
  return staleDeals
    .filter((deal) => !futureTasks.has(deal.id))
    .map((deal) => {
      const ownerEmail = users[deal.ownerId]?.email || null;
      const authorEmail = notifyAuthor
        ? users[deal.authorId]?.email || null
        : null;
      const jaNotificadoHoje = alreadyNotifiedToday(deal.id);
      // A MESMA função que runCheck usa para o silêncio — ver o comentário lá.
      const efetivos = destinatariosEfetivos({ deal, ownerEmail, authorEmail });
      return {
        ...deal,
        ownerEmail,
        authorEmail,
        silenciadoPor: efetivos.silenciados,
        alreadyNotifiedToday: jaNotificadoHoje,
        seraNotificado:
          !deal.categoriaIndecidivel &&
          shouldNotifyOwner(deal) &&
          !jaNotificadoHoje &&
          Boolean(efetivos.ownerEmail || efetivos.authorEmail) &&
          notificationsEnabled,
      };
    });
}

// Para todos os agendamentos (usado no graceful shutdown).
function stopTasks() {
  cancelarRetentativa();
  if (currentTask) {
    currentTask.stop();
    currentTask = null;
  }
  if (weeklyTask) {
    weeklyTask.stop();
    weeklyTask = null;
  }
}

module.exports = { scheduleTask, runCheck, runCheckOnly, getStatus, stopTasks };

// ── Seam de teste (não altera o agendamento) ─────────────────────
// `runWeeklySummary` é registrada direto no cron por scheduleTask() e nenhum
// consumidor de produção a importa — por isso ela nunca esteve no export acima.
// Esta linha a expõe SOMENTE para a caracterização de REL-03, que precisa provar
// que uma falha de borda dentro dela é registrada e NÃO relançada (o catch que fecha o
// corpo de runWeeklySummary, logando '[Scheduler] Erro no resumo semanal:').
// Acrescentar a propriedade não muda o que scheduleTask agenda nem quem chama o quê.
module.exports.runWeeklySummary = runWeeklySummary;

// Seam de teste da retentativa: em produção ela só é alcançada pelo cron de scheduleTask, e
// scheduler.retentativa.test.js precisa chamá-la direto, com um `agendar` falso no lugar do
// setTimeout de 15 minutos.
module.exports.runScheduledCheck = runScheduledCheck;
