# Prontidão para produção

**Esta é a única lista válida do que falta para publicar.** `PRD.md`, `.local/reports/PRODUCTION_REQUIREMENTS.md` e `.planning/ROADMAP.md` estão superados neste assunto — foram escritos antes do hardening de agosto e não refletem o estado atual.

Atualize este arquivo sempre que um item mudar de estado. Se ele estiver desatualizado, ninguém sabe onde o projeto está.

> Última revisão: **2026-09-18**

---

## 1. Condições de aceite da Cadmus

A régua da aprovação é o parecer técnico de segurança e usabilidade de **14/07/2026** (Vitor Silva, Software Architect). São cinco condições; o sistema não sobe sem todas.

| # | Condição | Estado |
|---|---|---|
| 1 | P0 corrigidos, revisados por pares e testados | 🟡 código pronto — falta a revisão humana e o merge do **PR #9** |
| 2 | Dependências atualizadas, `npm audit --omit=dev` sem alertas alto/crítico, lockfiles versionados | ✅ de 11 alertas (4 altos) para **zero**; o CI ganhou passo de `npm audit --audit-level=high` |
| 3 | Segredos fora do Git, sem fallback, no Secrets Manager | 🟡 token rotacionado ✅, senhas expostas revogadas ✅, sem fallback ✅ — **falta migrar o `.env` para o Secrets Manager** (trabalho com a Cadmus) |
| 4 | Testes de autorização por rota administrativa e teste de recuperação de senha | ✅ `routes.adminMatrix`, `routes.authMatrix`, `auth.resetSenha`, `senha.politicaCompleta` |
| 5 | Teste integrado em homologação | ❌ não começou (trabalho com a Cadmus) |

---

## 2. Pré-requisitos de deploy — a ordem importa

Seis itens que precisam estar prontos **no servidor, antes de o código subir**. Dois deles são armadilhas de mão única: invertidos, derrubam o boot ou trancam todo mundo fora do painel.

### 1. `JWT_SECRET` novo, publicado antes do código

`backend/src/secret.js` exige **64 caracteres** (`openssl rand -hex 32` — os 32 bytes que o parecer pediu). Com um segredo menor o boot **aborta**, e o `pm2 restart` seguinte não levanta.

Trocar o segredo invalida todas as sessões: todo mundo entra de novo. Sem downtime.

### 2. `ADMIN_USERS` definido

O `requireAdmin` passou a **falhar fechado**: sem a variável, ninguém é admin, ninguém muda configuração nem dispara e-mail. Em produção deve conter **apenas** `vitor.morija@cadmus.com.br`.

### 3. A conta admin precisa **existir** no banco

`ADMIN_USERS` diz quem *pode* ser admin; `app_users` diz quem *consegue entrar*. As duas coisas são independentes, e é fácil acertar uma e esquecer a outra.

> ⚠️ Hoje `vitor.morija@cadmus.com.br` está no `ADMIN_USERS` e **não tem conta no banco** — é admin fantasma. Localmente isso não trava porque a conta `admin` também está na lista. Num banco de produção sem essa conta, o resultado é **zero admins**, sem como se promover pelo painel.

Criar via `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` (só funciona com a tabela vazia — ver `backend/src/routes/auth.js`) ou pelo painel, com um admin já válido.

### 4. `ALLOWED_ORIGINS` definido

Está na lista `REQUIRED` de `backend/src/config.js`. Em desenvolvimento a ausência é só um aviso e o processo sobe assim mesmo — por isso passa despercebida. **Em produção o boot é recusado.**

### 5. `BASE_URL_FRONTEND` apontando para o domínio real

É a base do link que vai no e-mail de redefinição de senha. Tem **default silencioso** para `http://localhost:5173` e **não** está na lista que derruba o boot — e o `.env.example` traz `localhost` como valor de exemplo, então quem copiar o arquivo e preencher só as obrigatórias deixa isso passar.

A falha é traiçoeira: o e-mail é enviado, o log diz "E-mail de redefinição enviado", e quem recebe clica num link para `localhost` que não abre nada. Ninguém percebe até alguém precisar recuperar a senha.

### 6. TLS ligado

`deploy/nginx.conf` tem o bloco `listen 443 ssl` comentado. O código **não quebra** sem TLS (o cookie de sessão deriva `secure` de `req.secure`, não de `NODE_ENV`), mas o cookie de sessão trafega legível e o backend emite aviso no log. Decisão de infraestrutura da Cadmus.

---

## 3. Onde cada segredo mora

