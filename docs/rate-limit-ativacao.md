# Limitador de tentativas: prontidão, ativação controlada e rollback (Issue #41)

> **Estado em produção (desde 01/12/2026): modo `log`, sem bloqueios reais.** O limitador está
> conectado ao Upstash Redis e conta as tentativas de login e cadastro, mas **não responde `429`**
> a ninguém. A observação mínima de 7 dias começou em 01/12/2026. A passagem para `enforce` depende
> dos critérios E1 a E6 (seção 4) e de aprovação explícita da responsável. Evidências na
> [Issue #41](https://github.com/RoxaneNayara/misteriobox/issues/41).
>
> As fases da seção 4 continuam aqui como **instruções**, porque também servem para a passagem a
> `enforce` e para o rollback. O que já foi executado está nos blocos **Registro de execução**.

Referência técnica (limites, desenho, consumo estimado): [`implantacao.md` §7.1](implantacao.md#71-limitador-de-tentativas-de-login-e-cadastro-issue-41).

## 1. Situação atual

### Implementado (integrado à `main`)

| Parte                                                                                                                                             | Onde                                          | Etapa / PR |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------- |
| Núcleo: limites por IP e por conta, espera de 30 s por conta, chaves com HMAC, modos `off`/`log`/`enforce`, `429` genérico com `Retry-After`      | `backend/src/security/rate-limit/`            | 1 — #43    |
| Orçamento total de 800 ms por requisição, operações em paralelo, disjuntor de 10 s, fail-open                                                     | `limiter.ts`                                  | 1 — #43    |
| Adaptador Upstash Redis (scripts Lua atômicos), validação de credenciais, `https` obrigatório em ambiente publicado                               | `upstash-store.ts`, `config.ts`               | 2 — #44    |
| Testes com Redis real no CI (emulador REST fixado por digest)                                                                                     | `rate-limit-redis.test.ts`, `ci.yml`          | 2 — #44    |
| Aviso acessível de `429` no login e no cadastro                                                                                                   | `RateLimitNotice.tsx`, `useRetryCountdown.ts` | 3 — #45    |
| Espera acima de 15 min sem anunciar liberação antecipada (R3)                                                                                     | `retry-after.ts`, `RateLimitNotice.tsx`       | 4A — #47   |
| Configuração inválida não derruba a API publicada; proteção desativada sinalizada no log, sem valores (R1)                                        | `config.ts`, `index.ts`                       | 4A — #48   |
| Eventos estruturados e métricas diárias no Redis (30 dias), com a telemetria isolada da proteção e incremento + expiração num script atômico (R2) | `limiter.ts`, `upstash-store.ts`, `config.ts` | 4A — #49   |

### Em produção (confirmado em 01/12/2026)

Configuração confirmada pela responsável nos Runtime Logs da Vercel e no painel do Upstash
([registro na #41](https://github.com/RoxaneNayara/misteriobox/issues/41#issuecomment-7324755763)):

| Item                         | Valor                                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Ambiente                     | Production (Vercel)                                                                                                         |
| Banco                        | `misteriobox-rate-limit`, Upstash Redis Free, região `us-east-1` (N. Virginia)                                              |
| Linha de configuração no log | `status: active`, `requestedMode: log`, `effectiveMode: log`, `store: upstash`, `metrics: events`                           |
| `RATE_LIMIT_METRICS`         | **`events`** (confirmado). `full` está **aprovado** para uma próxima alteração controlada, **ainda não aplicada** (seção 2) |
| Bloqueio real (`429`)        | **Não**: o modo `log` só conta e registra                                                                                   |

- Preview, desenvolvimento local, testes e CI continuam em `off`. Só os testes do limitador
  instalam uma instância própria.

### Depende de ação manual da responsável

1. ~~Criar a conta e um banco Redis gratuito no Upstash.~~ Concluído até 01/12/2026.
2. ~~Cadastrar as variáveis na Vercel (somente em **Production**).~~ Concluído até 01/12/2026.
3. Fazer os novos deploys de cada fase. Feito para o modo `log`; falta o de `RATE_LIMIT_METRICS=full`
   e, depois da aprovação, o de `enforce`.
4. Observar o modo `log` (em andamento desde 01/12/2026) e autorizar a passagem para `enforce`.

**Atenção:** no Upstash, **adicionar um meio de pagamento converte automaticamente os bancos
gratuitos da conta para o plano pago por uso**. Não cadastre cartão sem decisão explícita.

## 2. Variáveis (somente Production)

| Variável                   | Valor                                                     | Observação                                                                                                |
| -------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `RATE_LIMIT_STORE`         | `upstash`                                                 | Com o limitador ativo, `memory` é recusado em ambiente publicado                                          |
| `UPSTASH_REDIS_REST_URL`   | URL `https://…` do banco                                  | Painel do Upstash → banco → REST API                                                                      |
| `UPSTASH_REDIS_REST_TOKEN` | token **padrão** (leitura e escrita)                      | O limitador grava contadores; o token só de leitura não serve                                             |
| `RATE_LIMIT_KEY_SECRET`    | `openssl rand -hex 32` (64 caracteres)                    | Exclusivo do limitador; **não** reutilizar o `JWT_SECRET`                                                 |
| `RATE_LIMIT_MODE`          | `off` → `log` → `enforce`                                 | Muda por fase (ver seção 4)                                                                               |
| `RATE_LIMIT_METRICS`       | `full` na fase 2 (recomendado); depois `events` ou `full` | Ausente vale `events`. `full` mede requisições e latência (critérios E2 a E4), com +8% a +11% de comandos |

**`RATE_LIMIT_METRICS` em produção:** hoje está em **`events`**, confirmado no log de 01/12/2026. A
mudança para `full` foi **aprovada** em 03/12/2026 para uma próxima alteração controlada e **ainda
não foi aplicada**. Até lá, o E2 conta só com a latência do painel do Upstash e com as ocorrências
de `RateLimitTimeout`, e a verificação de coerência do E3 não é possível (ver
[E3 em detalhe](#e3-em-detalhe-requisições-comandos-estimados-e-consumo-efetivo)).

Procedimento da alteração controlada (feito pela responsável):

1. Em Production, cadastrar só `RATE_LIMIT_METRICS=full`, sem mudar o `RATE_LIMIT_MODE`, e fazer
   novo deploy.
2. Conferir o status Ready e, nos logs, `effectiveMode: log` e `metrics: full`, sem
   `CONFIGURAÇÃO INVÁLIDA`.
3. Rodar o smoke test somente leitura (8/8).
4. Fazer um login real e conferir:
   - no Upstash, um aumento de cerca de 12 comandos (9 do login e 3 da 1ª escrita de métricas do
     dia);
   - `HGETALL` da chave do dia com `requests:login:<faixa>`;
   - `TTL` da chave perto de 2.592.000 s;
   - nenhum `telemetry_failure` nos logs.
5. Rollback: voltar para `events` (ou remover a variável) e fazer novo deploy. A proteção não muda
   em nenhum dos dois sentidos.

Impacto estimado na cota: +1 comando por login ou cadastro concluído, mais 2 comandos por instância
por dia. Isso dá cerca de +3 mil comandos/mês a cada 100 logins ou cadastros por dia. Os números
vêm do modelo de contagem; o consumo efetivo é conferido no painel (E3).

Os limites ficam nos padrões aprovados; só mudam se a observação justificar. **Preview:** não
cadastrar essas variáveis no Preview (o plano gratuito tem um banco só, e o Preview dividiria a cota).
Toda mudança de variável na Vercel só vale depois de um **novo deploy**.

## 3. Observabilidade (R2, integrada no #49)

| Necessidade                                        | Como fica                                                                                                                  | Observação                                                                              |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Bloqueios simulados (`log`) e efetivos (`enforce`) | Eventos `simulated_block` / `block` no log e contadores diários `simulated_block:<contador>` / `block:<contador>` no Redis | Os contadores sobrevivem à retenção de **1 hora** dos logs da Vercel Hobby              |
| Falhas e tempos esgotados do Redis                 | Evento `store_failure` (uma vez por requisição)                                                                            | **Só no log** e nas métricas da instância: falhas do Redis não podem ser gravadas nele  |
| Disjuntor                                          | Evento `circuit_open` na transição de fechado para aberto                                                                  | Só no log                                                                               |
| Falhas da gravação de métricas                     | Evento `telemetry_failure`, no máximo 1 por minuto por instância                                                           | **Não afetam a proteção:** não abrem o disjuntor nem mudam decisões                     |
| Requisições e latência do limitador                | Com `RATE_LIMIT_METRICS=full`: `requests:<login\|register>:<faixa>` (`le50`, `le200`, `lt800`, `budget_exhausted`)         | Base para E2 (latência) e E3 (requisições)                                              |
| Consumo da cota                                    | Painel do Upstash: requisições por dia, comandos mais usados, vazão, chaves                                                | Ver E3                                                                                  |
| Bloqueio de jogadores legítimos                    | Contadores `simulated_block:*` por dia, comparados com os horários de uso                                                  | Sem IP nem e-mail: não identifica **quem** foi afetado, só **quanto** e **qual limite** |

**Garantias da telemetria** (testadas, inclusive com Redis real no CI):

- uma falha só da gravação de métricas (`HINCRBY` ou o script com `EXPIRE`) não abre o disjuntor,
  não marca a requisição como falha e não muda a decisão; a próxima tentativa passa normalmente
  pelo limitador;
- a gravação respeita o orçamento de 800 ms, com prazo próprio de **150 ms** (provisório), e é
  pulada quando o armazenamento essencial já falhou;
- na 1ª escrita do dia de cada instância, incremento e expiração de 30 dias vão num **único script
  Lua atômico**, então não existe hash incrementado sem expiração por falha entre os dois. Se a
  resposta se perder, a próxima escrita pede a expiração de novo;
- logs só com tipo e código de erro, contadores e nomes de limite: sem IP, e-mail, chave, HMAC, URL
  ou token.

**Leitura dos contadores:** `HGETALL mb:production:rl:metrics:AAAA-MM-DD` pelo console do Upstash,
ou pela API REST com o token **somente leitura**. Nunca cole o token em Issues, PRs ou logs.
Detalhes e dimensionamento: [`implantacao.md` §7.1](implantacao.md#observabilidade-eventos-estruturados-e-métricas-agregadas-risco-r2).

## 4. Checklist de ativação controlada

### Fase 0 — antes de tudo (sem efeito em produção)

- [ ] CI verde na `main`, incluindo os 14 testes com Redis real, sem testes ignorados.
- [ ] Regressão local: `npm run lint`, `npm run format:check`, `npm run build`, `npm test`, `npm run test:e2e` e suítes de QA.
- [x] R1 (#48), R2 (#49) e R3 (#47) integrados (concluído em 01/12/2026).
- [ ] Teste manual do aviso de `429` com leitor de tela (VoiceOver ou NVDA), localmente, com resposta simulada.

> **Registro de execução.**
>
> - Correção da tipagem da decisão do limitador no build da Vercel e verificação de tipos estrita e
>   bloqueante no CI: #50, integrado em 01/12/2026 ([registro](https://github.com/RoxaneNayara/misteriobox/issues/41#issuecomment-7321035081)). A CI
>   do #50 passou com os 14 testes com Redis real.
> - O teste manual com leitor de tela não foi registrado na #41 e continua pendente.

### Fase 1 — conexão preparada, limitador desligado

1. Criar o banco gratuito no Upstash, na região mais próxima da função da Vercel (Settings → Functions → Function Region; ver [`implantacao.md` §3](implantacao.md#3-configuração-do-projeto-na-vercel-)).
2. Cadastrar em Production: `RATE_LIMIT_STORE`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `RATE_LIMIT_KEY_SECRET` e **`RATE_LIMIT_MODE=off`**.
3. Novo deploy.
4. **Verificação não destrutiva:** `npm run smoke -- https://misteriobox.vercel.app`, em modo somente leitura (8 verificações).

5. **Verificação da configuração** (R1): logo após o smoke test, procure nos logs da Vercel a linha
   `[ratelimit] limitador desligado; configuração pronta para ativação`.
   - Se aparecer `… ainda impediria a ativação`, corrija as variáveis indicadas (só os nomes
     aparecem, nunca os valores) e faça novo deploy antes da fase 2.
   - A linha é registrada quando a função inicia. O smoke test provoca essa partida.

Com `off`, nenhuma conexão é aberta. A verificação do item 5 confere a **forma** das variáveis
(segredo, URL `https`, presença do token), não a conexão: credencial errada só aparece na fase 2.

> **Registro de execução.** O banco foi criado e as variáveis foram cadastradas em Production pela
> responsável até 01/12/2026: `misteriobox-rate-limit`, Upstash Redis Free, `us-east-1`. A passagem
> intermediária por `off` com as variáveis cadastradas (itens 2 a 5) não foi registrada
> separadamente na #41. A conexão foi comprovada diretamente na fase 2.

### Fase 2 — modo `log` (conta e registra, sem bloquear ninguém)

1. Alterar `RATE_LIMIT_MODE=log` e cadastrar `RATE_LIMIT_METRICS=full` (recomendado nesta fase); novo deploy.
2. **Logo em seguida** (validação não destrutiva):
   - [ ] `npm run smoke -- https://misteriobox.vercel.app` (somente leitura) → 8/8.
   - [ ] Logs da Vercel: a linha `[ratelimit] limitador ativo` com `"effectiveMode":"log"`. Se aparecer `CONFIGURAÇÃO INVÁLIDA`, a proteção está **desativada** (a API continua no ar): ver seção 5.
   - [ ] A responsável faz **um** login real com a própria conta, pelo site.
   - [ ] Logs da Vercel na última hora: **nenhum** `[ratelimit] armazenamento indisponível`.
   - [ ] Painel do Upstash → Usage: o número de chaves (Key Space) aumentou e aparecem os comandos `EVAL`, `HINCRBY` e `DEL`, o que confirma que o limitador chegou ao Redis.
   - [ ] `HGETALL mb:production:rl:metrics:<data de hoje, UTC>` mostra `requests:login:<faixa>` (ou `requests:register:…`) e `TTL` da chave perto de 30 dias (2.592.000 s).
   - [ ] Logs: nenhum `telemetry_failure`. Se aparecer, a proteção segue normal, mas as métricas do dia ficam incompletas: ver seção 5.
3. **Observação de no mínimo 7 dias**, incluindo um fim de semana e qualquer evento previsto com muitos jogadores na mesma rede:
   - contadores diários (`HGETALL`), uma vez por dia: bloqueios simulados, faixas de latência e requisições;
   - logs da Vercel em janelas de até 1 hora, para eventos que só existem no log (`store_failure`, `circuit_open`, `telemetry_failure`);
   - painel do Upstash diariamente (tendência no Daily Request; consumo efetivo do período; latência p50/p99; erros).

**Proibido nesta fase:** testes de força bruta ou de carga contra a produção. Para ver um `429`
real, use o ambiente local ou o emulador.

> **Registro de execução (fase 2 em andamento).**
>
> | Data       | Etapa                                            | Resultado                                                                                                                                                             | Evidência                                                                            |
> | ---------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
> | 01/12/2026 | `RATE_LIMIT_MODE=log` e novo deploy              | Deploy Ready. Log com `status: active`, `requestedMode: log`, `effectiveMode: log`, `store: upstash`, `metrics: events`; sem `CONFIGURAÇÃO INVÁLIDA`                  | [#41](https://github.com/RoxaneNayara/misteriobox/issues/41#issuecomment-7324755763) |
> | 01/12/2026 | Um login real da responsável                     | Login e histórico funcionando. Upstash passou de 0 para 9 comandos (1 KB transferido, 104 bytes armazenados, US$ 0,00), o que comprova que o limitador chega ao Redis | [#41](https://github.com/RoxaneNayara/misteriobox/issues/41#issuecomment-7324755763) |
> | 03/12/2026 | Smoke test somente leitura (`main` em `27143e5`) | **8/8**, mais a verificação recomendada de `/assets`, sem avisos                                                                                                      | [#41](https://github.com/RoxaneNayara/misteriobox/issues/41#issuecomment-7383736286) |
>
> Itens do checklist acima **ainda não registrados**:
>
> - logs sem `armazenamento indisponível`, `circuit_open` e `telemetry_failure`;
> - nomes dos comandos (`EVAL`, `HINCRBY`, `DEL`) no painel;
> - `HGETALL` e `TTL` da chave diária de métricas. Com `metrics: events`, a chave só existe nos dias
>   com bloqueio simulado: resposta vazia e `TTL` -2 significam "nenhum bloqueio simulado no dia",
>   e não falha.
>
> O smoke test logo após o deploy de 01/12 não foi registrado; o de 03/12 cobre a disponibilidade
> do jogo.
>
> A mudança para `RATE_LIMIT_METRICS=full` foi aprovada e ainda não foi aplicada (seção 2).

### Critérios objetivos para autorizar `enforce`

Todos precisam ser atendidos e registrados na Issue #41. A coluna **Situação** vale para
03/12/2026.

| #   | Critério                                                                                                                                                                                                                         | Como verificar                                                                       | Situação em 03/12/2026                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| E1  | ≥ 7 dias em `log` sem incidente do jogo                                                                                                                                                                                          | Histórico de deploys; smoke test somente leitura 8/8 ao fim do período               | **Pendente:** observação iniciada em 01/12/2026 (fim não antes de 08/12); smoke 8/8 em 03/12, falta o do fim |
| E2  | Redis estável: nenhum `armazenamento indisponível` nas janelas observadas; nenhum `ERR max requests limit exceeded`; latência dentro dos limites **provisórios** de [E2 em detalhe](#e2-em-detalhe-latência-limites-provisórios) | Logs da Vercel; painel do Upstash                                                    | **Pendente:** sem leitura de logs nem de latência registrada; com `events`, só a latência do painel          |
| E3  | Consumo **efetivo contabilizado pelo Upstash**, projetado para 30 dias, ≤ 50% da cota gratuita (≤ 250 mil comandos/mês), e coerente com a estimativa                                                                             | Ver [E3 em detalhe](#e3-em-detalhe-requisições-comandos-estimados-e-consumo-efetivo) | **Pendente:** só a leitura inicial (9 comandos em 01/12); a coerência depende de `full`                      |
| E4  | Bloqueios simulados explicáveis: nenhum em horários de uso normal ou de evento conhecido. Se houver, aumentar o limite antes de `enforce`                                                                                        | Contadores diários `simulated_block:*` (seção 3) e logs                              | **Pendente**                                                                                                 |
| E5  | Aviso acima de 15 min tratado (seção 6, R3)                                                                                                                                                                                      | #47 integrado em 30/11/2026                                                          | **Atendido**                                                                                                 |
| E6  | Aprovação explícita da responsável                                                                                                                                                                                               | Comentário na Issue #41                                                              | **Pendente:** só depois de E1 a E4                                                                           |

#### E2 em detalhe: latência (limites provisórios)

Os valores abaixo são **provisórios**. Eles servem como ponto de partida e devem ser recalibrados
com a latência real medida na primeira semana em `log`, conforme a região escolhida para o banco e
para a função. A recalibração deve ser registrada na Issue #41 antes do `enforce`.

- **O que cada número mede:**
  - **Latência do serviço no painel do Upstash (p50/p99):** tempo de processamento dentro do Upstash.
    Não inclui a rede entre a função da Vercel e o banco, nem o HTTPS da API REST.
  - **Tempo gasto pelo limitador na requisição:** é o que afeta o jogador. Com `RATE_LIMIT_METRICS=full`, é
    medido por faixa (`requests:<login|register>:le50|le200|lt800|budget_exhausted`).
- **Por que 50 ms no p99 do serviço:** os comandos do limitador são pequenos (`EVAL` com
  `INCR`/`PEXPIRE`/`PTTL` e `DEL` em uma chave). No servidor, devem levar poucos milissegundos.
  Um p99 acima de 50 ms indica degradação do serviço ou do plano, e não da rede. O valor é uma
  margem conservadora, não um dado medido neste projeto.
- **Limite de referência do tempo do limitador:** p95 de `limiterMs` ≤ 200 ms,
  também **provisório**:
  - um login faz até três rodadas de comandos em sequência (verificação por IP, verificação da conta
    e registro do resultado);
  - o orçamento total é de 800 ms;
  - 200 ms deixam folga de quatro vezes antes de o orçamento se esgotar.

  Se a função e o banco ficarem em regiões diferentes, a rede pode, sozinha, consumir boa parte
  desse valor. Nesse caso, mova o banco para perto da função ou recalibre o limite com
  justificativa.

- **Sinal objetivo, independente de calibração:** ocorrências de `RateLimitTimeout` (orçamento de
  800 ms esgotado) nos logs. Qualquer ocorrência recorrente bloqueia o `enforce` até ser explicada.

#### E3 em detalhe: requisições, comandos estimados e consumo efetivo

São três grandezas diferentes, que **não podem ser trocadas entre si**.

| Grandeza               | O que é                                                                                                                                                                                                                               | Fonte                                                                                                                              | Uso                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| **Requisições**        | Chamadas a `POST /api/auth/login` e `POST /api/auth/register`                                                                                                                                                                         | Observabilidade da Vercel (se o plano mostrar contagem por rota) ou, com `RATE_LIMIT_METRICS=full`, a soma dos campos `requests:*` | Entrada do modelo                       |
| **Comandos estimados** | Requisições × comandos por tipo (tabela de [`implantacao.md` §7.1](implantacao.md#71-limitador-de-tentativas-de-login-e-cadastro-issue-41): 9 a 13 por requisição, mais as métricas: +1 por bloqueio e, em `full`, +1 por requisição) | Modelo de contagem verificado contra Redis real no CI, **não** contra a cobrança                                                   | Previsão e verificação de coerência     |
| **Consumo efetivo**    | O que o Upstash contabiliza contra a cota do plano                                                                                                                                                                                    | Indicador de uso do período mostrado pelo próprio Upstash (anote o nome exato do indicador e a data na primeira leitura)           | **Único valor aceito como comprovação** |

O gráfico diário do painel (Daily Request) serve para acompanhar a tendência. **Não** deve ser
usado sozinho como comprovação: antes, confirme que ele soma o mesmo que o indicador de consumo
do período. Até essa confirmação, o critério usa o consumo efetivo.

**Como avaliar o E3:**

1. Anote o consumo efetivo no início do modo `log` (C₀) e depois de pelo menos 7 dias (C₁), com
   as datas.
2. Calcule a projeção mensal: `(C₁ − C₀) ÷ dias × 30`. A projeção precisa ficar ≤ 250 mil.
3. Coerência: compare `C₁ − C₀` com os comandos estimados do mesmo período.
   - Diferença de até **±50%**: o modelo é aceitável.
   - Diferença maior: investigue antes do `enforce`. Causas possíveis:
     - comandos fora do limitador;
     - outro ambiente usando o mesmo banco (procure chaves `mb:preview:`);
     - contagem do `EVAL` diferente da documentada.

   Registre a explicação na #41.

4. Sem contagem de requisições confiável, **não há como fazer a verificação de coerência**. Nesse
   caso, o E3 só é atendido com `RATE_LIMIT_METRICS=full`, ou com uma decisão explícita da
   responsável de aceitar apenas o limite de 250 mil.

### Fase 3 — `enforce` (não iniciada)

1. `RATE_LIMIT_MODE=enforce` e novo deploy.
2. Smoke test somente leitura e um login real da responsável.
3. Acompanhar logs e painel por 48 horas com atenção redobrada.

## 5. Configuração incorreta: sintomas e correção

| Sintoma                                                                                                                        | Causa provável                                                                                                             | Correção                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Log `[ratelimit] CONFIGURAÇÃO INVÁLIDA: proteção … DESATIVADA` com `{"variable":…,"reason":…}`; a API continua no ar (R1, #48) | Modo ou armazenamento desconhecido, segredo ausente ou curto, `memory` em produção, URL ou token ausentes, URL sem `https` | A proteção **não** está ativa. Corrija a variável indicada e faça novo deploy. Não é preciso rollback: o jogo segue disponível                                        |
| Log `configuração parcialmente inválida`                                                                                       | Limite numérico inválido                                                                                                   | Só aquele limite usa o padrão aprovado; corrija quando possível                                                                                                       |
| **Toda a API falha** logo após o deploy (smoke test com erro em `/api/health`)                                                 | Problema **fora** do limitador (ex.: `JWT_SECRET`, `MONGODB_*`). Desde o #48, variáveis do limitador não derrubam a API    | **Imediato:** Instant Rollback para o deploy anterior; depois, corrigir e fazer novo deploy                                                                           |
| Log `[ratelimit] armazenamento indisponível {"name":"UpstashError",…}`                                                         | Token ou URL errados, token só de leitura, banco removido ou cota esgotada                                                 | Conferir o banco e o token no painel; com cota esgotada, os comandos voltam no mês seguinte ou com mudança de plano (decisão). O jogo continua disponível (fail-open) |
| Nenhuma chave nova no Upstash após um login                                                                                    | Modo ainda `off`, deploy antigo ou variáveis em outro ambiente                                                             | Conferir `RATE_LIMIT_MODE` em Production e se houve novo deploy                                                                                                       |
| Chaves `mb:preview:` no banco                                                                                                  | Variáveis cadastradas também no Preview                                                                                    | Remover as variáveis do Preview                                                                                                                                       |
| Log `telemetry_failure`                                                                                                        | Gravação de métricas falhou ou passou de 150 ms (Redis lento, cota esgotada)                                               | A proteção **não** é afetada. Se for frequente, verificar latência e cota no painel; se preciso, `RATE_LIMIT_METRICS=off` + novo deploy                               |
| Hash `metrics:<dia>` sem expiração (`TTL` = -1)                                                                                | Não esperado: incremento e expiração vão no mesmo script                                                                   | Registrar na #41; `EXPIRE <chave> 2592000` pelo console corrige                                                                                                       |
| Jogadores reclamando de "Aguarde um pouco" em `enforce`                                                                        | Limite baixo para o uso real (ex.: IP compartilhado)                                                                       | `RATE_LIMIT_MODE=log` + novo deploy; ajustar o limite; reavaliar                                                                                                      |

## 6. Riscos reavaliados e recomendações

**Risco que continua aberto em `log`:** tentativas repetidas de senha ainda **não são
bloqueadas** em produção. Elas só são contadas (`simulated_block`). Esse risco só é mitigado com
`enforce`, depois de E1 a E6. Os riscos residuais abaixo continuam válidos.

| #   | Risco                                                                   | Avaliação                                                                                              | Recomendação                                                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Configuração inválida derrubava a API inteira                           | Validação fail-fast na carga da função                                                                 | **Tratado (#48, integrado em 30/11/2026):** em ambiente publicado, o limitador fica `off` (ou o ajuste volta ao padrão) e o log sinaliza a proteção desativada, sem valores. Risco residual: proteção desligada sem ninguém ver o log; por isso a verificação nas fases 1 e 2 |
| R2  | Observabilidade insuficiente no Hobby (logs por 1 hora, sem Log Drains) | Os critérios E2 a E4 dependiam de observação manual frágil                                             | **Tratado (#49, integrado em 01/12/2026):** eventos estruturados e contadores diários com 30 dias, sem dados pessoais. Falhas de telemetria isoladas da proteção. Risco residual: falhas do Redis e do disjuntor só existem no log de 1 hora                                  |
| R3  | Espera acima de 15 min no frontend                                      | O limite diário de cadastro pode pedir até 24 h                                                        | **Tratado (#47, integrado em 30/11/2026):** "tente novamente mais tarde", sem prazo e sem anúncio de liberação                                                                                                                                                                |
| R4  | Ataque contínuo ocupando a espera da conta                              | Documentado e testado (etapa 1): o jogador pode receber `429` enquanto o ataque durar                  | Após dados do modo `log`, avaliar permitir origens que já entraram com sucesso. Issue separada, se aprovada                                                                                                                                                                   |
| R5  | Redis indisponível                                                      | Fail-open dentro de 800 ms, disjuntor de 10 s; o jogo continua, sem proteção                           | Aceito. Monitorar pelo log e pelo painel                                                                                                                                                                                                                                      |
| R6  | Cota gratuita esgotada                                                  | Comandos recusados (`ERR max requests limit exceeded`) → fail-open; sem cobrança sem meio de pagamento | Critério E3; regra opcional do Vercel WAF contra inundação; **não** cadastrar cartão sem decisão                                                                                                                                                                              |
| R7  | IP compartilhado (sala de aula, NAT)                                    | Limites altos por IP (60 logins / 5 min; 40 cadastros / 10 min)                                        | Durante eventos, manter o modo `log` ou aumentar temporariamente `RATE_LIMIT_REGISTER_IP_MAX` (exige novo deploy)                                                                                                                                                             |

## 7. Rollback

| Situação                             | Ação                                                                                                        | Tempo               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------- |
| API fora do ar após o deploy         | **Instant Rollback** na Vercel (Deployments → deploy anterior)                                              | Imediato, sem build |
| Bloqueios indevidos em `enforce`     | `RATE_LIMIT_MODE=log` + novo deploy                                                                         | Um deploy           |
| Problema com o Upstash               | `RATE_LIMIT_MODE=off` + novo deploy. Com `off`, nenhuma conexão é aberta                                    | Um deploy           |
| Métricas custando demais ou falhando | `RATE_LIMIT_METRICS=off` (ou `events`) + novo deploy; a proteção não muda                                   | Um deploy           |
| Remover tudo                         | Remover as variáveis `RATE_LIMIT_*` e `UPSTASH_*` + novo deploy; o banco do Upstash pode ser apagado depois | Um deploy           |

Não há migração nem dado de jogador envolvido: os contadores ficam só no Redis e expiram sozinhos
(janelas de até 24 horas; métricas diárias em 30 dias).
