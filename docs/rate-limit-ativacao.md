# Limitador de tentativas: prontidão, ativação controlada e rollback (Issue #41)

> **Estado em produção: DESATIVADO.** Este documento descreve como ativar o limitador com
> segurança. Nada nele foi executado em produção. Nenhum recurso Upstash foi criado e nenhuma
> variável da Vercel foi alterada. O limitador só estará ativo depois que a responsável concluir as
> fases abaixo e confirmar a ativação.

Referência técnica (limites, desenho, consumo estimado): [`implantacao.md` §7.1](implantacao.md#71-limitador-de-tentativas-de-login-e-cadastro-issue-41).

## 1. Situação atual

### Implementado (integrado à `main`)

| Parte                                                                                                                                        | Onde                                          | Etapa / PR |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------- |
| Núcleo: limites por IP e por conta, espera de 30 s por conta, chaves com HMAC, modos `off`/`log`/`enforce`, `429` genérico com `Retry-After` | `backend/src/security/rate-limit/`            | 1 — #43    |
| Orçamento total de 800 ms por requisição, operações em paralelo, disjuntor de 10 s, fail-open                                                | `limiter.ts`                                  | 1 — #43    |
| Adaptador Upstash Redis (scripts Lua atômicos), validação de credenciais, `https` obrigatório em ambiente publicado                          | `upstash-store.ts`, `config.ts`               | 2 — #44    |
| Testes com Redis real no CI (emulador REST fixado por digest)                                                                                | `rate-limit-redis.test.ts`, `ci.yml`          | 2 — #44    |
| Aviso acessível de `429` no login e no cadastro                                                                                              | `RateLimitNotice.tsx`, `useRetryCountdown.ts` | 3 — #45    |

### Desativado

- `RATE_LIMIT_MODE` não está definido em nenhum ambiente da Vercel, então vale o padrão `off`: os guardas apenas seguem adiante e nenhuma conexão com o Redis é aberta.
- Preview, desenvolvimento local, testes e CI também usam `off`. Só os testes do limitador instalam uma instância própria.

### Depende de ação manual da responsável

1. Criar a conta e um banco Redis gratuito no Upstash.
2. Cadastrar as variáveis na Vercel (somente em **Production**).
3. Fazer os novos deploys de cada fase.
4. Observar o modo `log` e autorizar a passagem para `enforce`.

**Atenção:** no Upstash, **adicionar um meio de pagamento converte automaticamente os bancos
gratuitos da conta para o plano pago por uso**. Não cadastre cartão sem decisão explícita.

## 2. Variáveis (somente Production)

| Variável                   | Valor                                  | Observação                                                       |
| -------------------------- | -------------------------------------- | ---------------------------------------------------------------- |
| `RATE_LIMIT_STORE`         | `upstash`                              | Com o limitador ativo, `memory` é recusado em ambiente publicado |
| `UPSTASH_REDIS_REST_URL`   | URL `https://…` do banco               | Painel do Upstash → banco → REST API                             |
| `UPSTASH_REDIS_REST_TOKEN` | token **padrão** (leitura e escrita)   | O limitador grava contadores; o token só de leitura não serve    |
| `RATE_LIMIT_KEY_SECRET`    | `openssl rand -hex 32` (64 caracteres) | Exclusivo do limitador; **não** reutilizar o `JWT_SECRET`        |
| `RATE_LIMIT_MODE`          | `off` → `log` → `enforce`              | Muda por fase (ver seção 4)                                      |

Os limites ficam nos padrões aprovados; só mudam se a observação justificar. **Preview:** não
cadastrar essas variáveis no Preview (o plano gratuito tem um banco só, e o Preview dividiria a cota).
Toda mudança de variável na Vercel só vale depois de um **novo deploy**.

## 3. Observabilidade: o que existe e o que falta

| Necessidade                                        | Hoje                                                                                                                                                                                                                                            | Suficiente?                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Bloqueios simulados (`log`) e efetivos (`enforce`) | Log `[ratelimit] bloqueio simulado` / `tentativa recusada`, com o contador e o `Retry-After`, sem IP ou e-mail                                                                                                                                  | Parcial: **a Vercel Hobby guarda logs por apenas 1 hora** e não tem Log Drains (só no Pro) |
| Falhas e tempos esgotados do Redis                 | Log `[ratelimit] armazenamento indisponível…` com tipo e código, uma vez por requisição                                                                                                                                                         | Parcial (mesma limitação de retenção)                                                      |
| Disjuntor                                          | O mesmo log informa `circuitOpenSeconds`. Não há evento separado de abertura ou fechamento                                                                                                                                                      | Parcial                                                                                    |
| Verificações e latência do limitador               | Métricas só **na memória de cada instância** (`checks`, `blocked`, `simulatedBlocks`, `storeFailures`, `skippedOperations`), sem exportação. Latência só pelo painel do Upstash (p50/p99 do serviço) e pela duração da função no detalhe do log | **Não**                                                                                    |
| Consumo da cota                                    | Painel do Upstash: requisições por dia (últimos 5 dias), comandos mais usados, vazão e número de chaves                                                                                                                                         | Sim, para a cota                                                                           |
| Bloqueio de jogadores legítimos                    | Sem correlação possível (não registramos IP nem e-mail); só os contadores afetados nos logs de 1 hora                                                                                                                                           | **Não**                                                                                    |

### Proposta de melhoria (desenvolvimento aprovado em 30/11/2026, em PR próprio; ainda não integrada)

1. **Eventos estruturados:** uma linha JSON por evento (`event`: `simulated_block`, `block`, `store_failure`, `circuit_open`), com `bucket`, `mode`, ambiente e `limiterMs` (tempo gasto pelo limitador). Sem IP, e-mail, chave, URL ou token. `circuit_open` registrado só na transição fechado → aberto.
2. **Contadores diários agregados no próprio Redis:** `HINCRBY` em `mb:<ambiente>:rl:metrics:<AAAA-MM-DD>`, com campos por evento e contador, e expiração de 35 dias. Podem ser consultados no painel do Upstash e sobrevivem à retenção de 1 hora da Vercel.
   - **Custo estimado:** +1 comando por evento não permitido (bloqueio real ou simulado). As falhas do Redis não podem ser gravadas nele e continuam só no log.
   - **Opcional:** contar todas as verificações, com +1 comando por requisição de login ou cadastro.
3. **Faixas de latência** no mesmo hash (≤ 50 ms, ≤ 200 ms, ≤ 800 ms, tempo esgotado), para medir o impacto real no tempo de resposta.

Sem essa melhoria, o modo `log` só pode ser acompanhado em **janelas manuais de até 1 hora** nos
logs da Vercel, somadas ao painel do Upstash.

## 4. Checklist de ativação controlada

### Fase 0 — antes de tudo (sem efeito em produção)

- [ ] CI verde na `main`, incluindo os 11 testes com Redis real.
- [ ] Regressão local: `npm run lint`, `npm run format:check`, `npm run build`, `npm test`, `npm run test:e2e` e suítes de QA.
- [ ] Decisões sobre as recomendações da seção 6 (configuração inválida, observabilidade e aviso acima de 15 min).
- [ ] Teste manual do aviso de `429` com leitor de tela (VoiceOver ou NVDA), localmente, com resposta simulada.

### Fase 1 — conexão preparada, limitador desligado

1. Criar o banco gratuito no Upstash, na região mais próxima da função da Vercel (Settings → Functions → Function Region; ver [`implantacao.md` §3](implantacao.md#3-configuração-do-projeto-na-vercel-)).
2. Cadastrar em Production: `RATE_LIMIT_STORE`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `RATE_LIMIT_KEY_SECRET` e **`RATE_LIMIT_MODE=off`**.
3. Novo deploy.
4. **Verificação não destrutiva:** `npm run smoke -- https://misteriobox.vercel.app`, em modo somente leitura (8 verificações).

Com `off`, nenhuma conexão é aberta e as credenciais ainda **não são validadas**. Esta fase só
confirma que o deploy com as variáveis novas não quebra nada.

### Fase 2 — modo `log` (conta e registra, sem bloquear ninguém)

1. Alterar somente `RATE_LIMIT_MODE=log` e fazer um novo deploy.
2. **Logo em seguida** (validação não destrutiva):
   - [ ] `npm run smoke -- https://misteriobox.vercel.app` (somente leitura) → 8/8. Uma API inteira com erro indica configuração inválida (seção 5).
   - [ ] A responsável faz **um** login real com a própria conta, pelo site.
   - [ ] Logs da Vercel na última hora: **nenhum** `[ratelimit] armazenamento indisponível`.
   - [ ] Painel do Upstash → Usage: o número de chaves (Key Space) aumentou e aparecem os comandos `EVAL` e `DEL`, o que confirma que o limitador chegou ao Redis.
3. **Observação de no mínimo 7 dias**, incluindo um fim de semana e qualquer evento previsto com muitos jogadores na mesma rede:
   - logs da Vercel em janelas de até 1 hora, nos horários de uso;
   - painel do Upstash diariamente (tendência no Daily Request; consumo efetivo do período; latência p50/p99; erros).

**Proibido nesta fase:** testes de força bruta ou de carga contra a produção. Para ver um `429`
real, use o ambiente local ou o emulador.

### Critérios objetivos para autorizar `enforce`

Todos precisam ser atendidos e registrados na Issue #41:

| #   | Critério                                                                                                                                                                                                                         | Como verificar                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| E1  | ≥ 7 dias em `log` sem incidente do jogo                                                                                                                                                                                          | Histórico de deploys; smoke test somente leitura 8/8 ao fim do período               |
| E2  | Redis estável: nenhum `armazenamento indisponível` nas janelas observadas; nenhum `ERR max requests limit exceeded`; latência dentro dos limites **provisórios** de [E2 em detalhe](#e2-em-detalhe-latência-limites-provisórios) | Logs da Vercel; painel do Upstash                                                    |
| E3  | Consumo **efetivo contabilizado pelo Upstash**, projetado para 30 dias, ≤ 50% da cota gratuita (≤ 250 mil comandos/mês), e coerente com a estimativa                                                                             | Ver [E3 em detalhe](#e3-em-detalhe-requisições-comandos-estimados-e-consumo-efetivo) |
| E4  | Bloqueios simulados explicáveis: nenhum em horários de uso normal ou de evento conhecido. Se houver, aumentar o limite antes de `enforce`                                                                                        | Logs e, se aprovada, os contadores diários da proposta (seção 3)                     |
| E5  | Aviso acima de 15 min tratado (seção 6, R3)                                                                                                                                                                                      | PR integrado                                                                         |
| E6  | Aprovação explícita da responsável                                                                                                                                                                                               | Comentário na Issue #41                                                              |

#### E2 em detalhe: latência (limites provisórios)

Os valores abaixo são **provisórios**. Eles servem como ponto de partida e devem ser recalibrados
com a latência real medida na primeira semana em `log`, conforme a região escolhida para o banco e
para a função. A recalibração deve ser registrada na Issue #41 antes do `enforce`.

- **O que cada número mede:**
  - **Latência do serviço no painel do Upstash (p50/p99):** tempo de processamento dentro do Upstash.
    Não inclui a rede entre a função da Vercel e o banco, nem o HTTPS da API REST.
  - **Tempo gasto pelo limitador na requisição:** é o que afeta o jogador. Hoje só é visível pela
    duração total da função. Com a proposta R2, passa a ser medido em `limiterMs`.
- **Por que 50 ms no p99 do serviço:** os comandos do limitador são pequenos (`EVAL` com
  `INCR`/`PEXPIRE`/`PTTL` e `DEL` em uma chave). No servidor, devem levar poucos milissegundos.
  Um p99 acima de 50 ms indica degradação do serviço ou do plano, e não da rede. O valor é uma
  margem conservadora, não um dado medido neste projeto.
- **Limite de referência do tempo do limitador (com R2):** p95 de `limiterMs` ≤ 200 ms,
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

| Grandeza               | O que é                                                                                                                                                            | Fonte                                                                                                                    | Uso                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| **Requisições**        | Chamadas a `POST /api/auth/login` e `POST /api/auth/register`                                                                                                      | Observabilidade da Vercel (se o plano mostrar contagem por rota) ou, com R2, os contadores `checks`                      | Entrada do modelo                       |
| **Comandos estimados** | Requisições × comandos por tipo (tabela de [`implantacao.md` §7.1](implantacao.md#71-limitador-de-tentativas-de-login-e-cadastro-issue-41): 9 a 13 por requisição) | Modelo de contagem verificado contra Redis real no CI, **não** contra a cobrança                                         | Previsão e verificação de coerência     |
| **Consumo efetivo**    | O que o Upstash contabiliza contra a cota do plano                                                                                                                 | Indicador de uso do período mostrado pelo próprio Upstash (anote o nome exato do indicador e a data na primeira leitura) | **Único valor aceito como comprovação** |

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
   caso, o E3 só é atendido com a observabilidade da proposta R2, ou com uma decisão explícita da
   responsável de aceitar apenas o limite de 250 mil.

### Fase 3 — `enforce`

1. `RATE_LIMIT_MODE=enforce` e novo deploy.
2. Smoke test somente leitura e um login real da responsável.
3. Acompanhar logs e painel por 48 horas com atenção redobrada.

## 5. Configuração incorreta: sintomas e correção

| Sintoma                                                                                                                                                                    | Causa provável                                                                                                            | Correção                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Toda a API falha** logo após o deploy (smoke test com erro em `/api/health`); o log da função cita uma variável `RATE_LIMIT_*` ou `UPSTASH_*` (só o nome, nunca o valor) | Variável ausente ou inválida com o limitador ativo: segredo curto, URL sem `https`, modo inválido ou `memory` em produção | **Imediato:** Instant Rollback para o deploy anterior. Depois, corrigir a variável e fazer novo deploy                                                                |
| Log `[ratelimit] armazenamento indisponível {"name":"UpstashError",…}`                                                                                                     | Token ou URL errados, token só de leitura, banco removido ou cota esgotada                                                | Conferir o banco e o token no painel; com cota esgotada, os comandos voltam no mês seguinte ou com mudança de plano (decisão). O jogo continua disponível (fail-open) |
| Nenhuma chave nova no Upstash após um login                                                                                                                                | Modo ainda `off`, deploy antigo ou variáveis em outro ambiente                                                            | Conferir `RATE_LIMIT_MODE` em Production e se houve novo deploy                                                                                                       |
| Chaves `mb:preview:` no banco                                                                                                                                              | Variáveis cadastradas também no Preview                                                                                   | Remover as variáveis do Preview                                                                                                                                       |
| Jogadores reclamando de "Aguarde um pouco" em `enforce`                                                                                                                    | Limite baixo para o uso real (ex.: IP compartilhado)                                                                      | `RATE_LIMIT_MODE=log` + novo deploy; ajustar o limite; reavaliar                                                                                                      |

## 6. Riscos reavaliados e recomendações

| #   | Risco                                                                       | Avaliação                                                                                                                                                                                           | Recomendação                                                                                                                                                                                                                                                                                                                                               |
| --- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **Configuração inválida derruba a API inteira**                             | A validação roda quando a função carrega (fail-fast); um erro no limitador afeta login, catálogo e investigações                                                                                    | **Antes do `log`:** em ambiente publicado, configuração inválida do limitador → limitador `off` com log de erro, sem derrubar o restante. Desenvolvimento aprovado em 30/11/2026 (PR próprio, ainda não integrado), sem esconder a falha: aviso explícito de proteção desativada. Enquanto isso: ativação em fases, smoke test imediato e Instant Rollback |
| R2  | **Observabilidade insuficiente no Hobby** (logs por 1 hora, sem Log Drains) | Os critérios E2 e E4 dependem de observação manual frágil                                                                                                                                           | **Antes do `log`:** proposta da seção 3 (eventos estruturados e contadores diários no Redis). Desenvolvimento aprovado em 30/11/2026 (PR próprio, ainda não integrado)                                                                                                                                                                                     |
| R3  | **Espera acima de 15 min no frontend**                                      | O limite diário de cadastro por IP (janela de 24 h) pode devolver `Retry-After` de até 86.400 s. A tela libera em 15 min e mostra "Você já pode tentar novamente", mas a API responde `429` de novo | **Antes do `enforce`:** quando a espera for limitada, mostrar "Tente novamente mais tarde" e não "já pode tentar". Correção aprovada em 30/11/2026 (PR próprio, ainda não integrado)                                                                                                                                                                       |
| R4  | Ataque contínuo ocupando a espera da conta                                  | Documentado e testado (etapa 1): o jogador pode receber `429` enquanto o ataque durar                                                                                                               | Após dados do modo `log`, avaliar permitir origens que já entraram com sucesso. Issue separada, se aprovada                                                                                                                                                                                                                                                |
| R5  | Redis indisponível                                                          | Fail-open dentro de 800 ms, disjuntor de 10 s; o jogo continua, sem proteção                                                                                                                        | Aceito. Monitorar pelo log e pelo painel                                                                                                                                                                                                                                                                                                                   |
| R6  | Cota gratuita esgotada                                                      | Comandos recusados (`ERR max requests limit exceeded`) → fail-open; sem cobrança sem meio de pagamento                                                                                              | Critério E3; regra opcional do Vercel WAF contra inundação; **não** cadastrar cartão sem decisão                                                                                                                                                                                                                                                           |
| R7  | IP compartilhado (sala de aula, NAT)                                        | Limites altos por IP (60 logins / 5 min; 40 cadastros / 10 min)                                                                                                                                     | Durante eventos, manter o modo `log` ou aumentar temporariamente `RATE_LIMIT_REGISTER_IP_MAX` (exige novo deploy)                                                                                                                                                                                                                                          |

## 7. Rollback

| Situação                         | Ação                                                                                                        | Tempo               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------- |
| API fora do ar após o deploy     | **Instant Rollback** na Vercel (Deployments → deploy anterior)                                              | Imediato, sem build |
| Bloqueios indevidos em `enforce` | `RATE_LIMIT_MODE=log` + novo deploy                                                                         | Um deploy           |
| Problema com o Upstash           | `RATE_LIMIT_MODE=off` + novo deploy. Com `off`, nenhuma conexão é aberta                                    | Um deploy           |
| Remover tudo                     | Remover as variáveis `RATE_LIMIT_*` e `UPSTASH_*` + novo deploy; o banco do Upstash pode ser apagado depois | Um deploy           |

Não há migração nem dado de jogador envolvido: os contadores ficam só no Redis e expiram sozinhos
(janelas de até 24 horas).