| Segredo | Onde vai | Onde **não** pode ir |
|---|---|---|
| `AGENDOR_TOKEN` | `backend/.env` (ignorado pelo Git) | `backend/.env.example` — esse arquivo é versionado e só tem placeholder |
| `JWT_SECRET` | `.env` do servidor, gerado lá | qualquer arquivo versionado |
| `SMTP_PASS` | `backend/.env` | o banco e o painel (foi removido de lá no hardening) |

Rotacionar um token no painel do Agendor **não** atualiza o `.env`. Enquanto os dois não baterem, a API responde `401` e o sistema fica cego — `getStaleDeals()` sem retorno e o cron das 8h falhando em silêncio. Depois de trocar, validar com uma chamada de leitura antes de dar por feito.

---

## 4. Primeiro acesso em produção

O banco de produção nasce **vazio**. Nenhuma conta da máquina de desenvolvimento existe lá — não copie o `agendor.db` local para o servidor: ele carrega dados reais do CRM, a trilha de auditoria e os logs de login da sua máquina, e com a tabela cheia o seed nem dispara.

**Ninguém "visualiza" senha alguma.** O sistema nunca exibe senha — nem na tela, nem no log, que registra só o e-mail da conta criada. Quem define a senha inicial é quem escreve o `.env` do servidor, e **essa pessoa a conhece**. É inerente ao mecanismo: não existe caminho em que o admin nasça com uma senha que ninguém saiba. A proteção é trocá-la no primeiro acesso.

### Quem tem acesso

| Conta | Papel |
|---|---|
| `vitor.morija@cadmus.com.br` | admin — único no `ADMIN_USERS` de produção |
| `renato@cadmus.com.br` | leitura/operação |
| `patricia.maricato@cadmus.com.br` | leitura/operação |

### Sequência

1. `SEED_ADMIN_EMAIL=vitor.morija@cadmus.com.br` e `SEED_ADMIN_PASSWORD=<senha escolhida pelo operador>` no `.env` do servidor. Isso resolve de quebra o pré-requisito nº 3 — a conta nasce existindo, e não só listada no `ADMIN_USERS`.
2. Primeiro boot: o admin é criado. Confira no log a linha `[Auth] Usuário administrador inicial criado`.
3. Entre com essa senha e **troque-a** — o valor que passou pelo `.env` morre aí.
4. Crie as outras duas contas. **Não há tela para isso**: as rotas `POST /api/auth/users` e `DELETE /api/auth/users/:username` existem e são testadas, mas nenhum componente do frontend as consome. Só por chamada direta, autenticado como admin:

```bash
# 1) autentica e guarda o cookie de sessão
curl -c cookie.txt -X POST https://SEU-DOMINIO/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"vitor.morija@cadmus.com.br","password":"SUA-SENHA"}'

# 2) cria cada usuário (mínimo de 12 caracteres)
curl -b cookie.txt -X POST https://SEU-DOMINIO/api/auth/users \
  -H 'Content-Type: application/json' \
  -d '{"username":"renato@cadmus.com.br","password":"SENHA-DELE"}'

rm cookie.txt
```

5. Repasse cada senha por canal que você controle e peça a troca no primeiro acesso.

> ⚠️ O sistema **não obriga** a troca no primeiro acesso — `app_users` não tem flag de senha temporária. É combinado por fora, não garantido por código.

### A senha precisa passar pela política

Três regras, todas verificadas nos quatro caminhos que gravam senha (criar usuário, trocar, redefinir e o seed):

- mínimo de **12 caracteres**;
- não pode ser uma **senha comum** (`senha123`, `admin123`, `password`…);
- não pode **conter `cadmus2026`** — a senha que vazou no commit público `9c39c40`. A regra é por continência, e não por igualdade, porque `cadmus2026` sozinha já morre no piso de 12 caracteres: quem a encontra no histórico do Git tenta as *variantes*, não ela mesma.

> A regra pega variantes, e isso já aconteceu na prática: `Cadmus2026@Agendor` chegou a ser usada e é **recusada** — o login com ela funcionaria (o login não valida política), mas o seed abortaria em produção e ninguém conseguiria escolhê-la numa troca de senha. Foi substituída em 11/08/2026. Ao escolher a senha do `SEED_ADMIN_PASSWORD`, confira que ela não contém `cadmus2026` em nenhuma forma.

## 5. Já resolvido

Não reabrir estes itens:

- **P0 do parecer**: credenciais fora do código, `JWT_SECRET` sem fallback, papéis + middleware de autorização, trilha de auditoria.
- **P1/P2**: senha SMTP fora do banco e do painel, cookie `HttpOnly`/`Secure`/`SameSite` com sessão de 4h, CSP estrita, escape de HTML e validação de `href` nos e-mails, token de redefinição em hash, senha mínima de 12 caracteres, tentativas limitadas, validação de formato e faixa no `PUT /api/config`.
- **Três defeitos que o parecer não tinha visto**: `trust proxy` ausente (cinco senhas erradas de qualquer pessoa trancavam a equipe inteira), fluxo de "esqueci minha senha" morto, painel não carregando quando o backend o serve.
- **Rotação de credenciais (10/08/2026)**: token do Agendor rotacionado e validado; a senha `cadmus2026` — que estava no commit público `9c39c40` — revogada nas três contas que ainda a aceitavam. Nenhuma conta abre mais com ela.
- **Bloqueio de senhas vazadas e comuns (11/08/2026)**: era a única peça que faltava da tabela de riscos do parecer. A linha P2 pedia quatro controles — hash do token, limite de tentativas, mínimo de 12 caracteres e *"bloqueio por vazamentos/senhas comuns"* — e os três primeiros já existiam. Com ele, os **10 riscos** da tabela (3 P0, 5 P1, 2 P2) estão cobertos. Ver `backend/src/senhasBloqueadas.js` e a seção 4 acima.
- **Suíte**: 196 → 258 testes. `app.js` separado do `index.js` tornou a camada HTTP testável, o que tirou `middleware/auth.js` de 0% de cobertura.

---

## 6. Estado da instância da Cadmus (10.10.15.23)

O código subiu na VPN da Cadmus em **01/09/2026**, em `http://10.10.15.23/`, com PM2 e nginx ativos no boot. O deploy foi feito pela infraestrutura da Cadmus — este repositório **não** tem entrega contínua (ver §8).

### ✅ Resolvido e publicado — a tela de negócios parados não carregava

Corrigido no código em 18/09/2026 (PR #11) e **publicado em 01/10/2026** junto com o PR #14 (`main` @ `100f325`; a instância passou a servir `index-Cjzfc6L4.js`). O PR #16 (`proxy-addr` 2.0.8, alerta crítico) foi **publicado em 14/10/2026** (`04d3526`). Em **30/11/2026** foi publicada a `main` @ `4c28004`: PR #20 (body-parser 1.20.9, follow-redirects 1.16.3, nodemailer 10.6.2 e qs, que eram alertas novos e travavam o audit do CI e do `agendor-deploy`) e PR #19 (e-mails minimalistas com a empresa no assunto e aviso de responsável divergente). As notificações, desligadas desde 16/11 para essas melhorias, foram religadas no mesmo dia. Ainda em **30/11/2026** foram publicados o PR #22 (botão "Abrir no Agendor" com link direto, que funciona fora da VPN), o PR #23 (silenciar os avisos de uma empresa por resposta de e-mail: leitura IMAP da caixa `smtp_user` a cada 5 min, só em produção, e a lista "Avisos silenciados" no painel) e o PR #24 (card de teste aceita `organizationId`): `main` @ `34e6bef`. Conferido em 09/12: as rodadas de 01/12 a 09/12 rodaram todos os dias; 11 envios falharam em 05 e 06/12 por erro do provedor SMTP (`451 queue file write error` e timeout, mesmo depois das 3 tentativas). Para conferir de fora qual versão está no ar, compare o nome do `index-*.js` servido em `/` com um `vite build` local do commit suspeito.

A pendência relatada na subida ("a listagem agregada `/api/deals/stale` excedeu 180 segundos porque o Agendor respondeu 429") tinha duas causas, as duas no código e as duas medidas contra a API real:

1. **`fetchDealsPage` enviava `deal_status_id`, um parâmetro que não existe na API v3 do Agendor.** Nome desconhecido não é recusado: a borda responde 200 e devolve a base inteira. Medido em 18/09: `deal_status_id=1` → 6.021 negócios, igual a não enviar filtro nenhum; `dealStatus=1` → 565. A função baixava 61 páginas em vez de 6 e ainda consultava a organização de negócios já ganhos e perdidos.
2. **A fase de categorias consultava `/organizations/:id` uma vez por organização** — 252 requisições por carregamento de tela, 31 delas respondidas com 429. O limite do Agendor é de **quota acumulada**, não de paralelismo (baixar a concorrência de 10 para 3 piorou o número de 429), então a correção foi pedir menos vezes: a listagem `/organizations` traz 100 categorias por requisição.

| | antes | depois |
|---|---|---|
| tempo de `GET /api/deals/stale` | 153 s | **29–36 s** |
| requisições ao Agendor por carregamento | 508 | **42** |
| respostas HTTP 429 | 31 | **0** |
| negócios devolvidos | 98 | 98 (idêntico) |

**O efeito grave não era a tela lenta.** Sob 429 a consulta de categoria esgotava o retry e o negócio virava `CATEGORIA_INDECIDIVEL` — que fica **fora do envio**. A medição de 18/09 pegou isso acontecendo com uma organização real. O parâmetro errado estava suprimindo notificação em silêncio.

Oráculo: `backend/test/agendor.prefetchDeCategorias.test.js` (7 casos; 5 ficam vermelhos contra o código anterior). `deploy/nginx.conf` subiu de `proxy_read_timeout 60s` para `180s` como margem — não como solução —, e `frontend/src/components/DealsList.jsx` deixou de quebrar com `Unexpected token '<'` quando a resposta não é JSON.

### ✅ Causa encontrada — a queda de 18/09/2026 foi disco cheio

Durante a validação de 18/09 o processo entrou em **loop de reinício** e o PM2 esgotou as 10 tentativas de `ecosystem.config.js` (`max_restarts: 10`), deixando o nginx em 502. Com o acesso SSH liberado em 01/10, o `/opt/agendor/logs/pm2-error.log` mostrou a causa: **`ENOSPC: no space left on device`** e **`SqliteError: database or disk is full`** em `logLogin` (`backend/src/db.js`), chamado de `routes/auth.js` dentro do handler assíncrono de login. A gravação falhava, a promessa rejeitava sem `catch` (`unhandledRejection`) e o processo morria — o que explica também os `POST` pendurados até o 504.

Em 07/10/2026 o volume raiz tinha **97 GB, 41% usados** e o backend estava de pé desde 01/10 sem reinício. O banco fica em `/var/lib/agendor/agendor.db`, com backup diário às 06h em `/var/lib/agendor/backups/`.

Continua valendo como melhoria, não como bloqueio:

- **Espaço em disco precisa de alerta** do lado da infraestrutura — encher de novo derruba o processo do mesmo jeito.
- `backend/src/index.js` não instala handler de `unhandledRejection`; uma falha de gravação no log de login não deveria derrubar o servidor inteiro. Mudança de comportamento: exige teste próprio.

Acesso: `ssh vitormorija@10.10.15.23` (chave `~/.ssh/agendor_deploy`, alias `agendor`). O usuário está no grupo `agendor` — **lê** os logs (`/opt/agendor/logs/`, e o access log em `/var/log/agendor/access.log`) e o código.

**Publicar** (liberado pela Cadmus em 07/10/2026): `sudo /usr/local/sbin/agendor-deploy`, sem argumentos — é o único comando com `sudo`. O script faz backup do SQLite com `integrity_check`, `git pull --ff-only` da `main`, `npm ci` + `npm test` + `npm audit --omit=dev --audit-level=high` no backend, build do frontend, `pm2 restart` e health check. **Não tem rollback automático**: se falhar depois do `pull`, o código novo fica no disco e o processo antigo segue rodando até o próximo restart. Por isso, antes de publicar, confira localmente que a `main` passa no `npm audit` dos dois lados — um alerta novo publicado no meio da semana para o deploy no meio. O backup pré-deploy fica em `/var/lib/agendor/backups/agendor-predeploy-*.db`.

## 7. Aberto, mas não bloqueia a subida

Lacunas de usabilidade apontadas no parecer (P1/P2). Valem trabalho próprio, com teste:

- **Tela de logs e auditoria no painel.** As rotas `GET /api/auth/logs` e `GET /api/auth/audit` existem e são testadas, mas **nenhuma tela do frontend as consome** — a trilha de auditoria está escrevendo para ninguém ler.
- **Estados vazios com orientação** — hoje uma lista vazia não diz se está tudo em dia ou se algo falhou.
- **Aviso de privacidade e retenção** no painel.
- **`deals_cache` no `localStorage`** guarda e-mail de responsáveis enquanto a sessão está aberta.
- **Troca de senha obrigatória no primeiro acesso** não existe: `app_users` não tem flag de senha temporária. Quando uma senha é redefinida por fora, a troca pelo usuário é combinada por fora, não garantida pelo sistema.

---

## 8. Ordem de execução

1. Revisar e **mesclar o PR #9** (`dev` → `main`) — está verde e limpo, esperando revisão humana.
2. Preparar o servidor com os cinco pré-requisitos da seção 2, **nessa ordem**.
3. Subir o código e validar: login, listagem de negócios parados, e um disparo de e-mail controlado.
4. Com a Cadmus: `.env` → Secrets Manager (condição 3) e teste integrado em homologação (condição 5).

Merge **não é deploy**: não há entrega contínua neste projeto: o PM2 sobe a partir do servidor (`ecosystem.config.js`).
